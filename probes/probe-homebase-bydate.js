"use strict";
/**
 * probe-homebase-bydate.js — READ-ONLY. Sends the library's "query by date" (CMD 10006),
 * the HomeBase-style clip listing, to the HomeBase for each camera under it, for today and
 * yesterday. Prints the raw reply (cut to 1200 chars, ids masked) and a parsed summary:
 * how many records, and the storage_path / cipher_id / folder_size of the first few.
 * No downloads, no writes except probe-homebase-bydate.log. Never prints the config.
 *
 * Usage (normal Terminal, not Claude Code's sandbox):  node probe-homebase-bydate.js
 */
const fs = require("fs");
const path = require("path");
const readline = require("readline");

const cfg = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "config.json"), "utf8"));
const out = fs.createWriteStream(path.join(__dirname, "probe-homebase-bydate.log"), { flags: "w" });
const say = (m) => { const l = `[${new Date().toISOString()}] ${m}`; console.log(l); out.write(l + "\n"); };
const ask = (q) => new Promise((r) => { const rl = readline.createInterface({ input: process.stdin, output: process.stdout }); rl.question(q, (a) => { rl.close(); r(a.trim()); }); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const mask = (s) => String(s).replace(/("account_id"\s*:\s*")[^"]*/g, "$1<masked>").replace(/("(?:user_id|admin_user_id|account|cipher_user_id)"\s*:\s*")[^"]*/g, "$1<masked>");

(async () => {
  const { EufySecurity, Device, Station, LogLevel } = require("eufy-security-client");
  let raw = 0;
  const dbg = (msg, ...rest) => {
    if (!/CMD_DATABASE\s*:/.test(String(msg))) return;
    raw++;
    let payload = "";
    try { const o = rest.find((x) => x && typeof x === "object" && "payload" in x); payload = o ? String(o.payload) : JSON.stringify(rest); } catch { /* ignore */ }
    say(`  RAW reply #${raw} (${payload.length} chars): ${mask(payload).slice(0, 1200)}`);
  };
  const quiet = { trace() {}, debug: dbg, info() {}, warn() {}, error() {}, fatal() {} };
  const eufy = await EufySecurity.initialize({
    username: cfg.eufy.username, password: cfg.eufy.password, country: cfg.eufy.country || "GB",
    persistentDir: cfg.persistentDir, p2pConnectionSetup: 2, pollingIntervalMinutes: 60, eventDurationSeconds: 30,
    logging: { level: LogLevel.Debug },
  }, quiet);
  let needCode = false;
  eufy.on("tfa request", () => { needCode = true; });
  eufy.on("station database query by date", (st, code, data) => {
    const recs = data || [];
    say(`  event: query-by-date code=${code} records=${recs.length}`);
    for (const r of recs.slice(0, 3)) {
      say(`    ${JSON.stringify({ device_sn: r.device_sn, start: r.start_time && r.start_time.toISOString && r.start_time.toISOString(), storage_path: r.storage_path, cipher_id: r.cipher_id, folder_size: r.folder_size, video_type: r.video_type, storage_type: r.storage_type })}`);
    }
  });

  await eufy.connect({ force: false });
  if (needCode) { const code = await ask("eufy verification code: "); await eufy.connect({ verifyCode: code, force: false }); }
  await sleep(5000);

  const hb = (await eufy.getStations()).find((s) => { try { return Station.isStation(s.getDeviceType()); } catch { return false; } });
  if (!hb) { say("no HomeBase found on the account"); process.exit(1); }
  const station = await eufy.getStation(hb.getSerial());
  const cams = (await eufy.getDevicesFromStation(hb.getSerial())).filter((d) => { try { return Device.isCamera(d.getDeviceType()) || Device.isDoorbell(d.getDeviceType()); } catch { return false; } });
  say(`HomeBase ${hb.getSerial()} (${cams.length} camera(s))`);

  const now = new Date();
  const yesterday = new Date(now.getTime() - 24 * 3600 * 1000);
  for (const d of cams) {
    for (const [label, day] of [["today", now], ["yesterday", yesterday]]) {
      say(`> query-by-date "${d.getName()}" ${d.getSerial()} (${label})`);
      const before = raw;
      try { station.databaseQueryByDate([d.getSerial()], day, day); } catch (e) { say(`  threw: ${String((e && e.message) || e)}`); }
      await sleep(20000);
      if (raw === before) say("  no raw database reply in 20 s");
    }
  }
  say(`done — ${raw} raw reply(ies); see probe-homebase-bydate.log`);
  try { eufy.close(); } catch { /* ignore */ }
  out.end();
  setTimeout(() => process.exit(0), 1000);
})().catch((e) => { say(`probe failed: ${String((e && e.message) || e)}`); process.exit(1); });
