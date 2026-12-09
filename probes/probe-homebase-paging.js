"use strict";
/**
 * probe-homebase-paging.js — READ-ONLY. The HomeBase's clip list (command 10011) returns at most
 * `count` events for a day, newest first, and we have been sending count=100. This finds out how
 * to get PAST 100 events:
 *   1. Does the HomeBase honour a larger `count` (200, 500, 1000)?
 *   2. What does the reply say besides the rows (top-level and table-level fields, e.g. a cursor)?
 *   3. With a small page size (10), which cursor parameter returns exactly the NEXT 10 rows of the
 *      full list? Candidates: start_id / end_id from the last row or the reply, update_time,
 *      start_time in two formats.
 * Sends only history QUERY commands for today's date. No downloads. Writes only
 * probe-homebase-paging.log. Never prints the config.
 *
 * Usage (normal Terminal, not Claude Code's sandbox):  node probe-homebase-paging.js
 */
const fs = require("fs");
const path = require("path");
const readline = require("readline");
const solocam = require("../solocam.js");

const cfg = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "config.json"), "utf8"));
const out = fs.createWriteStream(path.join(__dirname, "probe-homebase-paging.log"), { flags: "w" });
const say = (m) => { const l = `[${new Date().toISOString()}] ${m}`; console.log(l); out.write(l + "\n"); };
const ask = (q) => new Promise((r) => { const rl = readline.createInterface({ input: process.stdin, output: process.stdout }); rl.question(q, (a) => { rl.close(); r(a.trim()); }); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pad2 = (n) => String(n).padStart(2, "0");
const ymd = (d) => `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}`;
const mask = (v) => JSON.stringify(v, (k, x) => (/^(account|account_id|user_id|admin_user_id|cipher_user_id)$/.test(k) ? "<masked>" : x));
const brief = (ids) => (ids.length ? `${ids.length} row(s) [${ids[0]} … ${ids[ids.length - 1]}]` : "0 rows");

(async () => {
  const { EufySecurity, Station, LogLevel } = require("eufy-security-client");
  const quiet = { trace() {}, debug: solocam.libraryDebug, info() {}, warn() {}, error() {}, fatal() {} };
  const eufy = await EufySecurity.initialize({
    username: cfg.eufy.username, password: cfg.eufy.password, country: cfg.eufy.country || "GB",
    persistentDir: cfg.persistentDir, p2pConnectionSetup: 2, pollingIntervalMinutes: 60, eventDurationSeconds: 30,
  }, quiet);
  let needCode = false;
  eufy.on("tfa request", () => { needCode = true; });
  await eufy.connect({ force: false });
  if (needCode) { const code = await ask("eufy verification code: "); await eufy.connect({ verifyCode: code, force: false }); }
  await sleep(5000);
  const hb = (await eufy.getStations()).find((s) => { try { return Station.isStation(s.getDeviceType()); } catch { return false; } });
  if (!hb) { say("no HomeBase found"); process.exit(1); }
  const station = await eufy.getStation(hb.getSerial());
  const day = ymd(new Date());
  say(`HomeBase ${hb.getSerial()} — history for ${day}`);

  // A raw query with any parameter overrides. Uses the same reply tap as the backup script.
  async function query(override) {
    const transaction = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
    let handler, timer;
    const reply = new Promise((resolve) => {
      timer = setTimeout(() => resolve(null), 15000);
      handler = (json) => { if (json.cmd === 10011 && String(json.transaction) === transaction) resolve(json); };
      solocam._hbListeners.add(handler);
    });
    eufy.setLoggingLevel("p2p", LogLevel.Debug);
    try {
      station.p2pSession.sendCommandWithStringPayload({
        commandType: 1350,
        value: JSON.stringify({
          account_id: station.rawStation.member.admin_user_id, cmd: 1306, mChannel: 255, mValue3: 0,
          payload: { cmd: 10011, table: "history_record_info", transaction, payload: { count: 100, start_date: day, end_date: day, start_id: 0, end_id: 1, flag: 0, need_ai: 1, res_unzip: 1, update_time: "0", start_time: "0", alarm_id: "", ...override } },
        }),
        channel: 255,
      }, { command: { name: "stationDatabaseQueryLocal" } });
      const json = await reply;
      if (!json) return null;
      const table = Array.isArray(json.data) ? json.data.find((t) => t && t.table_name === "history_record_info") : null;
      const rows = table && Array.isArray(table.payload) ? table.payload : [];
      return { json, table, rows, ids: rows.map((r) => r.record_id) };
    } finally {
      clearTimeout(timer); solocam._hbListeners.delete(handler);
      eufy.setLoggingLevel("p2p", LogLevel.Info);
      await sleep(400);
    }
  }

  // 1. count variants
  say("=== 1. does the HomeBase honour a larger count? ===");
  let full = null;
  for (const count of [10, 100, 200, 500, 1000]) {
    const r = await query({ count });
    say(`count=${count}: ${r ? brief(r.ids) : "NO ANSWER"}`);
    if (r && (!full || r.ids.length > full.ids.length)) full = r;
  }
  if (!full || !full.ids.length) { say("no rows today — nothing to page. Stopping."); finish(); return; }
  const ids = full.ids;
  say(`largest answer: ${ids.length} rows; order ${ids[0] > ids[ids.length - 1] ? "newest-first (record_id descending)" : "oldest-first (ascending)"}; ids strictly monotonic: ${ids.every((v, i) => i === 0 || (ids[0] > ids[ids.length - 1] ? v < ids[i - 1] : v > ids[i - 1]))}`);

  // 2. what else does the reply carry?
  say("=== 2. reply fields other than the rows ===");
  const base = await query({ count: 10 });
  const top = { ...base.json }; delete top.data;
  const tbl = { ...base.table }; delete tbl.payload;
  say(`top-level: ${mask(top)}`);
  say(`table-level: ${mask(tbl)}`);
  const lastRow = base.rows[base.rows.length - 1];
  say(`last row of the 10: record_id=${lastRow.record_id} start_time=${lastRow.start_time} update_time=${lastRow.update_time} create/other cursor-like fields: ${Object.keys(lastRow).filter((k) => /id$|time$/.test(k)).join(",")}`);

  // 3. cursor candidates, judged against the full list
  say("=== 3. which cursor returns the NEXT 10 rows? ===");
  const want = ids.slice(10, 20);
  const lastId = base.ids[base.ids.length - 1];
  const compact = (s) => String(s).replace(/[-: ]/g, "");
  const cands = [
    ["start_id = last record_id", { count: 10, start_id: lastId }],
    ["start_id = last record_id, end_id 0", { count: 10, start_id: lastId, end_id: 0 }],
    ["end_id = last record_id", { count: 10, start_id: 0, end_id: lastId }],
    ["start_id=0, end_id=last record_id-1", { count: 10, start_id: 0, end_id: lastId - 1 }],
    ["start_time = last row start_time (with dashes)", { count: 10, start_time: lastRow.start_time }],
    ["start_time = last row start_time (compact)", { count: 10, start_time: compact(lastRow.start_time) }],
    ["update_time = last row update_time", { count: 10, update_time: String(lastRow.update_time) }],
  ];
  if (base.table && (base.table.start_id !== undefined || base.table.end_id !== undefined)) {
    cands.push(["start_id = table.end_id", { count: 10, start_id: base.table.end_id }]);
    cands.push(["start_id = table.start_id, end_id = table.end_id", { count: 10, start_id: base.table.start_id, end_id: base.table.end_id }]);
  }
  if (base.json.end_id !== undefined) cands.push(["start_id = reply.end_id", { count: 10, start_id: base.json.end_id }]);
  for (const [label, o] of cands) {
    const r = await query(o);
    if (!r) { say(`${label}: NO ANSWER`); continue; }
    const same = r.ids.length === want.length && r.ids.every((v, i) => v === want[i]);
    const overlap = r.ids.filter((v) => base.ids.includes(v)).length;
    say(`${label}: ${brief(r.ids)}; overlap with page 1: ${overlap}; EXACTLY the next 10 of the full list: ${same ? "YES  <<<<<<" : "no"}`);
  }
  say(`(expected next 10: ${brief(want)})`);
  finish();

  function finish() {
    say("done — see probe-homebase-paging.log");
    try { eufy.close(); } catch { /* ignore */ }
    out.end();
    setTimeout(() => process.exit(0), 1000);
  }
})().catch((e) => { say(`probe failed: ${String((e && e.message) || e)}`); process.exit(1); });
