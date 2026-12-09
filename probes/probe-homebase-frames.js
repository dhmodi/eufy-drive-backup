"use strict";
/**
 * probe-homebase-frames.js — diagnoses the one damaged clip from the first end-to-end run
 * (Back Yard 2026-12-09 07:51:25: all 896 frames present, but ffmpeg reports corrupt HEVC data).
 * Downloads that SAME clip from the HomeBase twice, and for each download reports:
 *   - media item counts by signature flag, and any frame whose message length does not match its
 *     own header (a split or short frame), plus timestamp order problems
 *   - the decoder's own count of frames that failed authentication
 *   - a SHA-1 of the decoded video, so the two downloads can be compared:
 *       same hash both times  -> the data on the HomeBase / our decoder is deterministic
 *       different hashes      -> packets are being lost or reordered in transit
 * Writes probe-frames-run1.h265 and probe-frames-run2.h265 (+ .aac). Read-only on the HomeBase.
 * Does not touch state.json or Drive and never prints the config.
 *
 * Usage (normal Terminal, not Claude Code's sandbox):  node probe-homebase-frames.js [stamp]
 *   stamp defaults to 20261209075125 (the damaged clip)
 */
const fs = require("fs");
const path = require("path");
const readline = require("readline");
const crypto = require("crypto");
const solocam = require("../solocam.js");

const stamp = process.argv[2] || "20261209075125";
const cfg = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "config.json"), "utf8"));
const out = fs.createWriteStream(path.join(__dirname, "probe-homebase-frames.log"), { flags: "w" });
const say = (m) => { const l = `[${new Date().toISOString()}] ${m}`; console.log(l); out.write(l + "\n"); };
const ask = (q) => new Promise((r) => { const rl = readline.createInterface({ input: process.stdin, output: process.stdout }); rl.question(q, (a) => { rl.close(); r(a.trim()); }); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha = (b) => crypto.createHash("sha1").update(b).digest("hex").slice(0, 16);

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
  const cam = (await eufy.getDevicesFromStation(hb.getSerial())).find((d) => /back yard/i.test(d.getName()));
  const ym = stamp.slice(0, 6);
  const filepath = `/zx/emmcdata/Camera${String(cam.getChannel()).padStart(2, "0")}/${ym}/${stamp}/${stamp}.zxvideo`;
  say(`clip ${filepath}  (camera "${cam.getName()}" channel ${cam.getChannel()})`);

  const hashes = [];
  for (let run = 1; run <= 2; run++) {
    const t0 = Date.now();
    const res = await solocam.downloadHomeBase(eufy, station, cam.getSerial(), cam.getChannel(), filepath, 120000, { keepItems: true });
    const secs = ((Date.now() - t0) / 1000).toFixed(1);
    const items = res.items || [];
    const v = items.filter((i) => i.kind === "v"), a = items.filter((i) => i.kind === "a");
    const signs = {};
    for (const i of v) signs[`sign${i.sign}`] = (signs[`sign${i.sign}`] || 0) + 1;
    let lenMismatch = 0, shortMsg = 0, tsBack = 0, lastTs = null;
    const examples = [];
    v.forEach((i, idx) => {
      const f = i.data;
      if (f.length < 22) { shortMsg++; return; }
      const hdr = i.sign > 0 ? 179 : 22;
      const len = f.readUInt32LE(0);
      if (f.length < hdr || len !== f.length - hdr) { lenMismatch++; if (examples.length < 6) examples.push(`#${idx} sign=${i.sign} msgBytes=${f.length} headerSaysPayload=${len} expected=${f.length - hdr}`); }
      const ts = f.readUIntLE(14, 6);
      if (lastTs !== null && ts < lastTs) tsBack++;
      lastTs = ts;
    });
    const sizes = v.map((i) => i.data.length).sort((x, y) => y - x);
    say(`run ${run}: ${res.ok ? "decoded" : "FAILED: " + res.reason} in ${secs}s — video items ${v.length}, audio items ${a.length}, ${JSON.stringify(signs)}`);
    say(`  length-vs-header mismatches: ${lenMismatch}; messages < 22 bytes: ${shortMsg}; timestamps going backwards: ${tsBack}; largest messages: ${sizes.slice(0, 3).join(", ")} bytes`);
    for (const e of examples) say(`    mismatch ${e}`);
    if (res.ok) {
      hashes.push(sha(res.video));
      say(`  decoder: frames failing authentication=${res.badVideo}; decoded video ${res.video.length} bytes sha1=${hashes[run - 1]}; audio ${res.audio.length} bytes`);
      fs.writeFileSync(path.join(__dirname, `probe-frames-run${run}.h265`), res.video);
      if (res.audio.length) fs.writeFileSync(path.join(__dirname, `probe-frames-run${run}.aac`), res.audio);
    }
    await sleep(3000);
  }
  if (hashes.length === 2) say(hashes[0] === hashes[1] ? "RESULT: both downloads are byte-identical (deterministic)" : "RESULT: the two downloads DIFFER (transport loss or reordering)");
  say("done — see probe-homebase-frames.log");
  try { eufy.close(); } catch { /* ignore */ }
  out.end();
  setTimeout(() => process.exit(0), 1000);
})().catch((e) => { say(`probe failed: ${String((e && e.message) || e)}`); process.exit(1); });
