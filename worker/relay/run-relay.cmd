@echo off
rem BingoRelay: restart node 10s after it exits
cd /d C:\bingo-relay
:loop
"C:\Program Files\nodejs\node.exe" bingo-relay.mjs > nul 2>> relay-crash.log
ping -n 11 127.0.0.1 > nul
goto loop
