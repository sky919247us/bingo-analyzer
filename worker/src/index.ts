import { handleArcade, isArcadePath } from './arcade/router';
import { settleFromKv } from './arcade/settle';
import { upsertMissingDraws, type IncomingDraw } from './arcade/draws';
import { toDrawResult } from './arcade/db';
import type { ArcadeEnv } from './arcade/types';

export interface Env extends ArcadeEnv {
  BINGO_KV: KVNamespace;
}

const TLC_LATEST_URL = 'https://api.taiwanlottery.com/TLCAPIWeB/Lottery/LatestBingoResult';
const TLC_OEHL_URL = 'https://api.taiwanlottery.com/TLCAPIWeB/Lottery/OEHLStatistic';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

/**
 * 台彩 API 前面掛了 HiNet CDN，不繞過的話中位數會慢約 46.5 秒。
 * 在網址後面加一個每次都不同的 `_` 參數即可讓 CDN 視為不同物件而回源
 * （驗證方式：看回應的 X-Cache 是 `MISS, MISS, MISS` 還是 `HIT`）。
 * 三支 API（BingoResult / LatestBingoResult / OEHLStatistic）皆適用。
 */
function noCacheUrl(url: string): string {
    return url + (url.includes('?') ? '&' : '?') + '_=' + Date.now();
}

/** 伺服器端沒有 CORS preflight 顧慮，可以直接加不快取標頭 */
const NO_CACHE_HEADERS = {
    'Accept': 'application/json',
    'User-Agent': UA,
    'Cache-Control': 'no-cache',
    'Pragma': 'no-cache',
};

// 允許跨域請求的 Headers
const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET,HEAD,POST,OPTIONS',
  'Access-Control-Max-Age': '86400',
  'Content-Type': 'application/json;charset=UTF-8',
};

/** 從 LatestBingoResult 取得最新一期開獎號碼 */
async function fetchLatestFromTLC(): Promise<any> {
    const resp = await fetch(noCacheUrl(TLC_LATEST_URL), { headers: NO_CACHE_HEADERS });
    if (!resp.ok) throw new Error(`TLC API Error: ${resp.status}`);
    const data: any = await resp.json();
    if (data.rtCode !== 0) throw new Error(`TLC API rtCode: ${data.rtCode}`);
    const post = data.content?.lotteryBingoLatestPost;
    if (!post) throw new Error(`TLC API Missing post data`);

    return {
        period: String(post.drawTerm),
        drawTime: post.dDate,
        numbers: post.bigShowOrder.map((n: string) => parseInt(n, 10)),
        superNumber: parseInt(post.prizeNum?.bullEye || '0', 10),
    };
}

/** 從 OEHLStatistic 取得大小單雙即時統計（此 API 更新速度最快） */
async function fetchOEHLStatistic(): Promise<any> {
    const resp = await fetch(noCacheUrl(TLC_OEHL_URL), { headers: NO_CACHE_HEADERS });
    if (!resp.ok) throw new Error(`OEHL API Error: ${resp.status}`);
    const data: any = await resp.json();
    if (data.rtCode !== 0) throw new Error(`OEHL API rtCode: ${data.rtCode}`);
    return data.content;
}

/** 從 BingoResult 歷史查詢 API 取得指定日期的開獎紀錄 */
async function fetchHistoryPageFromTLC(dateStr: string, page: number = 1): Promise<{ totalSize: number, draws: any[] }> {
    const url = `https://api.taiwanlottery.com/TLCAPIWeB/Lottery/BingoResult?openDate=${dateStr}&pageNum=${page}&pageSize=50`;
    const resp = await fetch(noCacheUrl(url), { headers: NO_CACHE_HEADERS });
    if (!resp.ok) throw new Error(`TLC History API Error: ${resp.status}`);
    const data: any = await resp.json();
    if (data.rtCode !== 0) throw new Error(`TLC History API rtCode: ${data.rtCode}`);

    const contentResults = data.content?.bingoQueryResult || [];
    const draws = contentResults.map((item: any) => ({
        period: String(item.drawTerm),
        drawTime: item.dDate || dateStr,
        numbers: item.bigShowOrder.map((n: string) => parseInt(n, 10)),
        superNumber: parseInt(item.bullEyeTop || '0', 10),
    }));

    return {
        totalSize: data.content?.totalSize || 0,
        draws
    };
}

/** 判斷 drawTime 是否為有效時間（排除 0001-01-01 等無效預設值） */
function isValidDrawTime(drawTime: string | undefined | null): boolean {
    if (!drawTime || !drawTime.includes(':')) return false;
    if (drawTime.startsWith('0001') || drawTime.startsWith('0000')) return false;
    const ts = new Date(drawTime).getTime();
    return !isNaN(ts) && ts > 0;
}

/**
 * 用 OEHL 的 drawTime 對照表或已知錨點推算缺失的 drawTime
 * @param oehlTimeMap  期數→台灣時間字串 (來自 OEHLStatistic API)
 */
function fillMissingTimes(draws: any[], oehlTimeMap?: Map<string, string>) {
    // 第一步：用 OEHL 時間填補
    if (oehlTimeMap && oehlTimeMap.size > 0) {
        draws.forEach(d => {
            if (!isValidDrawTime(d.drawTime)) {
                const oehlTime = oehlTimeMap.get(d.period);
                if (oehlTime) {
                    // OEHL 格式: "2026-03-17 15:05" → 轉為 "2026-03-17T15:05:00"
                    d.drawTime = oehlTime.replace(' ', 'T') + ':00';
                }
            }
        });
    }

    // 第二步：用已知錨點推算剩餘的
    const anchor = draws.find(d => isValidDrawTime(d.drawTime));
    if (!anchor) return draws;

    // 取得錨點的 HH:MM 分鐘數（直接從字串擷取，不用 new Date 避免時區問題）
    const anchorMatch = anchor.drawTime.match(/(\d{4}-\d{2}-\d{2})[T ](\d{2}):(\d{2})/);
    if (!anchorMatch) return draws;
    const anchorDateStr = anchorMatch[1];
    const anchorHH = parseInt(anchorMatch[2], 10);
    const anchorMM = parseInt(anchorMatch[3], 10);
    const anchorTotalMin = anchorHH * 60 + anchorMM;
    const anchorPeriod = Number(anchor.period);

    return draws.map(d => {
        if (isValidDrawTime(d.drawTime)) return d;
        const periodDiff = Number(d.period) - anchorPeriod;
        const totalMin = anchorTotalMin + periodDiff * 5;
        const hh = String(Math.floor(totalMin / 60)).padStart(2, '0');
        const mm = String(totalMin % 60).padStart(2, '0');
        return {
            ...d,
            drawTime: `${anchorDateStr}T${hh}:${mm}:00`
        };
    });
}

/**
 * today_draws 的儲存格式：{ updatedAt, draws: [...] }
 *
 * 這樣做的目的是砍掉 KV 寫入次數（免費方案每日 1,000 次寫入）：
 * - 原本的 `latest_draw` 是 `today_draws[0]` 的複本，純冗餘 → 移除
 * - 原本的 `last_updated` 是獨立的 key，每次觸發都要寫一次 → 併進本結構
 * 每期由 4 次寫入降為 1 次（每日約 816 → 約 203），
 * 讀取端也從「2 次 get」降為「1 次 get」。
 */
interface TodayPayload {
    updatedAt: string | null;
    draws: any[];
}

/** 讀取今日資料；相容舊格式（純陣列） */
async function readToday(env: Env): Promise<TodayPayload> {
    const raw = await env.BINGO_KV.get('today_draws');
    if (!raw) return { updatedAt: null, draws: [] };
    const parsed = JSON.parse(raw);
    // 舊格式是直接存陣列，新格式是 { updatedAt, draws }
    if (Array.isArray(parsed)) return { updatedAt: null, draws: parsed };
    return { updatedAt: parsed.updatedAt ?? null, draws: parsed.draws ?? [] };
}

/** 寫入今日資料（單一次寫入，含更新時間） */
async function writeToday(env: Env, draws: any[]): Promise<void> {
    const payload: TodayPayload = { updatedAt: new Date().toISOString(), draws };
    await env.BINGO_KV.put('today_draws', JSON.stringify(payload));
}

/** 台北「營業日」：00:00~04:59 視為前一天（與 syncDrawsToKV 換日邏輯一致） */
function taipeiBusinessDate(now: Date): string {
    const shifted = new Date(now.getTime() + 8 * 3600_000); // 台北 = UTC+8，無夏令時間
    if (shifted.getUTCHours() < 5) shifted.setUTCDate(shifted.getUTCDate() - 1);
    return shifted.toISOString().slice(0, 10);
}

/** 固定時間比較，避免從回應時間猜出密鑰 */
function safeEqual(a: string, b: string): boolean {
    if (a.length !== b.length) return false;
    let diff = 0;
    for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
    return diff === 0;
}

function json(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), { status, headers: corsHeaders });
}

/**
 * POST /api/kv/ingest —— mini-pc（台灣家用網路）轉抓台彩後推送進來
 * 台彩自 2026-12-02 起依 IP 擋 Cloudflare，Worker 直連一律 403，改由 mini-pc 主動推送。
 * body: { date: 'YYYY-MM-DD', draws: [{ period, drawTime, numbers[20], superNumber, openOrder? }], oehl? }
 *   - date 為當日（台北營業日）→ 與 KV today_draws 合併後寫回（只在有變化時寫），並更新 oehl_stats
 *   - 其他日期（補推前幾天）→ 只補 D1 draw_results 缺的期別
 * 之後觸發娛樂機結算。只接受帶正確 RELAY_KEY 的請求。
 */
async function handleIngest(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    if (request.method !== 'POST') return json({ error: 'Method Not Allowed' }, 405);
    if (!env.RELAY_KEY) return json({ error: 'RELAY_KEY 未設定' }, 503);
    if (!safeEqual(request.headers.get('Authorization') ?? '', `Bearer ${env.RELAY_KEY}`)) {
        return json({ error: 'Unauthorized' }, 401);
    }

    let body: any;
    try { body = await request.json(); } catch { return json({ error: '不是 JSON' }, 400); }
    const date = typeof body?.date === 'string' ? body.date : '';
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return json({ error: 'date 格式錯誤' }, 400);
    if (!Array.isArray(body.draws) || body.draws.length > 260) return json({ error: 'draws 必須是陣列（最多 260 筆）' }, 400);

    const draws: any[] = [];
    for (const d of body.draws) {
        if (!/^\d{9}$/.test(String(d?.period ?? ''))) return json({ error: `period 格式錯誤：${String(d?.period).slice(0, 20)}` }, 400);
        const r = toDrawResult(d);
        if (!r) return json({ error: `號碼不合法：${d.period}` }, 400);
        const drawTime = typeof d.drawTime === 'string' ? d.drawTime.slice(0, 25) : date;
        // 有效時間但日期不是 date 的期別直接略過（與 syncDrawsToKV 的「newDraw 日期 ≠ 今日就捨棄」一致）
        if (isValidDrawTime(drawTime) && drawTime.slice(0, 10) !== date) continue;
        draws.push({ period: r.period, drawTime, numbers: r.numbers, superNumber: r.superNumber, ...(r.openOrder ? { openOrder: r.openOrder } : {}) });
    }

    const today = taipeiBusinessDate(new Date());
    let kvWritten = false;
    let d1Written = 0;

    if (date === today) {
        const savedDate = await env.BINGO_KV.get('today_date');
        const cur: any[] = savedDate === today ? (await readToday(env)).draws : [];
        if (savedDate !== today) {
            // 換日：與 syncDrawsToKV 相同，先清空前一日的 today_draws，避免舊資料被當成今天
            await env.BINGO_KV.put('today_date', today);
            await writeToday(env, []);
            kvWritten = true;
        }

        // 合併：先放推送來的，再用 KV 已有且時間有效的覆蓋（與 syncDrawsToKV 相同原則）
        const map = new Map<string, any>();
        draws.forEach(d => map.set(d.period, d));
        cur.forEach(d => {
            const key = String(d.period);
            const incoming = map.get(key);
            if (!incoming) { map.set(key, d); return; }
            const openOrder = incoming.openOrder ?? d.openOrder; // 推送沒帶開出順序時保留 KV 既有的
            map.set(key, {
                ...incoming,
                drawTime: isValidDrawTime(d.drawTime) ? d.drawTime : incoming.drawTime,
                ...(openOrder ? { openOrder } : {}),
            });
        });
        const oehlTimeMap = new Map<string, string>();
        for (const r of body.oehl?.todayResults ?? []) {
            if (r?.drawTerm && typeof r.drawTime === 'string') oehlTimeMap.set(String(r.drawTerm), r.drawTime);
        }
        const merged = fillMissingTimes(Array.from(map.values()), oehlTimeMap)
            .sort((a: any, b: any) => Number(b.period) - Number(a.period));

        const sig = (arr: any[]) => arr.map(d => `${d.period}|${d.drawTime}|${d.openOrder ? 1 : 0}`).sort().join(',');
        if (sig(merged) !== sig(cur)) {
            await writeToday(env, merged);
            kvWritten = true;
            if (body.oehl && typeof body.oehl === 'object') {
                await env.BINGO_KV.put('oehl_stats', JSON.stringify({ updatedAt: new Date().toISOString(), data: body.oehl }));
            }
        }
    } else {
        const incoming: IncomingDraw[] = draws.map(d => ({
            result: { period: d.period, numbers: d.numbers, superNumber: d.superNumber, openOrder: d.openOrder },
            date,
            drawTime: null,
            openOrder: d.openOrder ?? null,
            source: 'relay',
        }));
        d1Written = await upsertMissingDraws(env, incoming);
    }

    // 有新資料才觸發結算（當日寫 KV 後由 settleFromKv 轉入 D1；補推前幾天時已直接寫 D1）
    if (kvWritten || d1Written > 0) {
        ctx.waitUntil(settleFromKv(env).catch(err => console.error('[ingest] 結算失敗:', err)));
    }
    return json({ ok: true, date, today, received: draws.length, kvWritten, d1Written });
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    // 賓果娛樂機新端點（/api/* 但不含 /api/kv/*）：CORS 白名單，含 OPTIONS 預檢
    if (isArcadePath(url.pathname)) return handleArcade(request, env);
    // mini-pc 轉抓推送（伺服器對伺服器，不需要 CORS）
    if (url.pathname === '/api/kv/ingest') {
      try { return await handleIngest(request, env, ctx); }
      catch (err: any) { console.error('[ingest] 失敗:', err); return json({ error: String(err?.message ?? err) }, 500); }
    }
    if (request.method === 'OPTIONS') return new Response(null, { headers: corsHeaders });

    try {
        if (url.pathname === '/api/kv/latest') {
            // latest_draw 已移除（它就是 today_draws[0]，屬冗餘寫入）
            const { draws, updatedAt } = await readToday(env);
            return new Response(JSON.stringify({ success: true, draw: draws[0] ?? null, lastUpdated: updatedAt }), { headers: corsHeaders });
        }
        if (url.pathname === '/api/kv/today') {
            const { draws, updatedAt } = await readToday(env);
            return new Response(JSON.stringify({ success: true, draws, count: draws.length, lastUpdated: updatedAt }), { headers: corsHeaders });
        }
        if (url.pathname === '/api/kv/oehl') {
            const rawOehl = await env.BINGO_KV.get('oehl_stats');
            const oehl = rawOehl ? JSON.parse(rawOehl) : null;
            return new Response(JSON.stringify({ success: true, oehl: oehl?.data ?? oehl, lastUpdated: oehl?.updatedAt ?? null }), { headers: corsHeaders });
        }
        if (url.pathname === '/api/kv/force-update') {
            await syncDrawsToKV(env, true);
            const { updatedAt } = await readToday(env);
            return new Response(JSON.stringify({ success: true, message: 'Forced update success.', lastUpdated: updatedAt }), { headers: corsHeaders });
        }
        return new Response(JSON.stringify({ error: 'Not Found' }), { status: 404, headers: corsHeaders });
    } catch (err: any) {
        return new Response(JSON.stringify({ error: err.message }), { status: 500, headers: corsHeaders });
    }
  },

  async scheduled(event: ScheduledEvent, env: Env, ctx: ExecutionContext) {
      // Cron 在開獎整分鐘觸發，延遲 3 秒後開始同步
      // 用 OEHLStatistic 偵測新期（更新最快），每 10 秒重試最多 20 次
      ctx.waitUntil(
          new Promise(resolve => setTimeout(resolve, 3_000))
              .then(() => syncDrawsToKV(env))
              // 同步完成後結算娛樂機注單；失敗只記 log，不影響既有 KV 同步
              .then(() => settleFromKv(env))
              .catch(err => console.error('[arcade] 排程結算失敗:', err))
      );
  },
};

/**
 * 每日開獎時段：台灣時間 07:05 ~ 23:55，每 5 分鐘一期，共 203 期
 * 偵測策略：OEHLStatistic（最快）→ LatestBingoResult → BingoResult（歷史）
 * 重試：每 10 秒一次，最多 20 次（涵蓋 200 秒）
 */
async function syncDrawsToKV(env: Env, skipRetry: boolean = false) {
    try {
      const now = new Date();
      const taipeiFormatter = new Intl.DateTimeFormat('en-CA', {
          timeZone: 'Asia/Taipei',
          year: 'numeric', month: '2-digit', day: '2-digit',
          hour: '2-digit', minute: '2-digit', hour12: false,
      });
      const parts = taipeiFormatter.formatToParts(now);
      const taipeiHour = parseInt(parts.find(p => p.type === 'hour')?.value || '12', 10);
      const taipeiMinute = parseInt(parts.find(p => p.type === 'minute')?.value || '0', 10);
      const taipeiYear = parts.find(p => p.type === 'year')?.value;
      const taipeiMonth = parts.find(p => p.type === 'month')?.value;
      const taipeiDay = parts.find(p => p.type === 'day')?.value;
      const taipeiTimeMinutes = taipeiHour * 60 + taipeiMinute;

      // 開獎時段：07:05(=425分) ~ 23:55(=1435分)
      const DRAW_START = 7 * 60 + 5;
      const DRAW_END = 23 * 60 + 55;
      const isDrawTime = taipeiTimeMinutes >= DRAW_START && taipeiTimeMinutes <= DRAW_END;

      // 換日邏輯：凌晨 00:00~04:59 視為前一天
      let todayDateStr: string;
      if (taipeiHour < 5) {
          const yesterday = new Date(now.getTime() - 24 * 60 * 60 * 1000);
          const yParts = taipeiFormatter.formatToParts(yesterday);
          const yYear = yParts.find(p => p.type === 'year')?.value;
          const yMonth = yParts.find(p => p.type === 'month')?.value;
          const yDay = yParts.find(p => p.type === 'day')?.value;
          todayDateStr = `${yYear}-${yMonth}-${yDay}`;
      } else {
          todayDateStr = `${taipeiYear}-${taipeiMonth}-${taipeiDay}`;
      }

      const savedDate = await env.BINGO_KV.get('today_date');
      if (savedDate !== todayDateStr) {
          await env.BINGO_KV.put('today_date', todayDateStr);
          await writeToday(env, []);
      }

      // 非開獎時段只做換日，不抓新資料
      // （不再無條件寫 last_updated —— 那是每日約 204 次的純浪費寫入）
      if (!isDrawTime) {
          console.log(`[syncDrawsToKV] 非開獎時段 (台灣 ${taipeiHour}:${String(taipeiMinute).padStart(2, '0')})，僅執行換日檢查`);
          return;
      }

      let todayDraws: any[] = (await readToday(env)).draws;
      const currentLatestPeriod = todayDraws.length > 0
          ? todayDraws.reduce((max, d) => Number(d.period) > Number(max.period) ? d : max).period
          : null;
      let isUpdated = false;

      // === 第一階段：用 OEHLStatistic 偵測新期數（此 API 更新最快） ===
      let oehlData: any = null;
      let oehlLatestPeriod: string | null = null;
      const MAX_RETRIES = skipRetry ? 0 : 20;
      const RETRY_DELAY = 10_000;
      // 台彩自 2026-12-02 起依 IP 擋 Cloudflare（回 403）；遇到就不再重試，資料改由 mini-pc 推送（/api/kv/ingest）
      let blocked = false;

      for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
          if (attempt > 0) {
              console.log(`[syncDrawsToKV] 等待新期數，第 ${attempt} 次重試...`);
              await new Promise(resolve => setTimeout(resolve, RETRY_DELAY));
          }

          try {
              oehlData = await fetchOEHLStatistic();
              const results = oehlData?.todayResults || [];
              if (results.length > 0) {
                  oehlLatestPeriod = String(results[0].drawTerm);
              }
          } catch (err) {
              if (String(err).includes(' 403')) { blocked = true; break; }
              console.error('[syncDrawsToKV] fetchOEHLStatistic failed:', err);
          }

          // 有新期數就跳出重試
          if (oehlLatestPeriod && (!currentLatestPeriod || oehlLatestPeriod !== currentLatestPeriod)) {
              console.log(`[syncDrawsToKV] OEHL 偵測到新期數 ${oehlLatestPeriod}（原 ${currentLatestPeriod}），第 ${attempt} 次嘗試`);
              break;
          }

          if (attempt === MAX_RETRIES) {
              console.log(`[syncDrawsToKV] 重試 ${MAX_RETRIES} 次後仍無新期數`);
          }
      }

      if (blocked) {
          console.log('[syncDrawsToKV] 台彩回 403（擋 Cloudflare IP），本次略過直連；資料由 mini-pc 推送');
          return;
      }

      // 儲存 OEHL 大小單雙統計到 KV（包一層 updatedAt，省掉獨立的 last_updated key）
      if (oehlData) {
          await env.BINGO_KV.put('oehl_stats', JSON.stringify({
              updatedAt: new Date().toISOString(),
              data: oehlData,
          }));
      }

      // === 第二階段：取得開獎號碼（LatestBingoResult + History） ===
      // 如果 OEHL 偵測到新期數，持續重試直到 LatestBingoResult 也更新
      let newDraw: any = null;
      let page1Draws: any[] = [];
      let totalSize = 0;
      const targetPeriod = oehlLatestPeriod; // OEHL 偵測到的最新期數

      for (let attempt = 0; attempt <= (skipRetry ? 0 : 12); attempt++) {
          if (attempt > 0) {
              console.log(`[syncDrawsToKV] 等待 LatestBingoResult 更新到 ${targetPeriod}，第 ${attempt} 次重試...`);
              await new Promise(resolve => setTimeout(resolve, 10_000));
          }

          try {
              newDraw = await fetchLatestFromTLC();
          } catch (err) {
              console.error('[syncDrawsToKV] fetchLatestFromTLC failed:', err);
              newDraw = null;
          }

          const histResult = await fetchHistoryPageFromTLC(todayDateStr, 1);
          page1Draws = histResult.draws;
          totalSize = histResult.totalSize;

          // 檢查是否已取得目標期數的號碼
          const hasTarget = (newDraw && newDraw.period === targetPeriod) ||
              page1Draws.some(d => d.period === targetPeriod);
          if (hasTarget || !targetPeriod) {
              if (hasTarget) console.log(`[syncDrawsToKV] 已取得期數 ${targetPeriod} 的開獎號碼`);
              break;
          }
      }

      if (page1Draws.length === 0 && !newDraw) return;

      // 驗證 newDraw 屬於今日（直接從字串擷取日期，不用 new Date 避免時區問題）
      if (newDraw && isValidDrawTime(newDraw.drawTime)) {
          const dateMatch = newDraw.drawTime.match(/(\d{4}-\d{2}-\d{2})/);
          const drawDateStr = dateMatch ? dateMatch[1] : '';
          if (drawDateStr !== todayDateStr) {
              console.log(`[syncDrawsToKV] newDraw 日期 ${drawDateStr} ≠ 今日 ${todayDateStr}，捨棄`);
              newDraw = null;
          }
      }

      if (newDraw && !todayDraws.some(d => d.period === newDraw.period)) {
          todayDraws.unshift(newDraw);
          isUpdated = true;
      }

      if (todayDraws.length < totalSize) {
          let allFetched = [...page1Draws];
          if (newDraw) allFetched.push(newDraw);
          let page = 2;
          while (allFetched.length < totalSize && page <= 5) {
              const { draws: nextDraws } = await fetchHistoryPageFromTLC(todayDateStr, page);
              if (nextDraws.length === 0) break;
              allFetched.push(...nextDraws);
              page++;
          }
          // 合併時優先保留有效的 drawTime（History API 的 dDate 通常是 0001-01-01）
          const map = new Map<string, any>();
          // 先放 History（可能有無效時間）
          allFetched.forEach(d => map.set(d.period, d));
          // 再用 todayDraws 覆蓋（已有的有效時間不被沖掉）
          todayDraws.forEach(d => {
              const existing = map.get(d.period);
              if (!existing || isValidDrawTime(d.drawTime)) {
                  map.set(d.period, d);
              }
          });
          todayDraws = Array.from(map.values());
          isUpdated = true;
      }

      if (isUpdated || todayDraws.some(d => !isValidDrawTime(d.drawTime))) {
          // 從 OEHL 建立期數→時間對照表
          const oehlTimeMap = new Map<string, string>();
          if (oehlData?.todayResults) {
              for (const r of oehlData.todayResults) {
                  oehlTimeMap.set(String(r.drawTerm), r.drawTime);
              }
          }
          todayDraws = fillMissingTimes(todayDraws, oehlTimeMap);
          isUpdated = true;
      }

      // 只在真的有更新時寫入，且只寫這一個 key（updatedAt 已含在其中）
      if (isUpdated) {
          todayDraws.sort((a, b) => Number(b.period) - Number(a.period));
          await writeToday(env, todayDraws);
      }
      console.log(`[syncDrawsToKV] 同步完成，日期=${todayDateStr}，筆數=${todayDraws.length}，已更新=${isUpdated}，OEHL最新=${oehlLatestPeriod}`);
    } catch (err) {
      console.error('[syncDrawsToKV] 同步失敗:', err);
    }
}
