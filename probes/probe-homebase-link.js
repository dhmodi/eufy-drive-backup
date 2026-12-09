"use strict";
/**
 * probe-homebase-link.js — READ-ONLY. Separates "the HomeBase link is unhealthy" from
 * "the HomeBase doesn't support the clip query".
 *   1. Sends the HomeBase-3 storage-info request (same CMD_SET_PAYLOAD channel as the
 *      clip query) three times, 30 s apart, and reports whether ANY reply arrives
 *      (a storage property change or a command result).
 *   2. For 3 minutes, prints the library's own P2P connect / disconnect / heartbeat lines
 *      for the HomeBase, including the host (LAN 192.168.x.x vs an external relay).
 * Sends no downloads and no clip queries. Writes only probe-homebase-link.log.
 * Never prints the config or any credential.
 *
 * Usage (normal Terminal, not Claude Code's sandbox):  node probe-homebase-link.js
 */
const fs = require("fs");
const path = require("path");
const readline = require("readline");

const cfg = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "config.json"), "utf8"));
const out = fs.createWriteStream(path.join(__dirname, "probe-homebase-link.log"), { flags: "w" });
const say = (m) => { const l = `[${new Date().toISOString()}] ${m}`; console.log(l); out.write(l + "\n"); };
const ask = (q) => new Promise((r) => { const rl = readline.createInterface({ input: process.stdin, output: process.stdout }); rl.question(q, (a) => { rl.close(); r(a.trim()); }); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const { EufySecurity, Station } = require("eufy-security-client");
  // Show only the library's connection-level lines (no tokens, no payloads).
  const keep = /Station\.onConnect|Station\.onDisconnect|sendPing|Heartbeat|Station\.close|lost|reconnect/i;
  const lib = (lvl) => (msg) => { if (keep.test(String(msg))) say(`  lib ${lvl}: ${String(msg).slice(0, 200)}`); };
  const quiet = { trace() {}, debug() {}, info: lib("INFO"), warn: lib("WARN"), error: lib("ERROR"), fatal: lib("FATAL") };
  const eufy = await EufySecurity.initialize({
    username: cfg.eufy.username, password: cfg.eufy.password, country: cfg.eufy.country || "GB",
    persistentDir: cfg.persistentDir, p2pConnectionSetup: 2, pollingIntervalMinutes: 60, eventDurationSeconds: 30,
  }, quiet);
  let needCode = false;
  eufy.on("tfa request", () => { needCode = true; });

  let replies = 0;
  eufy.on("station property changed", (st, name) => { if (/storageInfo/i.test(String(name))) { replies++; say(`  reply: property ${name} changed on ${st.getSerial()}`); } });
  eufy.on("station command result", (st, res) => { replies++; say(`  reply: command result on ${st.getSerial()} (type ${res && res.command_type}, code ${res && res.return_code})`); });

  await eufy.connect({ force: false });
  if (needCode) { const code = await ask("eufy verification code: "); await eufy.connect({ verifyCode: code, force: false }); }
  await sleep(3000);

  const hb = (await eufy.getStations()).find((s) => { try { return Station.isStation(s.getDeviceType()); } catch { return false; } });
  if (!hb) { say("no HomeBase found on the account"); process.exit(1); }
  const station = await eufy.getStation(hb.getSerial());
  say(`HomeBase ${hb.getSerial()} firmware=${station.getSoftwareVersion()} — watching for 3 minutes`);

  for (let i = 1; i <= 3; i++) {
    const before = replies;
    say(`storage-info request ${i}/3`);
    try { station.getStorageInfoEx(); } catch (e) { say(`  request threw: ${String((e && e.message) || e)}`); }
    await sleep(30000);
    say(`  ${replies > before ? "ANSWERED" : "NO ANSWER"} (${replies - before} reply event(s) in 30 s)`);
  }
  await sleep(90000);
  say(`total reply events: ${replies}`);
  say("done — see probe-homebase-link.log");
  try { eufy.close(); } catch { /* ignore */ }
  out.end();
  setTimeout(() => process.exit(0), 1000);
})().catch((e) => { say(`probe failed: ${String((e && e.message) || e)}`); process.exit(1); });
