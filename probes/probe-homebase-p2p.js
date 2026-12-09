"use strict";
/**
 * probe-homebase-p2p.js — READ-ONLY. Asks the HomeBase (over P2P) which clips it has,
 * for each camera under it, trying the query variants that might apply:
 *   format  A = "start_time":"0"           (what solocam.js sends; fixed standalone cameras)
 *           B = "start_time":"YYYYMMDD000000" (what eufy-security-client sends; HomeBase-style)
 *   channel 0 = what both send today
 *           N = the camera's own channel on the HomeBase (if different from 0)
 * It sends only database QUERY commands. No downloads, no writes except probe-homebase-p2p.log.
 * It never prints the config or any credential.
 *
 * Usage (normal Terminal, not Claude Code's sandbox):  node probe-homebase-p2p.js
 */
const fs = require("fs");
const path = require("path");
const readline = require("readline");

const cfg = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "config.json"), "utf8"));
const out = fs.createWriteStream(path.join(__dirname, "probe-homebase-p2p.log"), { flags: "w" });
const say = (m) => { const l = `[${new Date().toISOString()}] ${m}`; console.log(l); out.write(l + "\n"); };
const ask = (q) => new Promise((r) => { const rl = readline.createInterface({ input: process.stdin, output: process.stdout }); rl.question(q, (a) => { rl.close(); r(a.trim()); }); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pad2 = (n) => String(n).padStart(2, "0");
const ymd = (d) => `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}`;

async function ensureConnected(eufy, sn) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    try { if (await eufy.isStationConnected(sn)) return true; } catch { /* keep going */ }
    try { await eufy.connectToStation(sn); } catch { /* poll anyway */ }
    for (let t = 0; t < 30; t++) {
      await sleep(3000);
      try { if (await eufy.isStationConnected(sn)) return true; } catch { /* keep waiting */ }
    }
    say(`  HomeBase ${sn}: not connected after attempt ${attempt}/3`);
  }
  return false;
}

function query(eufy, station, deviceSn, day, { format, channel }, timeoutMs = 30000) {
  const sn = station.getSerial();
  return new Promise((resolve) => {
    const t = setTimeout(() => { eufy.removeListener("station database query local", h); resolve({ timedOut: true }); }, timeoutMs);
    const h = (st, code, data) => {
      if (st && st.getSerial && st.getSerial() !== sn) return;
      clearTimeout(t); eufy.removeListener("station database query local", h); resolve({ timedOut: false, code, data });
    };
    eufy.on("station database query local", h);
    station.p2pSession.sendCommandWithStringPayload({
      commandType: 1350,
      value: JSON.stringify({
        account_id: station.rawStation.member.admin_user_id,
        cmd: 1306,
        mChannel: channel,
        mValue3: 0,
        payload: {
          cmd: 10017,
          table: "history_record_info",
          transaction: `${Date.now()}`,
          payload: {
            count: 100, detection_type: 0, device_info: [{ device_sn: deviceSn }],
            start_date: ymd(day), end_date: ymd(day),
            start_time: format === "A" ? "0" : `${ymd(day)}000000`,
            event_type: 0, flag: 0, res_unzip: 1, storage_cloud: -1, ai_type: 0,
          },
        },
      }),
      channel,
    }, { command: { name: "stationDatabaseQueryLocal" } });
  });
}

(async () => {
  const { EufySecurity, Device, Station } = require("eufy-security-client");
  const quiet = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {} };
  const eufy = await EufySecurity.initialize({
    username: cfg.eufy.username, password: cfg.eufy.password, country: cfg.eufy.country || "GB",
    persistentDir: cfg.persistentDir, p2pConnectionSetup: 2, pollingIntervalMinutes: 60, eventDurationSeconds: 30,
  }, quiet);
  let needCode = false;
  eufy.on("tfa request", () => { needCode = true; });
  await eufy.connect({ force: false });
  if (needCode) { const code = await ask("eufy verification code: "); await eufy.connect({ verifyCode: code, force: false }); }
  await sleep(3000);

  const today = new Date();
  const days = [today, new Date(today.getTime() - 24 * 3600 * 1000)];
  for (const st of await eufy.getStations()) {
    let isHb = false;
    try { isHb = Station.isStation(st.getDeviceType()); } catch { /* unknown */ }
    if (!isHb) continue;
    const sn = st.getSerial();
    say(`HomeBase ${sn}: connecting …`);
    if (!(await ensureConnected(eufy, sn))) { say("  could not connect over P2P — stopping"); continue; }
    say("  connected");
    const station = await eufy.getStation(sn);
    const devices = (await eufy.getDevicesFromStation(sn)).filter((d) => { try { return Device.isCamera(d.getDeviceType()) || Device.isDoorbell(d.getDeviceType()); } catch { return false; } });
    for (const d of devices) {
      const ch = d.getChannel();
      say(`camera ${d.getSerial()} "${d.getName()}" channel=${ch}`);
      const variants = [{ format: "A", channel: 0 }, { format: "B", channel: 0 }];
      if (ch !== 0) variants.push({ format: "A", channel: ch }, { format: "B", channel: ch });
      for (const day of days) {
        for (const v of variants) {
          let r;
          try { r = await query(eufy, station, d.getSerial(), day, v); } catch (e) { r = { error: String((e && e.message) || e) }; }
          const tag = `  ${ymd(day)} format=${v.format} channel=${v.channel}:`;
          if (r.error) { say(`${tag} threw ${r.error}`); continue; }
          if (r.timedOut) { say(`${tag} NO ANSWER (30 s)`); continue; }
          const recs = Array.isArray(r.data) ? r.data : [];
          say(`${tag} code=${r.code} records=${recs.length}`);
          const s = recs.find((x) => x && x.history);
          if (s) say(`    sample: ${JSON.stringify({ storage_path: s.history.storage_path, cipher_id: s.history.cipher_id, storage_type: s.history.storage_type, storage_cloud: s.history.storage_cloud, device_type: s.history.device_type, keys: Object.keys(s.history).length })}`);
        }
      }
    }
  }
  say("done — see probe-homebase-p2p.log");
  try { eufy.close(); } catch { /* ignore */ }
  out.end();
  setTimeout(() => process.exit(0), 1000);
})().catch((e) => { say(`probe failed: ${String((e && e.message) || e)}`); process.exit(1); });
