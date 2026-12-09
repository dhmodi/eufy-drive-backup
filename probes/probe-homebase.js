"use strict";
/**
 * probe-homebase.js — READ-ONLY diagnostic. Lists what the eufy account reports:
 *   - every station (HomeBase or standalone camera) and the devices under it
 *   - the cloud event list per station for the last N days: how many records,
 *     and whether they carry storage_path / hevc_storage_path / cipher_id
 * It sends no download commands and writes nothing but probe-homebase.log.
 * It never prints the config or any credential.
 *
 * Usage (in a normal Terminal, not inside Claude Code's sandbox):
 *   node probe-homebase.js [--days 2]
 */
const fs = require("fs");
const path = require("path");
const readline = require("readline");

const days = (() => { const i = process.argv.indexOf("--days"); return i > 0 ? parseInt(process.argv[i + 1], 10) || 2 : 2; })();
const cfg = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "config.json"), "utf8"));
const out = fs.createWriteStream(path.join(__dirname, "probe-homebase.log"), { flags: "w" });
const say = (m) => { const l = `[${new Date().toISOString()}] ${m}`; console.log(l); out.write(l + "\n"); };
const ask = (q) => new Promise((r) => { const rl = readline.createInterface({ input: process.stdin, output: process.stdout }); rl.question(q, (a) => { rl.close(); r(a.trim()); }); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const { EufySecurity, Device, Station } = require("eufy-security-client");
  const quiet = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {} };
  const eufy = await EufySecurity.initialize({
    username: cfg.eufy.username,
    password: cfg.eufy.password,
    country: cfg.eufy.country || "GB",
    persistentDir: cfg.persistentDir,
    p2pConnectionSetup: 2,
    pollingIntervalMinutes: 60,
    eventDurationSeconds: 30,
  }, quiet);

  let needCode = false;
  eufy.on("tfa request", () => { needCode = true; });
  eufy.on("captcha request", () => say("eufy asked for a captcha — open the eufy app and sign in once, then rerun."));
  await eufy.connect({ force: false });
  if (needCode) {
    const code = await ask("eufy verification code: ");
    await eufy.connect({ verifyCode: code, force: false });
  }
  await sleep(3000);

  say(`=== stations (lookback ${days} day(s)) ===`);
  const stations = await eufy.getStations();
  const stationSerials = [];
  for (const st of stations) {
    const sn = st.getSerial();
    stationSerials.push(sn);
    let isHb = false;
    try { isHb = Station.isStation(st.getDeviceType()); } catch { /* unknown */ }
    say(`station ${sn} name="${st.getName()}" type=${st.getDeviceType()} model=${st.getModel()} isHomeBase=${isHb}`);
    let devices = [];
    try { devices = await eufy.getDevicesFromStation(sn); } catch { /* none */ }
    if (!devices.length) say("  (no devices)");
    for (const d of devices) {
      let cam = false;
      try { cam = Device.isCamera(d.getDeviceType()) || Device.isDoorbell(d.getDeviceType()); } catch { /* unknown */ }
      say(`  device ${d.getSerial()} name="${d.getName()}" type=${d.getDeviceType()} model=${d.getModel()} isCamera=${cam} ownStation=${d.getSerial() === sn}`);
    }
  }

  say("=== cloud event list per station ===");
  const end = new Date();
  const start = new Date(end.getTime() - days * 24 * 3600 * 1000);
  for (const sn of stationSerials) {
    let recs = [];
    try { recs = await eufy.getApi().getVideoEvents(start, end, { deviceSN: "", stationSN: sn, storageType: 0 }, 200); }
    catch (e) { say(`station ${sn}: getVideoEvents threw ${String((e && e.message) || e)}`); continue; }
    const byDev = {};
    for (const r of recs) {
      const k = r.device_sn;
      const b = (byDev[k] = byDev[k] || { n: 0, storage_type: new Set(), path: 0, hevc: 0, cloud: 0, cipher: 0, ex: null });
      b.n++; b.storage_type.add(r.storage_type);
      if (r.storage_path) b.path++;
      if (r.hevc_storage_path) b.hevc++;
      if (r.cloud_path) b.cloud++;
      if (r.cipher_id) b.cipher++;
      if (!b.ex && (r.storage_path || r.hevc_storage_path)) b.ex = { storage_path: r.storage_path, hevc_storage_path: r.hevc_storage_path, cipher_id: r.cipher_id, start: new Date(r.start_time * 1000).toISOString() };
    }
    say(`station ${sn}: ${recs.length} cloud record(s)`);
    for (const [dev, b] of Object.entries(byDev)) {
      say(`  device ${dev}: ${b.n} record(s), storage_type=[${[...b.storage_type]}], with storage_path=${b.path}, hevc_storage_path=${b.hevc}, cloud_path=${b.cloud}, cipher_id=${b.cipher}`);
      if (b.ex) say(`    example: ${JSON.stringify(b.ex)}`);
    }
  }

  say("done — see probe-homebase.log");
  try { eufy.close(); } catch { /* ignore */ }
  out.end();
  setTimeout(() => process.exit(0), 1000);
})().catch((e) => { say(`probe failed: ${String((e && e.message) || e)}`); process.exit(1); });
