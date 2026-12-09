#!/usr/bin/env node
"use strict";
/**
 * eufy-drive-backup.js — daily backup of eufy event clips to Google Drive.
 *
 * Setup: eufy cameras (SoloCam S340 x2, Video Doorbell E340), standalone OR attached to a
 * HomeBase 3. Since v1.3.0 a camera behind a HomeBase is checked on the HomeBase FIRST;
 * if the HomeBase gives no usable answer (or the camera is standalone) the camera's own
 * SD card is used, exactly as in v1.2.0.
 * How it works, once a day:
 *   1. Logs in to eufy (session cached, so the emailed code is only needed the first time).
 *   2. For each camera, one at a time: connects over P2P (home network; retried —
 *      the cameras sleep and are flaky), then lists each day of the last N days:
 *        - behind a HomeBase: from the HomeBase's own history (solocam.js
 *          queryDayHomeBase, command 10011);
 *        - otherwise (or as the fallback): from the camera's own SD-card event database
 *          (solocam.js queryDay — the library's own databaseQueryLocal returns 0 rows on
 *          these cameras, see solocam.js). Standalone cameras put nothing in eufy's cloud
 *          event list.
 *   3. Downloads each NEW clip (.zxvideo) while the camera is awake, decrypts it
 *      (solocam.js), muxes H.265/H.264 video + AAC audio into an .mp4 (ffmpeg).
 *   4. Uploads new clips to Google Drive with rclone (incremental).
 *   5. Records downloaded events in state.json so a rerun never re-downloads a clip.
 *   A camera that doesn't answer is skipped for this run; the next run's
 *   lookback window catches its clips up (as long as lookbackDays covers the gap).
 *
 * Ad hoc: run it whenever you like, node eufy-drive-backup.js. Each camera resumes from where its
 * last COMPLETED run stopped (state.json -> cameras), so nothing between runs is skipped. --days N or
 * --since DATE forces a fixed window instead.
 * Self-test (no login):  node eufy-drive-backup.js --self-test
 *
 * Needs on the Mac: Node >= 24, ffmpeg, rclone (all via Homebrew), and the Mac must be
 * awake and on home Wi-Fi when the job runs (launchd cannot wake a sleeping Mac).
 *
 * Credentials: eufy email/password live in config.json (chmod 600) or in the
 * EUFY_USERNAME / EUFY_PASSWORD environment variables (env wins). The eufy session
 * cache (cloud token) lives under persistentDir — keep that folder private too.
 *
 * Built against eufy-security-client 4.2.0. Verified live 2 Dec 2026 against the
 * Back Yard SoloCam S340: listing, download, decrypt and mux to a playable .mp4.
 */

const fs = require("fs");
const path = require("path");
const readline = require("readline");
const { execFile } = require("child_process");
const solocam = require("./solocam.js");

const VERSION = "1.4.0";

// ---------------------------------------------------------------------------
// small helpers
// ---------------------------------------------------------------------------

// When run by hand in a terminal, also keep the log files the scheduled job used to fill.
const LOG_TO_FILES = Boolean(process.stdout.isTTY);
function appendLog(file, line) {
  if (!LOG_TO_FILES) return;
  try { fs.appendFileSync(path.join(__dirname, file), line + "\n"); } catch { /* logging must never stop a run */ }
}

function log(msg) {
  const line = `[${new Date().toISOString()}] ${msg}`;
  console.log(line);
  appendLog("backup.log", line);
}

function logError(msg) {
  const line = `[${new Date().toISOString()}] ERROR: ${msg}`;
  console.error(line);
  appendLog("backup-error.log", line);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseArgs(argv) {
  const args = { config: path.join(__dirname, "config.json"), days: null, since: null, selfTest: false, cameras: [] };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--config" && argv[i + 1]) args.config = argv[++i];
    else if (argv[i] === "--days" && argv[i + 1]) args.days = parseInt(argv[++i], 10);
    else if (argv[i] === "--since" && argv[i + 1]) args.since = argv[++i];
    else if (argv[i] === "--self-test") args.selfTest = true;
    else if (argv[i] === "--camera" && argv[i + 1]) args.cameras.push(argv[++i].toLowerCase());
    else if (argv[i] === "--help" || argv[i] === "-h") args.help = true;
  }
  return args;
}

function usage() {
  console.log(`eufy-drive-backup.js v${VERSION}
Usage:
  node eufy-drive-backup.js [--config <path>] [--days <n> | --since <date>] [--camera <x>] [--self-test]

  With no window option, each camera resumes from where its last completed run stopped
  (first time: after its last downloaded clip; never further back than maxResumeDays).

  --config <path>   Config file (default: ./config.json next to this script)
  --days <n>        Force a fixed window: the last N days
  --since <date>    Force a fixed window from this date/time, e.g. 2026-12-08 or 2026-12-08T21:00
  --camera <x>      Only back up this camera (serial or name, e.g. "Doorbell"); repeatable
  --self-test       Check Node/ffmpeg/rclone/config without logging in to eufy
`);
}

function loadConfig(configPath) {
  if (!fs.existsSync(configPath)) {
    throw new Error(
      `Config file not found: ${configPath}\nCopy config.example.json to config.json and fill it in (see README.md).`
    );
  }
  const cfg = JSON.parse(fs.readFileSync(configPath, "utf8"));
  cfg.eufy = cfg.eufy || {};
  cfg.eufy.username = process.env.EUFY_USERNAME || cfg.eufy.username;
  cfg.eufy.password = process.env.EUFY_PASSWORD || cfg.eufy.password;
  cfg.downloadDir = cfg.downloadDir || path.join(__dirname, "clips");
  cfg.stateFile = cfg.stateFile || path.join(__dirname, "state.json");
  cfg.persistentDir = cfg.persistentDir || path.join(__dirname, ".eufy-session");
  cfg.rcloneRemote = cfg.rcloneRemote || "gdrive";
  cfg.driveFolder = cfg.driveFolder || "Eufy Backup";
  cfg.lookbackDays = cfg.lookbackDays || 2; // only for a camera with no history at all
  cfg.maxResumeDays = cfg.maxResumeDays || 14; // never search further back than this
  cfg.maxEvents = cfg.maxEvents || 200;
  cfg.downloadTimeoutSeconds = cfg.downloadTimeoutSeconds || 180;
  return cfg;
}

function validateConfig(cfg) {
  const problems = [];
  if (!cfg.eufy.username) problems.push("eufy.username missing (config or EUFY_USERNAME)");
  if (!cfg.eufy.password) problems.push("eufy.password missing (config or EUFY_PASSWORD)");
  if (!cfg.downloadDir) problems.push("downloadDir missing");
  if (!cfg.rcloneRemote) problems.push("rcloneRemote missing");
  return problems;
}

function runCmd(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    execFile(cmd, args, { ...opts, maxBuffer: 10 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({ code: err ? err.code ?? 1 : 0, stdout: String(stdout || ""), stderr: String(stderr || "") });
    });
  });
}

function commandExists(cmd) {
  return runCmd("which", [cmd]).then((r) => r.code === 0);
}

function prompt(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => rl.question(question, (answer) => {
    rl.close();
    resolve(answer);
  }));
}

function sanitise(name) {
  return String(name || "camera").replace(/[^A-Za-z0-9._-]+/g, "_").replace(/_+/g, "_").slice(0, 40);
}

function eventKey(ev) {
  return `${ev.device_sn}:${ev.start_time}`;
}

function clipFileName(ev) {
  const d = new Date(ev.start_time * 1000);
  const pad = (n) => String(n).padStart(2, "0");
  const stamp = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  return `${stamp}_${sanitise(ev.device_name)}_${ev.start_time}.mp4`;
}

// ---------------------------------------------------------------------------
// state file — which events are already downloaded
// ---------------------------------------------------------------------------

function loadState(stateFile) {
  try {
    const st = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    st.downloaded = st.downloaded || {};
    st.cameras = st.cameras || {}; // per camera: where the next run resumes (added in v1.4.0)
    return st;
  } catch {
    return { version: 2, downloaded: {}, cameras: {} };
  }
}

function saveState(stateFile, state) {
  fs.mkdirSync(path.dirname(stateFile), { recursive: true });
  fs.writeFileSync(stateFile, JSON.stringify(state, null, 2));
}

function pruneState(state) {
  const cutoff = Date.now() - 30 * 24 * 3600 * 1000;
  for (const key of Object.keys(state.downloaded)) {
    if (new Date(state.downloaded[key].at).getTime() < cutoff) delete state.downloaded[key];
  }
}

// ---------------------------------------------------------------------------
// ad hoc runs — where a run starts, where the next one resumes, and a lock
// ---------------------------------------------------------------------------

/** Latest start time (epoch seconds) of any clip already downloaded for this camera, or null. */
function lastDownloadedStart(state, serial) {
  const prefix = `${serial}:`;
  let best = null;
  for (const key of Object.keys(state.downloaded)) {
    if (!key.startsWith(prefix)) continue;
    const t = Number(key.slice(prefix.length));
    if (Number.isFinite(t) && (best === null || t > best)) best = t;
  }
  return best;
}

/** Where this camera's search window starts: { start: Date, source: string, capped: boolean }. */
function windowStart(cfg, state, serial, nowMs, forced) {
  if (forced) return { start: new Date(forced.ms), source: forced.label, capped: false };
  const floorMs = nowMs - cfg.maxResumeDays * 24 * 3600 * 1000;
  const saved = state.cameras && state.cameras[serial] ? Date.parse(state.cameras[serial].resumeFrom) : NaN;
  let startMs;
  let source;
  if (Number.isFinite(saved)) {
    startMs = saved;
    source = "resuming from where the last completed run stopped";
  } else {
    const last = lastDownloadedStart(state, serial);
    if (last !== null) { startMs = last * 1000; source = "starting from the last downloaded clip"; }
    else { startMs = nowMs - cfg.lookbackDays * 24 * 3600 * 1000; source = `no history yet — last ${cfg.lookbackDays} day(s)`; }
  }
  const capped = startMs < floorMs;
  return { start: new Date(capped ? floorMs : startMs), source, capped };
}

/**
 * Where the NEXT run should resume for one camera whose listing was answered (epoch seconds).
 *   unresolvedSec  start times of clips that failed or were left undone this run
 *   unanswered     days (Date) that were not fully listed
 * Everything older than this point is done. With nothing unresolved it is the run start minus a
 * 10-minute margin, so a clip that was still recording is picked up next time.
 */
function resumePoint({ unresolvedSec, unanswered, runStartMs, startMs }) {
  let t = unresolvedSec.length ? Math.min(...unresolvedSec) : Math.floor((runStartMs - 10 * 60 * 1000) / 1000);
  for (const d of unanswered || []) t = Math.min(t, Math.floor(d.getTime() / 1000));
  return Math.max(t, Math.floor(startMs / 1000)); // never earlier than this run's own window
}

const LOCK_FILE = path.join(__dirname, ".run.lock");

/** One run at a time: two runs would fight over the cameras and state.json. */
function acquireLock() {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fs.writeFileSync(LOCK_FILE, String(process.pid), { flag: "wx" });
      const release = () => { try { if (fs.readFileSync(LOCK_FILE, "utf8") === String(process.pid)) fs.unlinkSync(LOCK_FILE); } catch { /* already gone */ } };
      process.on("exit", release);
      process.on("SIGINT", () => process.exit(130));
      process.on("SIGTERM", () => process.exit(143));
      return true;
    } catch (err) {
      if (err.code !== "EEXIST") return true; // cannot create the lock (read-only folder?) — do not block the run
      let pid = NaN;
      try { pid = parseInt(fs.readFileSync(LOCK_FILE, "utf8"), 10); } catch { /* vanished */ }
      let alive = false;
      if (Number.isFinite(pid)) { try { process.kill(pid, 0); alive = true; } catch (e) { alive = e.code === "EPERM"; } }
      if (alive) {
        logError(`Another backup run is already in progress (pid ${pid}). Two runs at once interfere with each other — wait for it to finish.`);
        return false;
      }
      try { fs.unlinkSync(LOCK_FILE); } catch { /* raced with another run */ }
    }
  }
  return false;
}

// ---------------------------------------------------------------------------
// self-test — checks the Mac is ready, without logging in to eufy
// ---------------------------------------------------------------------------

async function selfTest(cfg) {
  console.log("eufy-drive-backup self-test (no eufy login)\n");
  let ok = true;
  const check = (label, passed, detail = "") => {
    console.log(`${passed ? "PASS" : "FAIL"}  ${label}${detail ? ` — ${detail}` : ""}`);
    if (!passed) ok = false;
  };

  const nodeMajor = parseInt(process.versions.node.split(".")[0], 10);
  check(`Node >= 24 (have ${process.versions.node})`, nodeMajor >= 24);
  check("ffmpeg on PATH", await commandExists("ffmpeg"));
  check("rclone on PATH", await commandExists("rclone"));

  if (await commandExists("rclone")) {
    const remotes = await runCmd("rclone", ["listremotes"]);
    const found = remotes.stdout.split("\n").map((s) => s.trim().replace(/:$/, ""));
    check(`rclone remote "${cfg.rcloneRemote}" configured`, found.includes(cfg.rcloneRemote), `remotes: ${found.filter(Boolean).join(", ") || "(none)"}`);
  }

  const problems = validateConfig(cfg);
  check("config valid", problems.length === 0, problems.join("; ") || "username/password present");

  try {
    fs.mkdirSync(cfg.downloadDir, { recursive: true });
    fs.accessSync(cfg.downloadDir, fs.constants.W_OK);
    check(`download dir writable (${cfg.downloadDir})`, true);
  } catch (err) {
    check(`download dir writable (${cfg.downloadDir})`, false, err.message);
  }

  try {
    require.resolve("eufy-security-client");
    check("eufy-security-client installed", true);
  } catch {
    check("eufy-security-client installed", false, 'run "npm install" in this folder');
  }

  console.log(ok ? "\nSelf-test passed. Run without --self-test to do a live backup." : "\nSelf-test found problems — fix the FAIL lines above, then rerun.");
  return ok;
}

// ---------------------------------------------------------------------------
// eufy login (first run asks for the emailed code)
// ---------------------------------------------------------------------------

async function login(eufy) {
  try {
    await eufy.connect({ force: false });
    log("Logged in to eufy.");
  } catch (err) {
    const msg = String((err && err.message) || err);
    if (/26052|verif|2fa|two.factor/i.test(msg)) {
      log("eufy wants the emailed verification code.");
      const code = (await prompt("Emailed verification code: ")).trim();
      await eufy.connect({ verifyCode: code, force: false });
      log("Logged in to eufy (code accepted).");
    } else {
      throw err;
    }
  }
}

// ---------------------------------------------------------------------------
// standalone cameras: connect, list (fixed local query), download + decrypt
// ---------------------------------------------------------------------------

function isVideoDevice(device, Device) {
  const type = device.getDeviceType();
  try {
    return Device.isCamera(type) || Device.isDoorbell(type);
  } catch {
    return type === 48 || type === 94; // S340 / E340, if the helper is unavailable
  }
}

/**
 * P2P connect() only STARTS the connection; battery cameras also need waking.
 * Poll until connected; re-issue the connect up to `attempts` times.
 */
async function ensureConnected(eufy, sn, attempts = 3, perAttemptSeconds = 90) {
  for (let a = 1; a <= attempts; a++) {
    try { if (await eufy.isStationConnected(sn)) return true; } catch { /* keep going */ }
    if (a > 1) log(`  reconnecting (attempt ${a}/${attempts}) …`);
    try { await eufy.connectToStation(sn); } catch { /* poll anyway */ }
    const deadline = Date.now() + perAttemptSeconds * 1000;
    while (Date.now() < deadline) {
      try { if (await eufy.isStationConnected(sn)) return true; } catch { /* keep waiting */ }
      await sleep(2000);
    }
  }
  return false;
}

/** Calendar days covering [start, end], oldest first. */
function daysInRange(start, end) {
  const days = [];
  const d = new Date(start.getFullYear(), start.getMonth(), start.getDate());
  const last = new Date(end.getFullYear(), end.getMonth(), end.getDate());
  while (d <= last) { days.push(new Date(d)); d.setDate(d.getDate() + 1); }
  return days;
}

/** List a camera's events in [start, end] from its own SD-card database. */
async function listCameraEvents(eufy, station, camera, start, end) {
  const sn = station.getSerial();
  const events = [];
  let answeredDays = 0;
  const unanswered = []; // days that were not fully listed
  for (const day of daysInRange(start, end)) {
    let recs = null;
    for (let attempt = 1; attempt <= 3 && recs === null; attempt++) {
      if (!(await ensureConnected(eufy, sn, 2))) break;
      try {
        recs = await solocam.queryDay(eufy, station, camera.getSerial(), day);
      } catch (err) {
        log(`  ${solocam.ymd(day)}: query error (${String((err && err.message) || err)})`);
        recs = null;
      }
      if (recs === null && attempt < 3) log(`  ${solocam.ymd(day)}: no answer, retrying …`);
    }
    if (recs === null) { log(`  ${solocam.ymd(day)}: camera did not answer the event query`); unanswered.push(day); continue; }
    // A freshly woken camera can answer its first query with an EMPTY list
    // (seen on the doorbell: 0, then 11 two seconds later). Confirm every 0.
    for (let confirm = 1; confirm <= 2 && recs.length === 0; confirm++) {
      await sleep(2000);
      try {
        const again = await solocam.queryDay(eufy, station, camera.getSerial(), day);
        if (again) recs = again;
      } catch { /* keep the empty answer */ }
    }
    answeredDays++;
    let inRange = 0;
    for (const r of recs) {
      const st = Math.floor(new Date(r.start).getTime() / 1000);
      const en = Math.floor(new Date(r.end).getTime() / 1000);
      if (!Number.isFinite(st) || st * 1000 < start.getTime() || st * 1000 > end.getTime()) continue;
      inRange++;
      events.push({
        station_sn: sn,
        device_sn: camera.getSerial(),
        device_name: camera.getName() || camera.getSerial(),
        start_time: st,
        end_time: Number.isFinite(en) ? en : st,
        storage_path: r.storage_path,
      });
    }
    log(`  ${solocam.ymd(day)}: ${recs.length} event(s) on camera, ${inRange} in window`);
  }
  return { events, answeredDays, unanswered };
}

/**
 * List a camera's clips from its HomeBase (a camera attached to a HomeBase keeps its clips on
 * the HomeBase, not on its own SD card). Same return shape as listCameraEvents;
 * answeredDays === 0 means the HomeBase gave no usable answer, and the caller falls back to
 * the camera's SD card.
 */
async function listHomeBaseEvents(eufy, station, camera, start, end) {
  const sn = station.getSerial();
  const events = [];
  let answeredDays = 0;
  const unanswered = []; // days that were not fully listed
  for (const day of daysInRange(start, end)) {
    let res = null;
    for (let attempt = 1; attempt <= 3 && res === null; attempt++) {
      if (!(await ensureConnected(eufy, sn, 2))) break;
      try {
        res = await solocam.queryDayHomeBase(eufy, station, camera.getSerial(), day);
      } catch (err) {
        log(`  ${solocam.ymd(day)}: HomeBase query error (${String((err && err.message) || err)})`);
        break; // a refusal will not change on a retry
      }
      if (res === null && attempt < 3) log(`  ${solocam.ymd(day)}: HomeBase gave no answer, retrying …`);
    }
    if (res === null) { log(`  ${solocam.ymd(day)}: HomeBase did not answer the event query`); unanswered.push(day); continue; }
    answeredDays++;
    if (res.pages > 1) log(`  ${solocam.ymd(day)}: the HomeBase listed this day in ${res.pages} pages (${res.rowCount} event(s) in all)`);
    if (res.incomplete) {
      logError(`  ${solocam.ymd(day)}: the HomeBase's list for this day is incomplete (a later page did not arrive) — older clips may be missing; the next run will look at this day again`);
      unanswered.push(day);
    }
    let inRange = 0;
    for (const r of res.records) {
      const st = Math.floor(new Date(r.start).getTime() / 1000);
      const en = Math.floor(new Date(r.end).getTime() / 1000);
      if (!Number.isFinite(st) || st * 1000 < start.getTime() || st * 1000 > end.getTime()) continue;
      inRange++;
      events.push({
        station_sn: sn,
        device_sn: camera.getSerial(),
        device_name: camera.getName() || camera.getSerial(),
        start_time: st,
        end_time: Number.isFinite(en) ? en : st,
        storage_path: r.storage_path,
        channel: camera.getChannel(),
      });
    }
    log(`  ${solocam.ymd(day)}: ${res.records.length} clip(s) on the HomeBase for this camera (${res.rowCount} event(s) for the whole HomeBase), ${inRange} in window`);
  }
  return { events, answeredDays, unanswered };
}

/** Download + decrypt one clip, mux to .mp4. Retries once after a reconnect. */
async function downloadClip(eufy, station, ev, outFile, timeoutSeconds, route = "sd") {
  let res = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    if (!(await ensureConnected(eufy, station.getSerial(), 2))) { res = { ok: false, reason: "camera not reachable" }; continue; }
    res = route === "homebase"
      ? await solocam.downloadHomeBase(eufy, station, ev.device_sn, ev.channel, ev.storage_path, timeoutSeconds * 1000)
      : await solocam.downloadStored(eufy, station, ev.device_sn, ev.storage_path, timeoutSeconds * 1000);
    if (res.ok || /file not found/.test(res.reason || "")) break;
    if (attempt < 2) { log(`  ${res.reason} — retrying once`); await sleep(3000); }
  }
  if (!res.ok) return res;
  return muxClip(res.video, res.audio, outFile);
}

/**
 * True if an HEVC stream carries more than one distinct VPS, SPS or PPS. An mp4 tagged hvc1 keeps
 * ONE set of parameter sets in its header, so segments that use a different set decode as garbage
 * (seen 9 Dec 2026: a HomeBase clip with two SPS decoded with hundreds of errors under hvc1 and
 * with none under hev1, which keeps them in-band).
 */
function hasChangingParameterSets(annexB) {
  const starts = [];
  for (let i = annexB.indexOf(Buffer.from([0, 0, 1])); i >= 0; i = annexB.indexOf(Buffer.from([0, 0, 1]), i + 3)) starts.push(i + 3);
  const seen = { 32: new Set(), 33: new Set(), 34: new Set() };
  for (let k = 0; k < starts.length; k++) {
    const type = (annexB[starts[k]] >> 1) & 0x3f;
    if (type < 32 || type > 34) continue;
    let end = k + 1 < starts.length ? starts[k + 1] - 3 : annexB.length;
    while (end > starts[k] && annexB[end - 1] === 0) end--; // trailing zeros belong to the next start code
    seen[type].add(annexB.subarray(starts[k], end).toString("hex"));
  }
  return [32, 33, 34].some((t) => seen[t].size > 1);
}

async function muxClip(video, audio, outFile) {
  const codec = solocam.detectCodec(video);
  const hevcTag = codec === "hevc" && hasChangingParameterSets(video) ? "hev1" : "hvc1";
  const videoTag = codec === "hevc" ? hevcTag : "avc1";
  if (hevcTag === "hev1") log("  note: this clip's video parameter sets change part-way — tagging it hev1 so every segment decodes");
  const tmpVideo = `${outFile}.${codec}.tmp`;
  const tmpAudio = `${outFile}.aac.tmp`;
  const rawOut = outFile.replace(/\.mp4$/, codec === "hevc" ? ".h265" : ".h264");
  fs.writeFileSync(tmpVideo, video);
  const hasAudio = audio && audio.length > 0;
  if (hasAudio) fs.writeFileSync(tmpAudio, audio);
  const cleanup = () => { for (const f of [tmpVideo, tmpAudio]) { try { fs.unlinkSync(f); } catch { /* ignore */ } } };
  if (!(await commandExists("ffmpeg"))) {
    fs.renameSync(tmpVideo, rawOut);
    cleanup();
    log(`  ffmpeg not found on PATH — saved raw ${path.basename(rawOut)} (no audio)`);
    return { ok: true, file: rawOut, audio: false };
  }
  const args = ["-y", "-v", "error", "-f", codec, "-i", tmpVideo];
  if (hasAudio) args.push("-f", "aac", "-i", tmpAudio, "-map", "0:v", "-map", "1:a");
  args.push("-c", "copy", "-tag:v", videoTag, "-movflags", "+faststart", outFile);
  let r = await runCmd("ffmpeg", args);
  if ((r.code !== 0 || !fs.existsSync(outFile) || fs.statSync(outFile).size === 0) && hasAudio) {
    log("  mux with audio failed, retrying video-only");
    r = await runCmd("ffmpeg", ["-y", "-v", "error", "-f", codec, "-i", tmpVideo, "-c", "copy", "-tag:v", videoTag, "-movflags", "+faststart", outFile]);
    if (r.code === 0) { cleanup(); return { ok: true, file: outFile, audio: false }; }
  }
  if (r.code !== 0 || !fs.existsSync(outFile) || fs.statSync(outFile).size === 0) {
    try { fs.unlinkSync(outFile); } catch { /* ignore */ }
    fs.renameSync(tmpVideo, rawOut);
    cleanup();
    log(`  ffmpeg mux failed (${r.stderr.trim().slice(-200)}); kept raw ${path.basename(rawOut)}`);
    return { ok: true, file: rawOut, audio: false };
  }
  cleanup();
  return { ok: true, file: outFile, audio: hasAudio };
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) { usage(); return 0; }

  const cfg = loadConfig(args.config);
  cfg.onlyCameras = args.cameras;
  let forced = null; // a fixed window requested on the command line
  if (args.since) {
    const ms = Date.parse(args.since);
    if (!Number.isFinite(ms)) { logError(`--since: cannot read the date "${args.since}" (try 2026-12-08 or 2026-12-08T21:00)`); return 1; }
    forced = { ms, label: `--since ${args.since}` };
  } else if (args.days) {
    forced = { ms: Date.now() - args.days * 24 * 3600 * 1000, label: `--days ${args.days}` };
  }

  if (args.selfTest) {
    return (await selfTest(cfg)) ? 0 : 1;
  }

  const problems = validateConfig(cfg);
  if (problems.length) {
    logError(`Config problems: ${problems.join("; ")}`);
    return 1;
  }

  if (!acquireLock()) return 1;

  fs.mkdirSync(cfg.downloadDir, { recursive: true });
  fs.mkdirSync(cfg.persistentDir, { recursive: true });
  try { fs.chmodSync(cfg.persistentDir, 0o700); } catch { /* ignore */ }

  const state = loadState(cfg.stateFile);
  pruneState(state);

  // eufy login — loaded lazily so --self-test never needs the library.
  const { EufySecurity, Device, LogLevel } = require("eufy-security-client");
  log(`eufy-drive-backup v${VERSION}${forced ? ` — fixed window (${forced.label})` : " — resuming each camera from its last completed run"}`);
  // Library log (info and up) goes to library.log, overwritten each run — the
  // library drops ALL logging unless a logger is passed to initialize().
  const libLog = fs.createWriteStream(path.join(__dirname, "library.log"), { flags: "w" });
  const libWrite = (lvl) => (msg, ...rest) => {
    let extra = "";
    try { extra = rest.length ? " " + JSON.stringify(rest).slice(0, 2000) : ""; } catch { /* ignore */ }
    libLog.write(`${new Date().toISOString()} ${lvl} ${msg}${extra}\n`);
  };
  const eufy = await EufySecurity.initialize({
    username: cfg.eufy.username,
    password: cfg.eufy.password,
    country: cfg.eufy.country || "GB",
    persistentDir: cfg.persistentDir,
    p2pConnectionSetup: 2, // QUICKEST
    pollingIntervalMinutes: 60,
    eventDurationSeconds: 30,
    logging: { level: LogLevel.Info },
  }, { trace() {}, debug: solocam.libraryDebug, info: libWrite("INFO"), warn: libWrite("WARN"), error: libWrite("ERROR"), fatal: libWrite("FATAL") });

  let fatal = null;
  const downloaded = [];
  const failed = [];
  const skipped = [];
  const unreachable = [];
  let listed = 0;
  try {
    eufy.on("captcha request", () => {
      logError("eufy asked for a captcha — this run cannot continue. Open the eufy app once and sign in there, then rerun.");
    });
    await login(eufy);

    const end = new Date();
    const runStartMs = end.getTime();
    log(`Looking for events up to ${end.toISOString()} …`);

    // One camera at a time: connect, list its events, download the new ones
    // while it is awake. Standalone cameras keep events on their own SD card
    // (the cloud event list is empty for them).
    const stations = await eufy.getStations();
    for (const st of stations) {
      const sn = st.getSerial();
      let devices = [];
      try { devices = await eufy.getDevicesFromStation(sn); } catch { /* none */ }
      const cameras = devices.filter((d) => isVideoDevice(d, Device)).filter((d) => !cfg.onlyCameras.length ||
        cfg.onlyCameras.includes(d.getSerial().toLowerCase()) || cfg.onlyCameras.includes(String(d.getName() || "").toLowerCase()));
      if (!cameras.length) continue; // HomeBase with no cameras, SmartTrack tag, …
      const station = await eufy.getStation(sn);
      for (const camera of cameras) {
        const name = camera.getName() || camera.getSerial();
        log(`${name} (${camera.getSerial()}): connecting …`);
        if (!(await ensureConnected(eufy, sn, 3))) {
          logError(`${name}: camera did not answer over P2P after 3 tries — skipped this run (next run will catch up)`);
          unreachable.push(name);
          continue;
        }
        const win = windowStart(cfg, state, camera.getSerial(), runStartMs, forced);
        const start = win.start;
        log(`${name}: window starts ${start.toISOString()} (${win.source}${win.capped ? `; capped at ${cfg.maxResumeDays} days` : ""})`);
        // A camera that is its own station is standalone: SD card only. A camera attached to a
        // HomeBase keeps its clips on the HomeBase, so look there first, then fall back to SD.
        let listing = null;
        let route = "sd";
        if (camera.getSerial() !== sn) {
          log(`${name}: attached to HomeBase ${sn} — checking the HomeBase first`);
          listing = await listHomeBaseEvents(eufy, station, camera, start, end);
          if (listing.answeredDays > 0) route = "homebase";
          else log(`${name}: the HomeBase gave no usable answer — falling back to the camera's own SD card`);
        }
        if (route === "sd") listing = await listCameraEvents(eufy, station, camera, start, end);
        const { events, answeredDays } = listing;
        if (answeredDays === 0) {
          logError(`${name}: connected but never answered the event query — skipped this run`);
          unreachable.push(name);
          continue;
        }
        listed += events.length;
        const nowSec = Math.floor(Date.now() / 1000);
        const pendingAll = events
          .filter((ev) => ev.end_time + 15 <= nowSec) // skip a clip still recording
          .filter((ev) => {
            if (state.downloaded[eventKey(ev)]) { skipped.push({ ev, reason: "already downloaded" }); return false; }
            return true;
          })
          .sort((a, b) => a.start_time - b.start_time);
        const pending = pendingAll.slice(0, cfg.maxEvents);
        const unresolvedSec = pendingAll.slice(cfg.maxEvents).map((e) => e.start_time); // beyond maxEvents: left for next time
        log(`${name}: ${events.length} event(s) in window (${route === "homebase" ? "HomeBase" : "SD card"}), ${pending.length} new`);
        let consecutiveFails = 0;
        for (const [idx, ev] of pending.entries()) {
          if (consecutiveFails >= 3) {
            logError(`${name}: 3 downloads in a row failed on connection — leaving the other ${pending.length - idx} clip(s) for the next run`);
            unreachable.push(`${name} (partial)`);
            unresolvedSec.push(...pending.slice(idx).map((e) => e.start_time));
            break;
          }
          const outFile = path.join(cfg.downloadDir, clipFileName(ev));
          log(`Downloading ${name} @ ${new Date(ev.start_time * 1000).toISOString()} (${path.basename(ev.storage_path)}) …`);
          const result = await downloadClip(eufy, station, ev, outFile, cfg.downloadTimeoutSeconds, route);
          if (result.ok) {
            state.downloaded[eventKey(ev)] = { file: path.basename(result.file), at: new Date().toISOString() };
            saveState(cfg.stateFile, state);
            downloaded.push(result.file);
            log(`  saved ${path.basename(result.file)}${result.audio ? " (with audio)" : " (video only)"}`);
            consecutiveFails = 0;
          } else {
            failed.push({ ev, reason: result.reason });
            unresolvedSec.push(ev.start_time);
            logError(`  failed: ${result.reason}`);
            if (/not reachable|timeout|no video frames/.test(result.reason || "")) consecutiveFails++;
            else consecutiveFails = 0;
          }
        }
        // Remember where this camera is done up to, so the next ad hoc run starts there. A fixed
        // window that does not reach back to the old resume point must not move it forward.
        const prevResume = state.cameras[camera.getSerial()] ? Date.parse(state.cameras[camera.getSerial()].resumeFrom) : NaN;
        if (!forced || !Number.isFinite(prevResume) || start.getTime() <= prevResume) {
          const resumeSec = resumePoint({ unresolvedSec, unanswered: listing.unanswered, runStartMs, startMs: start.getTime() });
          state.cameras[camera.getSerial()] = { resumeFrom: new Date(resumeSec * 1000).toISOString(), updatedAt: new Date().toISOString(), route };
          saveState(cfg.stateFile, state);
          log(`${name}: next run resumes from ${new Date(resumeSec * 1000).toISOString()}${unresolvedSec.length ? ` (${unresolvedSec.length} clip(s) still to do)` : ""}`);
        } else {
          log(`${name}: fixed window does not reach back to ${new Date(prevResume).toISOString()} — resume point left unchanged`);
        }
      }
    }
    log(`Listed ${listed} event(s) across cameras.`);
  } catch (err) {
    fatal = err;
    logError(`Fatal: ${String((err && err.message) || err)}`);
  } finally {
    try { eufy.close(); } catch { /* ignore */ }
  }

  // Upload whatever is on disk to Drive, even if some clips failed.
  if (!fatal) {
    log(`Uploading to Google Drive (${cfg.rcloneRemote}:${cfg.driveFolder}) …`);
    const up = await runCmd("rclone", ["copy", cfg.downloadDir, `${cfg.rcloneRemote}:${cfg.driveFolder}`,
      "--include", "*.mp4", "--include", "*.h264", "--include", "*.h265"]);
    if (up.code !== 0) {
      logError(`rclone failed (code ${up.code}): ${up.stderr.slice(-500)}`);
      fatal = new Error("rclone upload failed");
    } else {
      log("Upload done.");
    }
  }

  log(`Summary: ${downloaded.length} clip(s) downloaded, ${failed.length} failed, ${skipped.length} already had, ${unreachable.length} camera(s) unreachable${unreachable.length ? ` (${unreachable.join(", ")})` : ""}.`);
  if (failed.length) failed.forEach((f) => logError(`  failed: ${f.ev.device_name || f.ev.device_sn} @ ${new Date(f.ev.start_time * 1000).toISOString()} — ${f.reason}`));
  return fatal ? 1 : 0;
}

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    logError(String((err && err.stack) || err));
    process.exit(1);
  });
