"use strict";
/**
 * probe-homebase-clip.js — tests the HomeBase 3 route found in eufy-mega-security:
 *   1. LIST   command 10011 on history_record_info (channel 255), today's date, over the
 *             library's existing P2P session. Prints how many rows, which are Back Yard's
 *             completed clips, and the first rows' storage_path / times.
 *   2. DOWNLOAD (one clip only: the shortest completed one) with a fresh P-256 recipient
 *             key per clip: command 1024 { key: <public point hex>, filepath }.
 *   3. DECODE the frames with solocam.decodeEccClip() using that recipient private key.
 * Writes probe-clip.h264|h265 and probe-clip.aac (raw) plus probe-homebase-clip.log.
 * It downloads ONE clip into the project folder. It does NOT touch state.json or Drive,
 * and never prints the config.
 *
 * Usage (normal Terminal, not Claude Code's sandbox):  node probe-homebase-clip.js
 */
const fs = require("fs");
const path = require("path");
const readline = require("readline");
const { createECDH } = require("crypto");
const solocam = require("../solocam.js");

const cfg = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "config.json"), "utf8"));
const out = fs.createWriteStream(path.join(__dirname, "probe-homebase-clip.log"), { flags: "w" });
const say = (m) => { const l = `[${new Date().toISOString()}] ${m}`; console.log(l); out.write(l + "\n"); };
const ask = (q) => new Promise((r) => { const rl = readline.createInterface({ input: process.stdin, output: process.stdout }); rl.question(q, (a) => { rl.close(); r(a.trim()); }); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pad2 = (n) => String(n).padStart(2, "0");
const ymd = (d) => `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}`;
const mask = (s) => String(s).replace(/("(?:account_id|user_id|admin_user_id|account|cipher_user_id)"\s*:\s*")[^"]*/g, "$1<masked>");
const PATH_RE = /^\/[A-Za-z0-9_-]{1,32}\/[A-Za-z0-9_-]{1,32}\/Camera\d{2}\/(\d{6})\/(\d{14})\/\2\.zxvideo$/;

(async () => {
  const { EufySecurity, Device, Station, LogLevel } = require("eufy-security-client");
  const replies = []; // parsed CMD_DATABASE reply objects, in arrival order
  const dbg = (msg, ...rest) => {
    if (!/CMD_DATABASE\s*:/.test(String(msg))) return;
    try {
      const o = rest.find((x) => x && typeof x === "object" && "payload" in x);
      if (o) replies.push({ at: Date.now(), raw: String(o.payload), json: (() => { try { return JSON.parse(String(o.payload)); } catch { return null; } })() });
    } catch { /* ignore */ }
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
  const accountId = station.rawStation.member.admin_user_id;
  say(`HomeBase ${hb.getSerial()} — camera "${cam.getName()}" ${cam.getSerial()} channel=${cam.getChannel()} type=${cam.getDeviceType()}`);

  // ---- 1. LIST (command 10011) ------------------------------------------------
  const day = ymd(new Date());
  let rows = null;
  for (const mCh of [255, 0]) {
    const transaction = `${Date.now()}`;
    const before = replies.length;
    say(`> list: cmd 10011, mChannel=${mCh}, date ${day}`);
    try {
      station.p2pSession.sendCommandWithStringPayload({
        commandType: 1350,
        value: JSON.stringify({
          account_id: accountId, cmd: 1306, mChannel: mCh, mValue3: 0,
          payload: { cmd: 10011, table: "history_record_info", transaction, payload: { count: 100, start_date: day, end_date: day, start_id: 0, end_id: 1, flag: 0, need_ai: 1, res_unzip: 1, update_time: "0", start_time: "0", alarm_id: "" } },
        }),
        channel: mCh,
      }, { command: { name: "stationDatabaseQueryLocal" } });
    } catch (e) { say(`  send threw: ${String((e && e.message) || e)}`); continue; }
    const t0 = Date.now();
    let hit = null;
    while (Date.now() - t0 < 15000 && !hit) {
      await sleep(300);
      hit = replies.slice(before).find((r) => r.json && r.json.cmd === 10011 && String(r.json.transaction) === transaction) || null;
      if (!hit) { const other = replies.slice(before).find((r) => r.json && r.json.cmd === 10011); if (other) hit = other; }
    }
    if (!hit) {
      const stray = replies.slice(before).map((r) => mask(r.raw).slice(0, 160));
      say(`  no 10011 reply in 15 s${stray.length ? "; other database replies: " + JSON.stringify(stray) : ""}`);
      continue;
    }
    say(`  reply: ${mask(hit.raw).slice(0, 400)}${hit.raw.length > 400 ? " …" : ""} (${hit.raw.length} chars)`);
    const j = hit.json;
    if (j.mIntRet !== 0) { say(`  HomeBase refused: ${j.msg} (${j.mIntRet})`); continue; }
    const table = Array.isArray(j.data) ? j.data.find((t) => t && t.table_name === "history_record_info") : null;
    rows = table && Array.isArray(table.payload) ? table.payload : [];
    break;
  }
  if (rows === null) { say("LIST FAILED — HomeBase did not return a usable 10011 history. Stopping."); finish(); return; }

  const mine = rows.filter((r) => r && r.device_sn === cam.getSerial());
  fs.writeFileSync(path.join(__dirname, "probe-homebase-rows.json"), JSON.stringify(mine.map((r) => ({ ...r, account: "<masked>" })), null, 1));
  const count = (key) => { const c = {}; for (const r of mine) { const v = String(r[key]); c[v] = (c[v] || 0) + 1; } return JSON.stringify(c); };
  say(`  rows on station: ${rows.length}; for ${cam.getName()}: ${mine.length} (saved to probe-homebase-rows.json, account masked)`);
  say(`  value counts for this camera: storage_type=${count("storage_type")} storage_cloud=${count("storage_cloud")} write_status=${count("write_status")} storage_status=${count("storage_status")} video_type=${count("video_type")} device_type=${count("device_type")}`);
  const withPath = mine.filter((r) => typeof r.storage_path === "string" && /\.zxvideo$/.test(r.storage_path));
  const strict = withPath.filter((r) => PATH_RE.test(r.storage_path) && r.write_status === 1 && r.storage_type === 2 && r.storage_cloud === 0);
  say(`  rows with a .zxvideo storage_path: ${withPath.length}; passing the gateway's strict checks: ${strict.length}`);
  for (const r of mine.slice(0, 3)) say(`  sample: ${JSON.stringify({ storage_path: r.storage_path, thumb_path: r.thumb_path, start_time: r.start_time, end_time: r.end_time, time_zone: r.time_zone, storage_type: r.storage_type, storage_cloud: r.storage_cloud, write_status: r.write_status, storage_status: r.storage_status, folder_size: r.folder_size, frame_num: r.frame_num })}`);
  const good = strict.length ? strict : withPath;
  if (!strict.length && withPath.length) say("  using a RELAXED filter (any .zxvideo path) for the download test");
  if (!good.length) { say("LIST WORKED but no row has a .zxvideo storage_path. Stopping before download — see the samples above."); finish(); return; }

  // ---- 2. DOWNLOAD one clip --------------------------------------------------
  const dur = (r) => Date.parse(String(r.end_time).replace(" ", "T") + "Z") - Date.parse(String(r.start_time).replace(" ", "T") + "Z");
  const settled = good.filter((r) => Date.now() - Date.parse(String(r.end_time).replace(" ", "T") + "Z") > 120000); // skip a clip that may still be recording
  const pick = (settled.length ? settled : good).slice().sort((a, b) => (dur(a) || 1e9) - (dur(b) || 1e9))[0];
  say(`> download: ${pick.storage_path} (start ${pick.start_time}, about ${Math.round(dur(pick) / 1000)} s)`);
  const ecdh = createECDH("prime256v1");
  const pub = ecdh.generateKeys().subarray(1).toString("hex");
  const priv = ecdh.getPrivateKey().toString("hex").padStart(64, "0");

  const sess = station.p2pSession;
  const items = [];
  const tally = {};
  const results = [];
  const dl = await new Promise((resolve) => {
    let done = false;
    const origBV = sess.handleDataBinaryAndVideo, origEnd = sess.endStream;
    const onRes = (st, res) => { results.push(`type ${res && res.command_type} code ${res && res.return_code}`); };
    eufy.on("station command result", onRes);
    const fin = (r) => { if (done) return; done = true; clearTimeout(timer); sess.handleDataBinaryAndVideo = origBV; sess.endStream = origEnd; eufy.removeListener("station command result", onRes); resolve(r); };
    const timer = setTimeout(() => fin({ ok: items.length > 0, reason: `timeout after ${items.length} media item(s)` }), 90000);
    sess.handleDataBinaryAndVideo = function (message) {
      const k = `dataType${message.dataType}/cmd${message.commandId}`; tally[k] = (tally[k] || 0) + 1;
      if (!done && message.dataType === 3) {
        if (message.commandId === 1300) { items.push({ kind: "v", data: Buffer.from(message.data), sign: message.signCode }); this.waitForStreamData(3, true); return; }
        if (message.commandId === 1301) { items.push({ kind: "a", data: Buffer.from(message.data), sign: message.signCode }); this.waitForStreamData(3, true); return; }
      }
      return origBV.call(this, message);
    };
    sess.endStream = function (datatype, ...rest) {
      const r = origEnd.call(this, datatype, ...rest);
      if (!done && datatype === 3) setTimeout(() => fin({ ok: items.length > 0, reason: items.length ? "stream ended" : "stream ended with no media" }), 300);
      return r;
    };
    try {
      sess.sendCommandWithStringPayload({
        commandType: 1350,
        value: JSON.stringify({ account_id: accountId, cmd: 1024, mChannel: cam.getChannel(), mValue3: 1024, payload: { key: pub, filepath: pick.storage_path } }),
        channel: cam.getChannel(),
      }, { command: { name: "deviceStartDownload" } });
    } catch (e) { fin({ ok: false, reason: `send threw: ${String((e && e.message) || e)}` }); }
  });
  const nv = items.filter((i) => i.kind === "v").length, na = items.filter((i) => i.kind === "a").length;
  say(`  download: ${dl.ok ? "received media" : "FAILED"} — ${dl.reason}; video items=${nv}, audio items=${na}, signed video=${items.filter((i) => i.kind === "v" && i.sign > 0).length}`);
  say(`  command results seen: ${results.join("; ") || "none"}`);
  say(`  inbound binary tally: ${JSON.stringify(tally)}`);
  if (!dl.ok) { say("DOWNLOAD FAILED. See the lines above (a code of -104 or -111 here is the HomeBase refusing)."); finish(); return; }

  // ---- 3. DECODE -------------------------------------------------------------
  try {
    const r = solocam.decodeEccClip(items, priv);
    const codec = solocam.detectCodec(r.video);
    const vf = path.join(__dirname, `probe-clip.${codec === "hevc" ? "h265" : "h264"}`), af = path.join(__dirname, "probe-clip.aac");
    fs.writeFileSync(vf, r.video); if (r.audio.length) fs.writeFileSync(af, r.audio);
    say(`DECODED OK: codec=${codec}, video ${r.video.length} bytes, audio ${r.audio.length} bytes, frames failing authentication=${r.badVideo}`);
    say(`  wrote ${path.basename(vf)}${r.audio.length ? " and probe-clip.aac" : ""} — not uploaded, state.json untouched`);
  } catch (e) {
    say(`DECODE FAILED: ${String((e && e.message) || e)}`);
  }
  finish();

  function finish() {
    say("done — see probe-homebase-clip.log");
    try { eufy.close(); } catch { /* ignore */ }
    out.end();
    setTimeout(() => process.exit(0), 1000);
  }
})().catch((e) => { say(`probe failed: ${String((e && e.message) || e)}`); process.exit(1); });
