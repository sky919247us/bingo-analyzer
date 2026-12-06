// 台彩轉抓推送程式（跑在 mini-pc，台灣家用網路）
//
// 為什麼需要：台彩自 2026-12-02 起依 IP 擋 Cloudflare（Worker 直連一律 403），
// 所以改由這支程式從台灣抓開獎，再主動推給 Worker 的 POST /api/kv/ingest。
//
// 行為：
//   - 開獎時段（台北 07:04~23:59）每 15 秒用 OEHLStatistic 偵測新期，
//     有新期就抓當日完整開獎（BingoResult 分頁）推給 Worker
//   - 啟動時與每小時補推前 2 天的完整開獎（Worker 只補 D1 缺的期別）
//   - 只用 Node 內建功能（需 Node 18+），不需安裝任何套件
//
// 設定：同目錄 config.json → { "workerUrl": "https://...workers.dev", "relayKey": "..." }
// 紀錄：同目錄 relay.log（超過 2MB 自動換成 relay.log.1）

import { readFileSync, appendFileSync, statSync, renameSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = dirname(fileURLToPath(import.meta.url));
const cfg = JSON.parse(readFileSync(join(DIR, 'config.json'), 'utf8'));
if (!cfg.workerUrl || !cfg.relayKey) throw new Error('config.json 缺 workerUrl 或 relayKey');
const INGEST_URL = String(cfg.workerUrl).replace(/\/$/, '') + '/api/kv/ingest';

const LOG = join(DIR, 'relay.log');
const TLC = 'https://api.taiwanlottery.com/TLCAPIWeB/Lottery/';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const TICK_MS = 15_000;
const BACKFILL_EVERY_MS = 3600_000;

function log(...parts) {
  const line = `${new Date().toISOString()} ${parts.join(' ')}\n`;
  try { if (statSync(LOG).size > 2_000_000) renameSync(LOG, LOG + '.1'); } catch { /* 檔案還不存在 */ }
  try { appendFileSync(LOG, line); } catch { /* 寫不進 log 不影響主流程 */ }
  process.stdout.write(line);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 台北時間（UTC+8，無夏令時間） */
function tpe(offsetDays = 0) {
  return new Date(Date.now() + 8 * 3600_000 - offsetDays * 86400_000);
}
const tpeDate = (offsetDays = 0) => tpe(offsetDays).toISOString().slice(0, 10);
const tpeMinutes = () => { const d = tpe(); return d.getUTCHours() * 60 + d.getUTCMinutes(); };

/** 呼叫台彩 API；`_` 參數繞過 HiNet CDN 快取 */
async function tlc(path) {
  const url = TLC + path + (path.includes('?') ? '&' : '?') + '_=' + Date.now();
  const resp = await fetch(url, {
    headers: { Accept: 'application/json', 'User-Agent': UA, 'Cache-Control': 'no-cache', Pragma: 'no-cache' },
    signal: AbortSignal.timeout(15_000),
  });
  if (!resp.ok) throw new Error(`台彩 ${path.split('?')[0]} HTTP ${resp.status}`);
  const data = await resp.json();
  if (data.rtCode !== 0) throw new Error(`台彩 ${path.split('?')[0]} rtCode ${data.rtCode}`);
  return data.content;
}

const toInts = (arr) => arr.map((n) => parseInt(n, 10));

function mapHistoryItem(it, date) {
  const open = Array.isArray(it.openShowOrder) && it.openShowOrder.length === 20 ? toInts(it.openShowOrder) : undefined;
  return {
    period: String(it.drawTerm),
    drawTime: it.dDate || date, // 歷史 API 的 dDate 通常是 0001-01-01，Worker 會用 OEHL 時間補
    numbers: toInts(it.bigShowOrder ?? []),
    superNumber: parseInt(it.bullEyeTop || '0', 10),
    ...(open ? { openOrder: open } : {}),
  };
}

/** 抓某日全部期別（每頁 50 筆，最多 6 頁） */
async function fetchDay(date) {
  const out = [];
  for (let page = 1; page <= 6; page++) {
    const c = await tlc(`BingoResult?openDate=${date}&pageNum=${page}&pageSize=50`);
    const items = c?.bingoQueryResult ?? [];
    out.push(...items.map((it) => mapHistoryItem(it, date)));
    const total = Number(c?.totalSize ?? 0) || 0;
    if (items.length === 0 || out.length >= total) break;
  }
  return out;
}

async function push(date, draws, oehl) {
  const resp = await fetch(INGEST_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.relayKey}` },
    body: JSON.stringify({ date, draws, ...(oehl ? { oehl } : {}) }),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await resp.text();
  if (!resp.ok) throw new Error(`推送 HTTP ${resp.status} ${text.slice(0, 200)}`);
  return JSON.parse(text);
}

let lastPushed = null;
let lastBackfill = 0;

async function backfill() {
  lastBackfill = Date.now();
  for (const off of [1, 2]) {
    const date = tpeDate(off);
    try {
      const draws = await fetchDay(date);
      if (draws.length === 0) continue;
      const res = await push(date, draws);
      log(`補推 ${date}：${draws.length} 期，D1 新寫入 ${res.d1Written}`);
    } catch (err) {
      log(`補推 ${date} 失敗：${err.message}`);
    }
  }
}

async function tick() {
  if (Date.now() - lastBackfill >= BACKFILL_EVERY_MS) await backfill();

  const min = tpeMinutes();
  if (min < 7 * 60 + 4) return; // 07:05 開第一期，之前沒有資料

  const date = tpeDate();
  let oehl = null;
  let target = null;
  try {
    oehl = await tlc('OEHLStatistic');
    const t = oehl?.todayResults?.[0]?.drawTerm;
    target = t ? String(t) : null;
  } catch (err) {
    log(`OEHL 失敗：${err.message}`);
  }
  if (target && target === lastPushed) return; // 沒有新期

  const draws = await fetchDay(date);
  let have = target ? draws.some((d) => d.period === target) : draws.length > 0;

  // 歷史 API 有時比 OEHL 慢一點，改用 LatestBingoResult 補最新一期
  if (target && !have) {
    try {
      const post = (await tlc('LatestBingoResult'))?.lotteryBingoLatestPost;
      if (post && String(post.drawTerm) === target && String(post.dDate ?? '').startsWith(date)) {
        const open = Array.isArray(post.openShowOrder) && post.openShowOrder.length === 20 ? toInts(post.openShowOrder) : undefined;
        draws.push({
          period: target,
          drawTime: post.dDate,
          numbers: toInts(post.bigShowOrder ?? []),
          superNumber: parseInt(post.prizeNum?.bullEye || '0', 10),
          ...(open ? { openOrder: open } : {}),
        });
        have = true;
      }
    } catch (err) {
      log(`LatestBingoResult 失敗：${err.message}`);
    }
  }
  if (!have || draws.length === 0) return; // 下一輪再試

  const newest = target ?? draws.reduce((m, d) => (Number(d.period) > Number(m) ? d.period : m), draws[0].period);
  if (newest === lastPushed) return;

  const res = await push(date, draws, oehl);
  lastPushed = newest;
  log(`推送 ${date} 最新 ${newest}：共 ${draws.length} 期，KV 寫入=${res.kvWritten}`);
}

process.on('unhandledRejection', (err) => log(`unhandledRejection：${err?.message ?? err}`));

log(`啟動，推送目標 ${INGEST_URL}`);
for (;;) {
  try {
    await tick();
  } catch (err) {
    log(`本輪失敗：${err.message}`);
  }
  await sleep(TICK_MS);
}
