"use strict";
/**
 * probe-homebase-raw.js — READ-ONLY. Shows the RAW database replies a HomeBase 3 sends,
 * so we can tell "no reply" from "reply the library can't parse".
 *   - turns the library's P2P debug logging on, but keeps ONLY the lines that carry a
 *     CMD_DATABASE reply payload (truncated to 700 chars; account ids masked)
 *   - sends the library's own database queries to the HomeBase:
 *       latest-info, count-by-date (2 days), and local clip query for each camera (today)
 * No downloads, no writes except probe-homebase-raw.log. Never prints the config.
 *
 * Usage (normal Terminal, not Claude Code's sandbox):  node probe-homebase-raw.js
 */
const fs = require("fs");
const path = require("path");
const readline = require("readline");

const cfg = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "config.json"), "utf8"));
const out = fs.createWriteStream(path.join(__dirname, "probe-homebase-raw.log"), { flags: "w" });
const say = (m) => { const l = `[${new Date().toISOString()}] ${m}`; console.log(l); out.write(l + "\n"); };
const ask = (q) => new Promise((r) => { const rl = readline.createInterface({ input: process.stdin, output: process.stdout }); rl.question(q, (a) => { rl.close(); r(a.trim()); }); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const mask = (s) => String(s).replace(/("account_id"\s*:\s*")[^"]*/g, "$1<masked>").replace(/("(?:user_id|admin_user_id|account)"\s*:\s*")[^"]*/g, "$1<masked>");

(async () => {
  const { EufySecurity, Device, Station, LogLevel } = require("eufy-security-client");
  let raw = 0;
  const dbg = (msg, ...rest) => {
    const m = String(msg);
    if (!/CMD_DATABASE\s*:/.test(m)) return;
    raw++;
    let payload = "";
    try { const o = rest.find((x) => x && typeof x === "object" && "payload" in x); payload = o ? String(o.payload) : JSON.stringify(rest); } catch { /* ignore */ }
    say(`  RAW reply #${raw} (${payload.length} chars): ${mask(payload).slice(0, 700)}`);
  };
  const quiet = { trace() {}, debug: dbg, info() {}, warn() {}, error() {}, fatal() {} };
  const eufy = await EufySecurity.initialize({
    username: cfg.eufy.username, password: cfg.eufy.password, country: cfg.eufy.country || "GB",
    persistentDir: cfg.persistentDir, p2pConnectionSetup: 2, pollingIntervalMinutes: 60, eventDurationSeconds: 30,
    logging: { level: LogLevel.Debug },
  }, quiet);
  let needCode = false;
  eufy.on("tfa request", () => { needCode = true; });
  eufy.on("station database query latest", (st, code, data) => say(`  event: query-latest code=${code} records=${(data || []).length}`));
  eufy.on("station database count by date", (st, code, data) => say(`  event: count-by-date code=${code} days=${(data || []).length} ${JSON.stringify((data || []).slice(0, 4))}`));
  eufy.on("station database query local", (st, code, data) => say(`  event: query-local code=${code} records=${(data || []).length}`));
  eufy.on("station command result", (st, res) => { if (res && [1306, 10017].includes(res.command_type)) say(`  event: command result type=${res.command_type} code=${res.return_code}`); });

  await eufy.connect({ force: false });
  if (needCode) { const code = await ask("eufy verification code: "); await eufy.connect({ verifyCode: code, force: false }); }
  await sleep(5000);

  const hb = (await eufy.getStations()).find((s) => { try { return Station.isStation(s.getDeviceType()); } catch { return false; } });
  if (!hb) { say("no HomeBase found on the account"); process.exit(1); }
  const station = await eufy.getStation(hb.getSerial());
  const cams = (await eufy.getDevicesFromStation(hb.getSerial())).filter((d) => { try { return Device.isCamera(d.getDeviceType()) || Device.isDoorbell(d.getDeviceType()); } catch { return false; } });
  say(`HomeBase ${hb.getSerial()} (${cams.length} camera(s)) — raw replies appear as "RAW reply" lines`);

  const step = async (label, fn, waitMs) => {
    say(`> ${label}`);
    const before = raw;
    try { fn(); } catch (e) { say(`  threw: ${String((e && e.message) || e)}`); }
    await sleep(waitMs);
    say(`  ${raw > before ? `${raw - before} raw reply(ies)` : "no raw database reply in " + waitMs / 1000 + " s"}`);
  };

  const now = new Date();
  const twoDaysAgo = new Date(now.getTime() - 2 * 24 * 3600 * 1000);
  await step("query-latest-info", () => station.databaseQueryLatestInfo(() => say("  failure callback fired")), 15000);
  await step("count-by-date (last 2 days)", () => station.databaseCountByDate(twoDaysAgo, now), 15000);
  for (const d of cams) {
    await step(`query-local "${d.getName()}" ${d.getSerial()} (today, library format)`, () => station.databaseQueryLocal([d.getSerial()], now, now), 20000);
  }
  say(`done — ${raw} raw database reply(ies) in total; see probe-homebase-raw.log`);
  try { eufy.close(); } catch { /* ignore */ }
  out.end();
  setTimeout(() => process.exit(0), 1000);
})().catch((e) => { say(`probe failed: ${String((e && e.message) || e)}`); process.exit(1); });
