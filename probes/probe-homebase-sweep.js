"use strict";
/**
 * probe-homebase-sweep.js — READ-ONLY. The HomeBase answers "query by date" with 0 records
 * even though latest-info says Back Yard has 20 events today. This tries many variants of
 * the clip-list query (command 10006 / 10017, start_time format, storage_cloud filter,
 * device filter, channel) for Back Yard / today, one every 1.5 s, and prints ONE short line
 * per variant: the HomeBase's return code, record count and the start of any data.
 * Only database QUERY commands are sent. No downloads. Writes only probe-homebase-sweep.log.
 * Never prints the config.
 *
 * Usage (normal Terminal, not Claude Code's sandbox):  node probe-homebase-sweep.js
 */
const fs = require("fs");
const path = require("path");
const readline = require("readline");

const cfg = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "config.json"), "utf8"));
const out = fs.createWriteStream(path.join(__dirname, "probe-homebase-sweep.log"), { flags: "w" });
const say = (m) => { const l = `[${new Date().toISOString()}] ${m}`; console.log(l); out.write(l + "\n"); };
const ask = (q) => new Promise((r) => { const rl = readline.createInterface({ input: process.stdin, output: process.stdout }); rl.question(q, (a) => { rl.close(); r(a.trim()); }); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pad2 = (n) => String(n).padStart(2, "0");
const ymd = (d) => `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}`;
const mask = (s) => String(s).replace(/("(?:account_id|user_id|admin_user_id|account|cipher_user_id)"\s*:\s*")[^"]*/g, "$1<masked>");

(async () => {
  const { EufySecurity, Device, Station, LogLevel } = require("eufy-security-client");
  let lastReply = null;
  const dbg = (msg, ...rest) => {
    if (!/CMD_DATABASE\s*:/.test(String(msg))) return;
    try { const o = rest.find((x) => x && typeof x === "object" && "payload" in x); lastReply = o ? String(o.payload) : null; } catch { /* ignore */ }
  };
  const quiet = { trace() {}, debug: dbg, info() {}, warn() {}, error() {}, fatal() {} };
  const eufy = await EufySecurity.initialize({
    username: cfg.eufy.username, password: cfg.eufy.password, country: cfg.eufy.country || "GB",
    persistentDir: cfg.persistentDir, p2pConnectionSetup: 2, pollingIntervalMinutes: 60, eventDurationSeconds: 30,
    logging: { level: LogLevel.Debug },
  }, quiet);
  let needCode = false;
  eufy.on("tfa request", () => { needCode = true; });
  await eufy.connect({ force: false });
  if (needCode) { const code = await ask("eufy verification code: "); await eufy.connect({ verifyCode: code, force: false }); }
  await sleep(5000);

  const hb = (await eufy.getStations()).find((s) => { try { return Station.isStation(s.getDeviceType()); } catch { return false; } });
  if (!hb) { say("no HomeBase found on the account"); process.exit(1); }
  const station = await eufy.getStation(hb.getSerial());
  const cams = (await eufy.getDevicesFromStation(hb.getSerial())).filter((d) => { try { return Device.isCamera(d.getDeviceType()) || Device.isDoorbell(d.getDeviceType()); } catch { return false; } });
  const cam = cams.find((d) => /back yard/i.test(d.getName())) || cams[0];
  say(`HomeBase ${hb.getSerial()} — sweeping "${cam.getName()}" ${cam.getSerial()} channel=${cam.getChannel()}, today ${ymd(new Date())}`);

  const day = ymd(new Date());
  const devFilters = { "dev": [{ device_sn: cam.getSerial() }], "all": [] };
  let n = 0;
  for (const cmd of [10006, 10017]) {
    for (const st of ["0", `${day}000000`]) {
      for (const sc of [-1, 0, 1, 2]) {
        for (const [dfName, df] of Object.entries(devFilters)) {
          for (const ch of [...new Set([0, cam.getChannel()])]) {
            n++;
            lastReply = null;
            const tag = `#${n} cmd=${cmd} start_time=${st === "0" ? "0" : "date000000"} storage_cloud=${sc} devices=${dfName} ch=${ch}`;
            try {
              station.p2pSession.sendCommandWithStringPayload({
                commandType: 1350,
                value: JSON.stringify({
                  account_id: station.rawStation.member.admin_user_id, cmd: 1306, mChannel: ch, mValue3: 0,
                  payload: {
                    cmd, table: "history_record_info", transaction: `${Date.now()}`,
                    payload: { count: 100, detection_type: 0, device_info: df, start_date: day, end_date: day, start_time: st, event_type: 0, flag: 0, res_unzip: 1, storage_cloud: sc, ai_type: 0 },
                  },
                }),
                channel: ch,
              }, { command: { name: "stationDatabaseQuery" } });
            } catch (e) { say(`${tag} -> threw ${String((e && e.message) || e)}`); continue; }
            await sleep(1500);
            if (lastReply === null) { say(`${tag} -> no reply`); continue; }
            let j = null;
            try { j = JSON.parse(lastReply); } catch { /* not JSON */ }
            if (!j) { say(`${tag} -> unparsed reply: ${mask(lastReply).slice(0, 200)}`); continue; }
            const dataLen = Array.isArray(j.data) ? j.data.length : (typeof j.data === "string" ? j.data.length : 0);
            const hit = dataLen > 0;
            say(`${tag} -> ${j.msg} (${j.mIntRet}) count=${j.count} dataLen=${dataLen}${hit ? "  <<< DATA" : ""}`);
            if (hit) say(`    ${mask(lastReply).slice(0, 900)}`);
          }
        }
      }
    }
  }
  say(`done — ${n} variants; see probe-homebase-sweep.log`);
  try { eufy.close(); } catch { /* ignore */ }
  out.end();
  setTimeout(() => process.exit(0), 1000);
})().catch((e) => { say(`probe failed: ${String((e && e.message) || e)}`); process.exit(1); });
