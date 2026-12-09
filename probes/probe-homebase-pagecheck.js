"use strict";
/**
 * probe-homebase-pagecheck.js — READ-ONLY. Checks the PRODUCTION paging code
 * (solocam.queryDayHomeBase) against the real HomeBase. For today's date it fetches the whole day
 * in one go (page size 1000) as the reference, then again with awkward page sizes (2, 7, and sizes
 * right at, just below and just above the day's row count), and reports for each whether the
 * paged result is IDENTICAL to the reference: same record ids, same order, nothing missing, nothing
 * repeated. Sends only history QUERY commands. No downloads. Writes only
 * probe-homebase-pagecheck.log. Never prints the config.
 *
 * Usage (normal Terminal, not Claude Code's sandbox):  node probe-homebase-pagecheck.js
 */
const fs = require("fs");
const path = require("path");
const readline = require("readline");
const solocam = require("../solocam.js");

const cfg = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "config.json"), "utf8"));
const out = fs.createWriteStream(path.join(__dirname, "probe-homebase-pagecheck.log"), { flags: "w" });
const say = (m) => { const l = `[${new Date().toISOString()}] ${m}`; console.log(l); out.write(l + "\n"); };
const ask = (q) => new Promise((r) => { const rl = readline.createInterface({ input: process.stdin, output: process.stdout }); rl.question(q, (a) => { rl.close(); r(a.trim()); }); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const { EufySecurity, Device, Station } = require("eufy-security-client");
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
  const cam = (await eufy.getDevicesFromStation(hb.getSerial())).find((d) => { try { return (Device.isCamera(d.getDeviceType()) || Device.isDoorbell(d.getDeviceType())) && /back yard/i.test(d.getName()); } catch { return false; } });
  const day = new Date();
  say(`HomeBase ${hb.getSerial()} — checking paging for ${day.toDateString()}, camera ${cam.getSerial()}`);

  const ref = await solocam.queryDayHomeBase(eufy, station, cam.getSerial(), day, 20000, { pageSize: 1000, maxPages: 5 });
  if (!ref || !ref.rowCount) { say("no events today — nothing to check"); finish(); return; }
  say(`reference (one page of 1000): ${ref.rowCount} event(s) station-wide, ${ref.records.length} clip(s) for this camera, pages=${ref.pages}, incomplete=${ref.incomplete}`);

  const n = ref.rowCount;
  const sizes = [...new Set([2, 3, 7, 10, Math.max(2, n - 1), n, n + 1, 100])].sort((a, b) => a - b);
  let bad = 0;
  for (const size of sizes) {
    const t0 = Date.now();
    const r = await solocam.queryDayHomeBase(eufy, station, cam.getSerial(), day, 20000, { pageSize: size, maxPages: 500 });
    if (!r) { say(`page size ${size}: NO ANSWER`); bad++; continue; }
    const sameIds = r.ids.length === ref.ids.length && r.ids.every((id, i) => id === ref.ids[i]);
    const noDup = new Set(r.ids).size === r.ids.length;
    const missing = ref.ids.filter((id) => !r.ids.includes(id)).length;
    const extra = r.ids.filter((id) => !ref.ids.includes(id)).length;
    const pass = sameIds && noDup && !r.incomplete && r.records.length === ref.records.length;
    if (!pass) bad++;
    say(`page size ${String(size).padStart(3)}: ${r.pages} page(s), ${r.rowCount} event(s), missing ${missing}, extra ${extra}, duplicates ${noDup ? "none" : "YES"}, incomplete=${r.incomplete}, ${((Date.now() - t0) / 1000).toFixed(1)}s -> ${pass ? "IDENTICAL to reference" : "DIFFERENT  <<<<<<"}`);
  }
  say(bad ? `RESULT: ${bad} page size(s) did NOT match — paging cannot be trusted yet` : `RESULT: every page size reproduced the full day exactly (${sizes.length} sizes, ${n} events)`);
  finish();

  function finish() {
    say("done — see probe-homebase-pagecheck.log");
    try { eufy.close(); } catch { /* ignore */ }
    out.end();
    setTimeout(() => process.exit(0), 1000);
  }
})().catch((e) => { say(`probe failed: ${String((e && e.message) || e)}`); process.exit(1); });
