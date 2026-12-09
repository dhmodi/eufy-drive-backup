# eufy → Google Drive daily backup — context / handoff

Last updated: **9 Dec 2026** (v1.3.0: HomeBase 3 support added, see the HomeBase section below; the rest of this file describes the standalone-camera SD-card path, which is unchanged).

## Status: working (2 of 3 cameras verified)

On 2 Dec 2026 a normal run (22:34–22:53, home Wi-Fi) did this:

```
Listed 86 event(s) across cameras.
Upload done.
Summary: 47 clip(s) downloaded, 0 failed, 39 already had, 1 camera(s) unreachable (Front Door).
exit=0
```

| Camera | Serial | Model | In Drive | Format | Status |
|---|---|---|---|---|---|
| Back Yard | T817052026202E22 | SoloCam S340 (T8170, type 48) | 64 clips | H.265 2880×1616 + AAC | ✅ verified |
| Doorbell | T821451026020FC9 | Video Doorbell E340 (T8214, type 94) | 22 clips | H.264 1600×2200 + AAC | ✅ verified |
| Front Door | T8170520262030C7 | SoloCam S340 (T8170) | 0 | (same as Back Yard) | ⚠️ didn't answer P2P that night, so still unverified |

- **Drive:** `Personal_Gdrive:Eufy Backup` held 86 clips (491 MB), identical to the local `clips/` folder.
- **Spot checks:** clips decode with 0 ffmpeg errors. Stills show real footage, and the camera's on-screen time matches the event time.

Not cameras, so skipped automatically:
- Tracker01 `T87B1510245025F3` (SmartTrack)
- HomeBase `T8030T26260412F3` (0 devices; the faulty unit was returned under RMA 39327924)

## HomeBase 3 (v1.3.0, added 9 Dec 2026)

On 9 Dec the cameras were moved behind HomeBase `T8030T2626020706` (HB3, firmware 3.8.8.0, wired). Back Yard (Camera00) and Doorbell (Camera01) are under it. Front Door is no longer on the account and must be re-added in the eufy app. Clips now live on the HomeBase (`/zx/emmcdata/CameraNN/<yyyyMM>/<stamp>/<stamp>.zxvideo`), not on a camera SD card.

**Routing:** a camera whose serial differs from its station's serial is attached to a HomeBase. It is checked on the HomeBase first (`listHomeBaseEvents` → `solocam.queryDayHomeBase` / `downloadHomeBase`). If the HomeBase gives no usable answer, the old SD-card path runs. Standalone cameras use the SD-card path only. The v1.2.0 files are kept as `*.v1.2.0.bak`.

**Protocol (verified on this HomeBase):**
- **List:** `CMD_DATABASE` 10011 on `history_record_info`, `mChannel` and channel 255, over the library's normal P2P session. It lists a day's events for all cameras together, newest first, `count` per page, and pages with a cursor: `start_id` = the last `record_id` received returns the next page, which starts AT that row (one-row overlap; rows are de-duplicated by `record_id`). Verified 9 Dec on the real HomeBase with page sizes 2 to 100, every one identical to a one-shot list (31 events that day). Default page size is 100. The reply is not parsed by the library; `solocam.libraryDebug` taps it from the P2P debug log, and the P2P logger is raised to Debug only during the query.
- **Not usable:** 10017 returns `ERROR_NO_SUPPORT`, 10006 returns 0 records, the cloud event list is empty, and the library's own HB3 download is marked as not working (-104).
- **Rows:** keep `write_status` 1 and `storage_cloud` 0 and a valid `.zxvideo` path. The S340 reports `storage_type` 1 (the gateway expects 2 for other models).
- **Download:** command 1024 with `{key: fresh P-256 public point (hex), filepath}`, `mChannel` = the camera's channel. Frames are ECC-GCM; `decodeEccClip` opens them with that ephemeral private key.
- Route taken from eufy-mega-security `src/stream/homebase-recordings.ts`.

**Verified 9 Dec:** 26 clips (Back Yard 20, Doorbell 6) listed, downloaded, muxed and uploaded; local and Drive sizes match; a still shows real footage with the right on-screen time.

**Mux bug found and fixed:** one clip's video carries two different SPS/VPS sets. Under an `hvc1` mp4 tag it decoded with hundreds of errors; under `hev1` it decodes cleanly. `muxClip` now uses `hev1` only when the parameter sets change, and `hvc1` otherwise. Re-tagging an already-saved `hvc1` file does not repair it; the original stream is needed. The one affected clip was rebuilt and replaced in Drive. A decode scan of the other clips in `clips/` found no more (278 of 340 scanned when this was written).

**Open:**
- Paging past 100 events a day is implemented (`queryDayHomeBase`) and verified on a 31-event day only. Not yet seen on a busy day: check the first busy day's output for "listed this day in N pages". If a later page never arrives the day is flagged incomplete, which holds the resume point back so the next run looks at it again.
- Front Door is not on the account.
- The scripts in `probes/` show how this was found; they are read-only apart from one clip download. Run them from the project folder, e.g. `node probes/probe-homebase-pagecheck.js` (their large test media files were deleted).

## Ad hoc runs (v1.4.0, 9 Dec 2026)

The 03:00 schedule is retired; the backup is run by hand: `node eufy-drive-backup.js` in a normal Terminal window (not through Claude Code's sandbox, see the notes below).

- **Where a run starts:** each camera resumes from where its last COMPLETED run stopped. The resume point is stored per camera in `state.json` under `cameras`. It is the earliest clip that failed or was left undone, or, if everything finished, the run start minus 10 minutes. A camera that was unreachable, or a day that was not fully listed, does not move it, so nothing between runs is skipped.
- **First run after this change:** a camera with no resume point starts from its last downloaded clip (`state.json` → `downloaded`). A camera with no history at all uses `lookbackDays` (2).
- **Cap:** a window never reaches back further than `maxResumeDays` (config, default 14). Anything older than that is not searched.
- **Fixed windows:** `--days N` or `--since 2026-12-08T21:00` force a window. A fixed window that does not reach back to the old resume point leaves the resume point alone.
- **One run at a time:** `.run.lock` holds the running process id; a second run refuses to start while the first is alive, and a lock left by a crashed run is ignored.
- **Logs:** run in a terminal, it appends to `backup.log` and `backup-error.log` as the job used to. In a non-terminal (a pipe, launchd) it only writes to stdout and stderr.
- **Run it often enough:** the HomeBase's storage is rolling, so old clips are overwritten. A camera's SD card too. Clips that have gone are not recoverable.
- The v1.3.0 script is kept as `eufy-drive-backup.js.v1.3.0.bak`.

## Environment

- **Mac:** Apple Silicon, Node v26.14.0, ffmpeg, rclone (Homebrew, `/opt/homebrew/bin`).
- **Working folder:** `~/Applications/eufy-drive-backup/eufy-daily-drive-backup/`. This is the nested copy; the outer folder holds a stale duplicate.
- **Files in the working folder:**
  - `config.json`: eufy login and rclone remote. Don't change it.
  - `.eufy-session/`: cached session.
  - `state.json`: dedup record.
  - `clips/`: downloaded clips.
- **Library:** `eufy-security-client` **4.2.0**. `package.json` says ^4.1.1, but 4.2.0 is what's installed and it's the newest published.
- **Launchd job:** `com.snehal.eufy-drive-backup`, daily at **03:00**.
  - Plist: `~/Library/LaunchAgents/com.snehal.eufy-drive-backup.plist`. To reinstall it, run `setup-mac.sh`, which fills in the template `com.snehal.eufy-drive-backup.plist`.
  - Logs: `backup.log` and `backup-error.log` in the working folder.
  - The plist now sets `PATH=/opt/homebrew/bin:…` and `WorkingDirectory`. launchd's default PATH has no Homebrew, so ffmpeg and rclone would never have been found at 03:00.
  - The job is loaded.
- **The Mac must be awake and on home Wi-Fi at 03:00.** Camera access is UDP P2P.

## How it works (v1.2.0)

`eufy-drive-backup.js` does the run, and `solocam.js` does the camera protocol work.

1. **Log in:** uses the cached session.
2. **One camera at a time:**
   - **Connect:** P2P, 3 attempts × 90 s. The connect itself wakes the camera.
   - **List:** each day in the lookback window (`lookbackDays` = 2), using `solocam.queryDay()`.
   - **Download** each new clip while the camera is awake (`solocam.downloadStored()`).
   - **Decrypt** if needed.
   - **Mux** to `.mp4` with ffmpeg.
3. **Upload:** `rclone copy clips → Personal_Gdrive:Eufy Backup`, only `*.mp4`, `*.h264`, `*.h265`. It's incremental.
4. **Record:** each saved clip goes into `state.json` (key `device_sn:start_time`). Entries are pruned after 30 days.

Robustness rules:
- **Unreachable camera:** if it doesn't answer, it's skipped. The next run's lookback window catches up, because clips stay on the SD card.
- **Empty listing:** a freshly woken camera can answer its first query with an empty list, so every empty day is asked again (up to 2×).
- **Repeated download failures:** after 3 consecutive connection-type failures on a camera, the run stops on that camera and leaves the rest for the next run.
- **Library log:** written to `library.log` (Info level, overwritten each run).

Command-line options:
- `--camera "<name or serial>"`: back up one camera only (repeatable).
- `--days N`: change the lookback.
- `--self-test`: check Node, ffmpeg, rclone and the config without logging in.

## Key protocol findings (verified from raw P2P logs, 2 Dec 2026)

### Why the old version always found 0 events
- **Cloud event list (`getVideoEvents`):** always empty. Standalone cameras keep events on their own SD card.
- **Library `databaseQueryLocal` (CMD_DATABASE 1306 → 10017):** the library sends `start_time: "YYYYMMDD000000"`. The camera replies `{"start_id":0,"end_id":0,"data":"[]"}`, so it genuinely returns nothing; the parser isn't dropping records.
  - **Fix:** send `start_time: "0"`, `count: 100`, with `device_info: [{device_sn}]`, `start_date = end_date = YYYYMMDD`, `storage_cloud: -1`. That returns the day's events, each with `history.storage_path`.
- **`databaseQueryByDate` (10006):** the camera never sends a database reply, hence the constant timeouts.
- **Library debug logging was never visible** because `EufySecurity.initialize(config, logger)` defaults to a logger that drops everything. You must pass a logger as the 2nd argument.

### Clip paths and download
- **Path:** `/media/mmcblk0p1/Camera00/event/<yyyyMM>/<yyyyMMdd>/<yyyyMMddHHmmss>.zxvideo`. That's the same folder and timestamp as latest-info's `…_snapshot.jpg`.
- **Command:** a plain `CMD_DOWNLOAD_VIDEO` (1024) with **no cipher_id**, i.e. `startStationDownload(sn, path, undefined)`. A wrong path returns `ERROR_OPEN_FILE_FAIL` (-111).
- **What arrives:** frames come as CMD_VIDEO_FRAME (1300) and CMD_AUDIO_FRAME (1301). Each video frame has a 22-byte header; audio is ADTS AAC at offset 16.

### Three clip formats
1. **SoloCam S340 (code-derived key):**
   - The download reply carries a **10-digit ASCII code** (e.g. `0138061361`).
   - Key = first 16 ASCII chars of `imageKey(serial, p2p_did, code)` (MD5/SHA-256 derivation, ported from eufy-mega-security).
   - Keyframes (sign 1) have **only the first 128 bytes** after the header encrypted, with AES-128-ECB. P-frames are plain. Video is HEVC.
   - Quirk: the reply can arrive **late**, during the next download. Every recent code is tried against the first keyframe; a correct key produces a start code `00 00 00 01`.
   - Quirk: frames over **400 KiB** are split into several messages with the **same sequence number**. Each sign-1 piece has its own first 128 bytes encrypted, but continuation pieces have no start code.
   - Dead ends: none of the account's 14 cloud ciphers (IDs 28–246) applies, and the HomeBase-3 style "send our own RSA key" request is refused (-1).
2. **Doorbell E340 (unencrypted):** the reply carries no code, all frames are sign 0, and the data is plain H.264.
3. **ECC/GCM (other ECDH devices):**
   - Keyframe bytes 22–151 hold a 129-byte ECIES envelope, opened with a cloud cipher's `ecc_private_key` (HMAC-checked).
   - Then come the GCM tag at 151–167, the nonce at 167–179 and the data at 179+, with AES-256-GCM and AAD `"eufy security"`.
   - This path is implemented in `solocam.js` but **untested**; none of these cameras used it.

### Other observations
- **Codec detection** scans for the first parameter set, because a clip can start with an HEVC SEI NAL (type 39) rather than a VPS. Getting this wrong once produced a raw `.h264` file; that file was remuxed and replaced in Drive.
- **Back Yard is reached through eufy's relay.** Sends to its LAN IP `192.168.1.144` fail with EHOSTUNREACH. It's slower and sometimes drops mid-run.
- **The Doorbell** sometimes connects through the relay, sometimes over the LAN (`192.168.1.153`).
- **Handshake cipher IDs:** Back Yard 66, Doorbell 28.
- **Speed:** a 1-minute clip takes about 25–37 s to download; short clips take about 8–15 s.

## Files

| File | Purpose |
|---|---|
| `eufy-drive-backup.js` | the backup (v1.2.0) |
| `solocam.js` | listing, download, decryption and codec detection (imageKey and the ECC decode are ported from eufy-mega-security, MIT) |
| `README.md` | setup and usage; its status section is updated |
| `CONTEXT.md` | this file |
| `com.snehal.eufy-drive-backup.plist` | plist template (now includes PATH and WorkingDirectory) |
| `setup-mac.sh` | one-time Mac setup: installs Node, ffmpeg and rclone, and fills in the plist template |
| `config.json` / `config.example.json` | eufy login and rclone remote (private) / blank template |
| `state.json` | which clips are already downloaded (dedup) |
| `backup.log`, `backup-error.log`, `library.log` | run logs (launchd output, errors, library log for the last run) |

Cleaned 4 Dec 2026: the investigation tools (`probe-*.js`, `scan-ciphers.js`, `diagnose-events.js`, `test-solocam.js`, `raw-probe.log`, `launchd-installed.plist`) were moved to `~/.Trash/eufy-backup-cleanup-2026-12-04/`. To test one camera, use `node eufy-drive-backup.js --camera "<name>"`.

## Open items

1. **Front Door is unverified:** it didn't answer P2P on any of 3 attempts on 2 Dec around 22:42–22:47. After the next 03:00 run, check `backup.log` for "Front Door". To try by hand: `node eufy-drive-backup.js --camera "Front Door"`.
2. **Battery:** downloading about 60 clips per camera per day keeps the battery cameras awake for 20–30 minutes each night. Watch battery levels in the eufy app.
3. **Lookback window:** `lookbackDays` = 2 gives one day of slack for a skipped camera. Raise it if the Mac regularly misses nights.
4. **Disk:** `clips/` grows indefinitely, at about 250 MB/day at current event rates. Prune local clips older than N days once they're confirmed in Drive.

## Constraints (unchanged)

- Do NOT factory-reset the HomeBase. Do NOT change the eufy credentials, 2FA, the rclone remote, or the Drive folder.
- Runs are ad hoc since 9 Dec 2026 (it was a daily 03:00 job); not real-time sync. The user asked for this change.
- Never claim a fix without an end-to-end run and checking Drive.

## Notes for whoever works on this next (incl. Claude)

- **Network:** Claude Code's shell sandbox blocks direct network from node (EPERM, including LAN UDP). Camera tests need internet enabled for the session.
- **launchd:** a hook blocks `launchctl load/bootstrap` from Claude; the user has to reload the job. Never `launchctl bootout` the job.
- **One session at a time:** don't run two eufy sessions against the same camera at once, and don't run two backups at once (both write `state.json`).

Sources:
- [eufy-mega-security](https://github.com/mscodemonkey/eufy-mega-security) (MIT): standalone SoloCam stored-recording protocol and key derivation.
- [eufy-sdk issue #385](https://github.com/mega-yfue/eufy-sdk/issues/385): `.zxvideo` path format.
