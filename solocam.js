"use strict";
/**
 * solocam.js — event listing + clip download for STANDALONE eufy cameras
 * (SoloCam S340 T8170, and siblings), on top of eufy-security-client 4.2.0.
 *
 * Why this exists (found 2 Dec 2026 from raw P2P logs):
 *  - The library's databaseQueryLocal() sends start_time "YYYYMMDD000000"; the
 *    camera answers with an EMPTY list. The same query with start_time "0" (as
 *    the eufy app / eufy-mega-security send it) returns the day's events.
 *  - Clips live at /media/mmcblk0p1/Camera00/event/<yyyyMM>/<yyyyMMdd>/<stamp>.zxvideo
 *    and download with a plain CMD_DOWNLOAD_VIDEO (no cipher_id). The camera's
 *    reply carries a 10-digit code; keyframes have their first 128 bytes
 *    AES-128-ECB encrypted with a key derived from (serial, p2p_did, code).
 *    The library can't decrypt that (it expects an RSA-wrapped key and discards
 *    the stream), so we capture the raw frames ourselves and decrypt them here.
 *
 * Key derivation (imageKey) and the stored-video decode are ported from
 * eufy-mega-security (MIT, github.com/mscodemonkey/eufy-mega-security,
 * eufy_event_gateway/src/mega/image.ts + src/stream/stored-recordings.ts).
 */
const crypto = require("crypto");

const CMD_DATABASE = 1306;
const CMD_DATABASE_QUERY_LOCAL = 10017;
const CMD_SET_PAYLOAD = 1350;
const CMD_DOWNLOAD_VIDEO = 1024;
const CMD_VIDEO_FRAME = 1300;
const CMD_AUDIO_FRAME = 1301;
const DT_DATA = 0;
const DT_BINARY = 3;

const pad2 = (n) => String(n).padStart(2, "0");
const ymd = (d) => `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}`;

function idSuffix(p2pDid) {
  const m = /^[A-Z]+-(\d+)-[A-Z]+$/.exec(p2pDid || "");
  if (!m) return 0;
  const g = m[1];
  const third = parseInt(g[3] || "0", 10);
  return parseInt(g[0] || "0", 10) + parseInt(g[1] || "0", 10) + third + (third < 5 ? third : 0) + parseInt(g[5] || "0", 10);
}

/** eufy's native media key: hex string; stored clips use its first 16 ASCII chars. */
function imageKey(serial, p2pDid, code) {
  const suffix = idSuffix(p2pDid);
  const offset = (parseInt(serial.slice(-1) || "0", 16) + 10) % 10;
  const base = `${serial.substring(offset)}${suffix}`;
  const seed = crypto.createHash("md5").update(`${1000 - suffix}${parseInt(code.substring(2), 10)}`).digest("hex").toUpperCase();
  const bytes = [...crypto.createHash("sha256").update(`01${base}${seed}`).digest()];
  const start = bytes[10];
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i];
    const adj = i < bytes.length - 1 ? bytes[i + 1] : start;
    if (i === bytes.length - 1 || (i & 1) !== 0) {
      if (b > 126 || adj > 126) bytes[i] = b < adj || b === adj ? adj - b : b - adj;
    } else if (b < 125 || adj < 125) {
      bytes[i] = adj + b;
    }
  }
  return Buffer.from(bytes.slice(16)).toString("hex").toUpperCase();
}

/** Raw 1300 frames (22-byte header + H.264) -> Annex-B H.264, decrypting keyframes. */
function decodeStoredVideo(frames, serial, p2pDid, code) {
  const key = Buffer.from(imageKey(serial, p2pDid, code), "ascii").subarray(0, 16);
  const out = [];
  let index = -1;
  let prevSeq = -1;
  for (const { data, sign } of frames) {
    index++;
    const len = data.readUInt32LE(0);
    const seq = data.readUInt16LE(6);
    let media = data.subarray(22, 22 + len);
    // A frame bigger than the camera's 400 KiB message cap arrives as several
    // messages with the SAME sequence number. Each piece flagged sign 1 still has
    // its own first 128 bytes encrypted, but follow-on pieces carry no start code.
    const continuation = index > 0 && seq === prevSeq;
    prevSeq = seq;
    if (sign === 1) {
      if (media.length < 128) throw new Error("encrypted frame truncated");
      const d = crypto.createDecipheriv("aes-128-ecb", key, null);
      d.setAutoPadding(false);
      media = Buffer.concat([d.update(media.subarray(0, 128)), d.final(), media.subarray(128)]);
    }
    if (!continuation && !media.subarray(0, 4).equals(Buffer.from([0, 0, 0, 1])) && !media.subarray(0, 3).equals(Buffer.from([0, 0, 1]))) {
      throw new Error(`video frame ${index}/${frames.length} (sign ${sign}, ${data.length - 22}/${len} bytes) did not decrypt to a start code: ${media.subarray(0, 8).toString("hex")}`);
    }
    out.push(media);
  }
  return Buffer.concat(out);
}

/** Codes from recent download replies, newest last (a reply can arrive late, during the NEXT download). */
const recentCodes = [];
function rememberCode(code) {
  const i = recentCodes.indexOf(code);
  if (i !== -1) recentCodes.splice(i, 1);
  recentCodes.push(code);
  if (recentCodes.length > 20) recentCodes.shift();
}

/** Record every CMD_DOWNLOAD_VIDEO reply on this session, for its lifetime (installed once). */
function ensureCodeTap(sess) {
  if (sess.__solocamTap) return;
  sess.__solocamTap = true;
  const orig = sess.handleData;
  sess.handleData = function (message) {
    // Read the reply AFTER the library's handler: on encrypted sessions (e.g. the
    // E340 doorbell) the library decrypts message.data in place.
    const before = message && message.data ? Buffer.from(message.data) : null;
    const ret = orig.call(this, message);
    try {
      if (message.dataType === DT_DATA && message.commandId === CMD_DOWNLOAD_VIDEO) {
        for (const buf of [message.data, before]) {
          if (!buf || buf.length < 14) continue;
          const rc = buf.readInt32LE(0);
          const s = buf.subarray(4).toString("ascii").split("\0")[0];
          if (rc === 0 && !/^\d{10}$/.test(s)) continue; // not readable in this form, try the other
          if (rc === 0) rememberCode(s);
          if (typeof sess.__solocamOnReply === "function") sess.__solocamOnReply(rc, s);
          break;
        }
      }
    } catch { /* never break the library's parser */ }
    return ret;
  };
}

/** Return the code whose key turns the first encrypted keyframe into a start code, or null. */
function pickCode(frames, serial, p2pDid, candidates) {
  const first = frames.find((f) => f.sign === 1);
  if (!first) return candidates[0] || null; // nothing encrypted: any code (or none) works
  const media = first.data.subarray(22, 22 + first.data.readUInt32LE(0));
  if (media.length < 128) return null;
  for (const code of candidates) {
    const key = Buffer.from(imageKey(serial, p2pDid, code), "ascii").subarray(0, 16);
    const d = crypto.createDecipheriv("aes-128-ecb", key, null);
    d.setAutoPadding(false);
    const head = d.update(media.subarray(0, 16));
    if (head.subarray(0, 4).equals(Buffer.from([0, 0, 0, 1])) || head.subarray(0, 3).equals(Buffer.from([0, 0, 1]))) return code;
  }
  return null;
}


// ---- ECC-GCM media (Video Doorbell E340 / T8214 and other ECDH devices) ----
// Ported from eufy-mega-security (MIT): src/crypto/media-key.ts and the
// PpcsVideoFrameDecoder in src/stream/first-party-ppcs.ts.

/** Unwrap the 32-byte media key from a keyframe's 129-byte ECIES envelope (HMAC-checked). */
function unwrapMediaKey(envelope, eccPrivateKey) {
  if (envelope.length !== 129) return null;
  try {
    const ecdh = crypto.createECDH("prime256v1");
    ecdh.setPrivateKey(eccPrivateKey);
    const shared = ecdh.computeSecret(envelope.subarray(0, 33));
    const label = Buffer.from("ECIES", "utf8");
    const hmac = (k, v) => crypto.createHmac("sha256", k).update(v).digest();
    let prev = label;
    let derived = Buffer.alloc(0);
    while (derived.length < 48) {
      prev = hmac(shared, prev);
      derived = Buffer.concat([derived, hmac(shared, Buffer.concat([prev, label]))]);
    }
    const tag = hmac(derived.subarray(16, 48), envelope.subarray(33, 97));
    if (!crypto.timingSafeEqual(tag, envelope.subarray(97, 129))) return null;
    const d = crypto.createDecipheriv("aes-128-cbc", derived.subarray(0, 16), envelope.subarray(33, 49));
    const plain = Buffer.concat([d.update(envelope.subarray(49, 97)), d.final()]);
    return plain.length === 32 ? plain : null;
  } catch {
    return null;
  }
}

const GCM_AAD = Buffer.from("eufy security", "utf8");
function gcmOpen(key, nonce, tag, data) {
  const d = crypto.createDecipheriv("aes-256-gcm", key, nonce);
  d.setAAD(GCM_AAD);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(data), d.final()]);
}

/** Which ECC private key (hex) opens this clip's first keyframe envelope, or null. */
function pickEccKey(items, eccKeys) {
  const kf = items.find((it) => it.kind === "v" && it.sign > 0 && (it.data[4] & 1) === 1 && it.data.length >= 179);
  if (!kf) return null;
  for (const hex of eccKeys) {
    if (unwrapMediaKey(kf.data.subarray(22, 151), Buffer.from(hex, "hex"))) return hex;
  }
  return null;
}

/** Ordered video+audio items -> { video: Annex-B, audio: ADTS } for ECC-GCM clips. */
function decodeEccClip(items, eccKeyHex) {
  const priv = Buffer.from(eccKeyHex, "hex");
  let mediaKey = null;
  const video = [];
  const audio = [];
  let badVideo = 0;
  for (const it of items) {
    const f = it.data;
    if (it.kind === "a") {
      if (it.sign > 0 && mediaKey && f.length >= 44 && f.readUInt32LE(0) === f.length - 44) {
        try { audio.push(gcmOpen(mediaKey, f.subarray(32, 44), f.subarray(16, 32), f.subarray(44))); } catch { /* drop */ }
      } else if (it.sign <= 0) {
        audio.push(f.subarray(16));
      }
      continue;
    }
    const len = f.readUInt32LE(0);
    if (it.sign <= 0 || f.length < 179) { video.push(f.subarray(22, 22 + len)); continue; }
    const keyframe = (f[4] & 1) === 1;
    const candidate = keyframe ? unwrapMediaKey(f.subarray(22, 151), priv) : mediaKey;
    if (!candidate) { badVideo++; continue; }
    try {
      video.push(gcmOpen(candidate, f.subarray(167, 179), f.subarray(151, 167), f.subarray(179)));
      if (keyframe) mediaKey = candidate;
    } catch {
      badVideo++;
    }
  }
  if (!video.length) throw new Error("no video frame authenticated with the ECC key");
  if (badVideo > Math.max(2, items.length * 0.02)) throw new Error(`${badVideo} video frames failed GCM authentication`);
  return { video: Buffer.concat(video), audio: Buffer.concat(audio), badVideo };
}

/** All ECC private keys in the account's cloud ciphers (fetched once per process). */
let eccKeysPromise = null;
function loadEccKeys(eufy, station) {
  if (!eccKeysPromise) {
    eccKeysPromise = (async () => {
      const userId = station.rawStation.member.admin_user_id;
      const keys = [];
      for (let startId = 0; startId < 1000; startId += 100) {
        const ids = Array.from({ length: 100 }, (_, i) => startId + i);
        let res = {};
        try { res = (await eufy.getApi().getCiphers(ids, userId)) || {}; } catch { /* skip block */ }
        for (const c of Object.values(res)) if (c && c.ecc_private_key) keys.push(c.ecc_private_key);
        await new Promise((r) => setTimeout(r, 1200));
      }
      return [...new Set(keys)];
    })();
  }
  return eccKeysPromise;
}

function waitForEvent(eufy, name, stationSn, ms) {
  return new Promise((resolve) => {
    const t = setTimeout(() => { eufy.removeListener(name, h); resolve({ timedOut: true }); }, ms);
    const h = (st, code, data) => {
      if (st && st.getSerial && st.getSerial() !== stationSn) return;
      clearTimeout(t); eufy.removeListener(name, h); resolve({ timedOut: false, code, data });
    };
    eufy.on(name, h);
  });
}

/**
 * List one calendar day's local events for a standalone camera.
 * Returns [{ device_sn, start (Date), end (Date), storage_path, record_id, time_zone }].
 * Resolves null on timeout (camera asleep) so the caller can reconnect + retry.
 */
async function queryDay(eufy, station, deviceSn, day, timeoutMs = 30000) {
  const sn = station.getSerial();
  const p = waitForEvent(eufy, "station database query local", sn, timeoutMs);
  station.p2pSession.sendCommandWithStringPayload({
    commandType: CMD_SET_PAYLOAD,
    value: JSON.stringify({
      account_id: station.rawStation.member.admin_user_id,
      cmd: CMD_DATABASE,
      mChannel: 0,
      mValue3: 0,
      payload: {
        cmd: CMD_DATABASE_QUERY_LOCAL,
        table: "history_record_info",
        transaction: `${Date.now()}`,
        payload: {
          count: 100, detection_type: 0, device_info: [{ device_sn: deviceSn }],
          start_date: ymd(day), end_date: ymd(day), start_time: "0", event_type: 0, flag: 0,
          res_unzip: 1, storage_cloud: -1, ai_type: 0,
        },
      },
    }),
    channel: 0,
  }, { command: { name: "stationDatabaseQueryLocal" } });
  const r = await p;
  if (r.timedOut) return null;
  if (r.code !== 0) throw new Error(`local query failed (code ${r.code})`);
  return (r.data || [])
    .filter((rec) => rec.history && rec.history.storage_path)
    .map((rec) => ({
      device_sn: rec.device_sn || deviceSn,
      record_id: rec.record_id,
      start: rec.history.start_time,
      end: rec.history.end_time,
      storage_path: rec.history.storage_path,
      time_zone: rec.history.time_zone,
    }));
}

/**
 * Download one stored clip. Resolves { ok, video (Annex-B H.264), audio (ADTS AAC), reason }.
 * Hooks the station's P2P session only while the download runs.
 */
function downloadStored(eufy, station, deviceSn, storagePath, timeoutMs = 120000) {
  const sess = station.p2pSession;
  const serial = station.getSerial();
  const did = station.rawStation.p2p_did;
  return new Promise((resolve) => {
    const frames = [];
    const audio = [];
    const items = []; // video + audio in arrival order (the ECC path needs the order)
    const codesThisDownload = [];
    let done = false;
    const origBV = sess.handleDataBinaryAndVideo;
    const origEnd = sess.endStream;
    const restore = () => {
      sess.handleDataBinaryAndVideo = origBV;
      sess.__solocamOnReply = null;
      sess.endStream = origEnd;
    };
    const finish = (r) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      restore();
      resolve(r);
    };
    const complete = async () => {
      if (done) return;
      if (!frames.length) return finish({ ok: false, reason: "no video frames received" });
      // Some cameras (e.g. the E340 doorbell) send stored clips unencrypted: no
      // signed frames and no key code in the reply. Nothing to decrypt.
      if (!items.some((it) => it.sign > 0)) {
        try {
          const video = decodeStoredVideo(frames, serial, did, "0000000000");
          return finish({ ok: true, video, audio: Buffer.concat(audio), frames: frames.length, scheme: "clear" });
        } catch (e) {
          return finish({ ok: false, reason: e.message, rawFrames: frames });
        }
      }
      let code = null;
      let candidates = [];
      const eccStyle = items.some((it) => it.kind === "v" && it.sign > 0 && (it.data[4] & 1) === 1 && it.data.length >= 179 &&
        [2, 3].includes(it.data[22])); // compressed P-256 point starts the ECIES envelope
      // The reply carrying this clip's code can arrive late — wait up to ~6s for it.
      for (let wait = 0; wait <= 12 && !code && !done; wait++) {
        if (wait) await new Promise((r) => setTimeout(r, 500));
        candidates = [...codesThisDownload.slice().reverse(), ...recentCodes.slice().reverse().filter((c) => !codesThisDownload.includes(c))];
        code = pickCode(frames, serial, did, candidates);
        if (!code && eccStyle && codesThisDownload.length === 0 && wait >= 2) break; // ECC clip: no code coming
      }
      if (done) return;
      if (code) {
        try {
          const video = decodeStoredVideo(frames, serial, did, code);
          return finish({ ok: true, video, audio: Buffer.concat(audio), frames: frames.length, code, scheme: "code" });
        } catch (e) {
          if (!eccStyle) return finish({ ok: false, reason: e.message, rawFrames: frames, code });
        }
      }
      if (!eccStyle) return finish({ ok: false, reason: `no key code decrypts this clip (tried ${candidates.length})`, rawFrames: frames });
      try {
        const keys = await loadEccKeys(eufy, station);
        const eccKey = pickEccKey(items, keys);
        if (!eccKey) return finish({ ok: false, reason: `no account ECC key opens this clip (tried ${keys.length})`, rawFrames: frames });
        const r = decodeEccClip(items, eccKey);
        return finish({ ok: true, video: r.video, audio: r.audio, frames: frames.length, scheme: "ecc", badVideo: r.badVideo });
      } catch (e) {
        return finish({ ok: false, reason: e.message, rawFrames: frames });
      }
    };
    const timer = setTimeout(() => {
      eufy.cancelStationDownload(deviceSn).catch(() => {});
      finish({ ok: false, reason: `timeout (${frames.length} frames so far)` });
    }, timeoutMs);

    ensureCodeTap(sess);
    sess.__solocamOnReply = (rc, s) => {
      if (done) return;
      if (rc !== 0) setImmediate(() => finish({ ok: false, reason: `camera refused download (code ${rc}${rc === -111 ? ", file not found" : ""})` }));
      else if (/^\d{10}$/.test(s)) codesThisDownload.push(s);
    };
    sess.handleDataBinaryAndVideo = function (message) {
      if (!done && message.dataType === DT_BINARY) {
        if (message.commandId === CMD_VIDEO_FRAME) {
          const buf = Buffer.from(message.data);
          frames.push({ data: buf, sign: message.signCode });
          items.push({ kind: "v", data: buf, sign: message.signCode });
          this.waitForStreamData(DT_BINARY, true); // keep the library's idle timer alive
          return;
        }
        if (message.commandId === CMD_AUDIO_FRAME) {
          audio.push(Buffer.from(message.data.subarray(16)));
          items.push({ kind: "a", data: Buffer.from(message.data), sign: message.signCode });
          this.waitForStreamData(DT_BINARY, true);
          return;
        }
      }
      return origBV.call(this, message);
    };
    sess.endStream = function (datatype, ...rest) {
      const r = origEnd.call(this, datatype, ...rest);
      if (!done && datatype === DT_BINARY) setTimeout(() => { complete().catch((e) => finish({ ok: false, reason: String(e) })); }, 300);
      return r;
    };

    eufy.startStationDownload(deviceSn, storagePath, undefined).catch((e) => finish({ ok: false, reason: String(e.message || e) }));
  });
}

/**
 * "hevc" or "h264": scan the first NAL units for a parameter set. (A clip can
 * start with an SEI rather than VPS/SPS, so the first NAL alone isn't enough.)
 */
function detectCodec(annexB) {
  const end = Math.min(annexB.length - 2, 256 * 1024);
  let h264Votes = 0;
  for (let i = 0; i < end; i++) {
    if (annexB[i] !== 0 || annexB[i + 1] !== 0 || annexB[i + 2] !== 1) continue;
    const b0 = annexB[i + 3], b1 = annexB[i + 4];
    const hevcType = (b0 >> 1) & 0x3f;
    if ((b0 & 0x81) === 0 && b1 === 0x01 && hevcType >= 32 && hevcType <= 34) return "hevc"; // VPS/SPS/PPS
    if ((b0 & 0x80) === 0 && (b0 & 0x1f) === 7) h264Votes++; // H.264 SPS
    if (h264Votes >= 1 && (b0 & 0x1f) === 8) return "h264"; // SPS then PPS
    i += 3;
  }
  return h264Votes ? "h264" : "hevc";
}

/** Clip path from a latest-info snapshot path (fallback when the day query fails). */
function clipPathFromSnapshot(cropPath) {
  return cropPath && /_snapshot\.jpg$/.test(cropPath) ? cropPath.replace(/_snapshot\.jpg$/, ".zxvideo") : null;
}

// ---------------------------------------------------------------------------
// HomeBase 3 (T8030): a camera attached to a HomeBase keeps its clips on the HomeBase's own
// storage, /zx/emmcdata/CameraNN/<yyyyMM>/<stamp>/<stamp>.zxvideo. Verified 9 Dec 2026 on a
// T8030 (firmware 3.8.8.0) with a SoloCam S340 (T8170) over the library's normal P2P session:
//   list     = CMD_DATABASE 10011 on history_record_info, channel 255 (the clip query used for
//              standalone cameras, 10017, is refused by the HomeBase with ERROR_NO_SUPPORT)
//   download = command 1024 with a FRESH P-256 recipient public key per clip; the frames are
//              ECC-GCM and open with decodeEccClip() using that recipient's private key
// The library cannot do either (its HB3 download is marked as not working), so this is done here.
// The route is taken from eufy-mega-security (MIT), src/stream/homebase-recordings.ts.
// ---------------------------------------------------------------------------
const HB_PATH_RE = /^\/[A-Za-z0-9_-]{1,32}\/[A-Za-z0-9_-]{1,32}\/Camera\d{2}\/(\d{6})\/(\d{14})\/\2\.zxvideo$/;
const hbListeners = new Set();

/**
 * Pass this as the library logger's debug(): the HomeBase's 10011 reply is not parsed by the
 * library, and its text only reaches us through the P2P debug log. It does nothing unless a
 * HomeBase query is waiting, and the P2P logger only runs at Debug during that query.
 */
function libraryDebug(msg, ...rest) {
  if (!hbListeners.size || !/CMD_DATABASE\s*:/.test(String(msg))) return;
  const o = rest.find((x) => x && typeof x === "object" && "payload" in x);
  if (!o) return;
  let json = null;
  try { json = JSON.parse(String(o.payload)); } catch { /* not a JSON reply */ }
  if (json) for (const fn of [...hbListeners]) fn(json);
}

function hbTime(str, tz) {
  const m = /^([+-])(\d{2}):?(\d{2})$/.exec(String(tz || "+0000")) || ["", "+", "00", "00"];
  return new Date(`${String(str).replace(" ", "T")}${m[1]}${m[2]}:${m[3]}`);
}

/**
 * List one calendar day of a camera's clips from its HomeBase.
 * Returns { records: [{ device_sn, record_id, start (Date), end (Date), storage_path }],
 *           rowCount, ids, pages, incomplete }
 * or null if the HomeBase did not answer the first page (so the caller can reconnect and retry).
 *
 * The HomeBase lists the day's events for ALL its cameras together, newest first, and returns at
 * most `count` per query. It pages with a cursor (found 9 Dec 2026): send start_id = the last
 * record_id received and the next page begins AT that row (so it overlaps by one; rows are
 * de-duplicated by record_id). Paging ends only when a page adds nothing new. A short page does NOT
 * end it: the HomeBase may return fewer rows than asked for, and stopping there would silently drop
 * clips. The cost is one extra, tiny request per day (the overlap row).
 * `incomplete` is true if a later page timed out or the safety limit was hit: the rows returned
 * are real, but the day may be missing older clips, so the caller must not treat the day as done.
 * Throws if the HomeBase refuses the query.
 */
async function queryDayHomeBase(eufy, station, deviceSn, day, timeoutMs = 20000, opts = {}) {
  const { LogLevel } = require("eufy-security-client");
  const pageSize = Math.max(2, opts.pageSize || 100); // 1 could never advance past the overlap row
  const maxPages = opts.maxPages || 50;

  // One page: send the query and wait for the reply carrying this transaction. null = no answer.
  const requestPage = async (startId) => {
    const transaction = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
    let timer = null;
    let handler = null;
    const reply = new Promise((resolve) => {
      timer = setTimeout(() => resolve(null), timeoutMs);
      handler = (json) => {
        if (json.cmd !== 10011 || String(json.transaction) !== transaction) return;
        resolve(json);
      };
      hbListeners.add(handler);
    });
    try {
      station.p2pSession.sendCommandWithStringPayload({
        commandType: CMD_SET_PAYLOAD,
        value: JSON.stringify({
          account_id: station.rawStation.member.admin_user_id, cmd: CMD_DATABASE, mChannel: 255, mValue3: 0,
          payload: {
            cmd: 10011, table: "history_record_info", transaction,
            payload: { count: pageSize, start_date: ymd(day), end_date: ymd(day), start_id: startId, end_id: 1, flag: 0, need_ai: 1, res_unzip: 1, update_time: "0", start_time: "0", alarm_id: "" },
          },
        }),
        channel: 255,
      }, { command: { name: "stationDatabaseQueryLocal" } });
      return await reply;
    } finally {
      clearTimeout(timer);
      if (handler) hbListeners.delete(handler);
    }
  };

  eufy.setLoggingLevel("p2p", LogLevel.Debug);
  try {
    const rowsById = new Map(); // record_id -> row, for the whole station
    let startId = 0;
    let pages = 0;
    let incomplete = false;
    let exhausted = false;
    while (pages < maxPages) {
      const json = await requestPage(startId);
      if (json === null) {
        if (pages === 0) return null; // the first page never came: no answer at all
        incomplete = true;
        break;
      }
      if (json.mIntRet !== 0) throw new Error(`HomeBase history refused (${json.msg || json.mIntRet})`);
      pages++;
      const table = Array.isArray(json.data) ? json.data.find((t) => t && t.table_name === "history_record_info") : null;
      const rows = table && Array.isArray(table.payload) ? table.payload : [];
      let added = 0;
      let lastId = null;
      for (const r of rows) {
        if (!r || r.record_id === undefined || r.record_id === null) continue;
        lastId = r.record_id;
        if (!rowsById.has(r.record_id)) { rowsById.set(r.record_id, r); added++; }
      }
      if (added === 0 || lastId === null) { exhausted = true; break; }
      startId = lastId; // the next page starts at this row
    }
    if (!exhausted && !incomplete) incomplete = true; // hit maxPages
    const records = [];
    for (const r of rowsById.values()) {
      if (r.device_sn !== deviceSn) continue; // the station list includes its other cameras
      if (r.write_status !== 1 || r.storage_cloud !== 0) continue; // still recording, or cloud-only
      if (typeof r.storage_path !== "string" || !HB_PATH_RE.test(r.storage_path)) continue;
      const start = hbTime(r.start_time, r.time_zone);
      const end = hbTime(r.end_time, r.time_zone);
      if (Number.isNaN(start.getTime())) continue;
      records.push({ device_sn: r.device_sn, record_id: r.record_id, start, end: Number.isNaN(end.getTime()) ? start : end, storage_path: r.storage_path });
    }
    return { records, rowCount: rowsById.size, ids: [...rowsById.keys()], pages, incomplete };
  } finally {
    eufy.setLoggingLevel("p2p", LogLevel.Info);
  }
}

/**
 * Download one clip from a HomeBase. Same result shape as downloadStored():
 * { ok, video (Annex-B), audio (ADTS AAC), frames, reason }. A fresh recipient key per clip.
 */
function downloadHomeBase(eufy, station, deviceSn, channel, storagePath, timeoutMs = 120000, opts = {}) {
  if (!HB_PATH_RE.test(storagePath)) return Promise.resolve({ ok: false, reason: "unexpected HomeBase clip path" });
  const sess = station.p2pSession;
  const stationSn = station.getSerial();
  const ecdh = crypto.createECDH("prime256v1");
  const publicKey = ecdh.generateKeys().subarray(1).toString("hex");
  const privateKey = ecdh.getPrivateKey().toString("hex").padStart(64, "0");
  return new Promise((resolve) => {
    const items = []; // video + audio frames in arrival order
    let done = false;
    const origBV = sess.handleDataBinaryAndVideo;
    const origEnd = sess.endStream;
    const onResult = (st, res) => {
      if (done || !res || res.command_type !== 1024 || res.return_code === 0) return;
      if (st && st.getSerial && st.getSerial() !== stationSn) return;
      const rc = res.return_code;
      setImmediate(() => finish({ ok: false, reason: `camera refused download (code ${rc}${rc === -111 ? ", file not found" : ""})` }));
    };
    const finish = (r) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      sess.handleDataBinaryAndVideo = origBV;
      sess.endStream = origEnd;
      eufy.removeListener("station command result", onResult);
      resolve(r);
    };
    const complete = () => {
      if (done) return;
      const nv = items.filter((it) => it.kind === "v").length;
      if (!nv) return finish({ ok: false, reason: "no video frames received" });
      try {
        const r = decodeEccClip(items, privateKey);
        finish({ ok: true, video: r.video, audio: r.audio, frames: nv, scheme: "homebase-ecc", badVideo: r.badVideo, items: opts.keepItems ? items : undefined });
      } catch (e) {
        finish({ ok: false, reason: e.message, items: opts.keepItems ? items : undefined });
      }
    };
    const timer = setTimeout(() => {
      eufy.cancelStationDownload(deviceSn).catch(() => {});
      finish({ ok: false, reason: `timeout (${items.filter((it) => it.kind === "v").length} frames so far)` });
    }, timeoutMs);
    eufy.on("station command result", onResult);
    sess.handleDataBinaryAndVideo = function (message) {
      if (!done && message.dataType === DT_BINARY) {
        if (message.commandId === CMD_VIDEO_FRAME) {
          items.push({ kind: "v", data: Buffer.from(message.data), sign: message.signCode });
          this.waitForStreamData(DT_BINARY, true); // keep the library's idle timer alive
          return;
        }
        if (message.commandId === CMD_AUDIO_FRAME) {
          items.push({ kind: "a", data: Buffer.from(message.data), sign: message.signCode });
          this.waitForStreamData(DT_BINARY, true);
          return;
        }
      }
      return origBV.call(this, message);
    };
    sess.endStream = function (datatype, ...rest) {
      const r = origEnd.call(this, datatype, ...rest);
      if (!done && datatype === DT_BINARY) setTimeout(complete, 300);
      return r;
    };
    try {
      sess.sendCommandWithStringPayload({
        commandType: CMD_SET_PAYLOAD,
        value: JSON.stringify({
          account_id: station.rawStation.member.admin_user_id, cmd: CMD_DOWNLOAD_VIDEO, mChannel: channel, mValue3: CMD_DOWNLOAD_VIDEO,
          payload: { key: publicKey, filepath: storagePath },
        }),
        channel,
      }, { command: { name: "deviceStartDownload" } });
    } catch (e) {
      finish({ ok: false, reason: `could not send the download request: ${String((e && e.message) || e)}` });
    }
  });
}

module.exports = { decodeEccClip, pickEccKey, unwrapMediaKey, loadEccKeys, detectCodec, imageKey, decodeStoredVideo, queryDay, downloadStored, clipPathFromSnapshot, ymd, libraryDebug, queryDayHomeBase, downloadHomeBase, _hbListeners: hbListeners };
