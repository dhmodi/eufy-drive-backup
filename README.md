# eufy backup → Google Drive (Mac)

Backs up your eufy event clips to Google Drive. You run it when you want: each run picks up
where the last completed run stopped, downloads the new clips, and uploads them. Built for
**cameras behind a HomeBase 3** (SoloCam S340, Video Doorbell E340), and it still handles
**standalone cameras** that record to their own SD card. No real-time sync.

For the full technical detail (protocols, what was verified, open items) read `CONTEXT.md`.

## Status — read this first

**v1.4.0 (9 Dec 2026) — working.** Verified live on 9 Dec against a HomeBase 3
(`T8030`, firmware 3.8.8.0): clips listed, downloaded, decrypted, muxed and uploaded; local and
Drive sizes match; every clip in `clips/` decodes with no ffmpeg errors; a still showed real
footage with the right on-screen time.

- **Cameras behind a HomeBase:** the HomeBase is checked **first**. Its clip list is paged, so a
  busy day is no longer cut at 100 events (verified on a 31-event day; not yet seen above 100).
  If the HomeBase gives no usable answer, the camera's own SD card is tried, exactly as before.
- **Standalone cameras:** the SD card is used directly.
- **Ad hoc runs:** each camera resumes from where its last **completed** run stopped (stored in
  `state.json`). A camera that was unreachable, or a day that was not fully listed, does not move
  the resume point, so nothing between runs is skipped.
- Clips are saved as `.mp4` (H.265 or H.264 video + AAC audio). A clip whose video changes its
  parameter sets part-way is tagged `hev1` so every segment decodes; normal clips use `hvc1`.

Known limits:

- **Run it often enough.** The HomeBase's storage and a camera's SD card are rolling: old clips are
  overwritten and cannot be recovered. A run never searches back further than `maxResumeDays`
  (default 14).
- Cameras and the HomeBase can be flaky over P2P. Each camera gets 3 connect attempts; one that
  doesn't answer is skipped, and the next run picks its clips up.
- After 3 downloads in a row fail on connection, the run stops on that camera and leaves the rest
  for the next run.
- A camera that is no longer on the eufy account (for example, one that was removed to be re-paired)
  cannot be backed up until it is added again in the eufy app.

## What it does each run

1. Takes a lock (`.run.lock`) so two runs can't collide, then logs in to eufy (session cached in
   `.eufy-session/`, so the emailed code is only needed the first time).
2. For each camera, one at a time, works out the start of its window: where its last completed run
   stopped; or, the first time, its last downloaded clip; or, with no history, `lookbackDays` (2).
3. Lists the clips in that window — from the HomeBase first if the camera is attached to one,
   otherwise (or if the HomeBase doesn't answer) from the camera's SD card.
4. Downloads each **new** clip, muxes video + audio into an `.mp4` with ffmpeg, and records it in
   `state.json` so it is never downloaded twice.
5. Uploads new clips to Google Drive with rclone (incremental), and saves each camera's new
   resume point.

Files land in `clips/` named like `2026-12-09_074921_Back_Yard_1796802561.mp4`, and in Drive under
the `Eufy Backup` folder.

## Running it

In a normal Terminal window (not inside Claude Code's sandbox, which blocks the cameras):

```sh
cd ~/Applications/eufy-drive-backup/eufy-daily-drive-backup
node eufy-drive-backup.js                    # resume every camera from its last completed run
node eufy-drive-backup.js --camera "Back Yard"   # one camera only (name or serial; repeatable)
node eufy-drive-backup.js --days 4           # force a fixed window: the last 4 days
node eufy-drive-backup.js --since 2026-12-08T21:00   # force a fixed window from a date/time
node eufy-drive-backup.js --self-test        # check Node, ffmpeg, rclone and the config; no login
```

- A fixed window (`--days`, `--since`) that doesn't reach back to a camera's saved resume point
  leaves that resume point alone.
- Run in a terminal, it also appends to `backup.log` and `backup-error.log`.
- A second run while one is going refuses to start. If a run crashed, its leftover `.run.lock` is
  ignored automatically.
- `library.log` holds the eufy library's own log for the last run (overwritten each time).

Config options in `config.json` (all optional except the login and remote): `lookbackDays` (2, for a
camera with no history), `maxResumeDays` (14), `maxEvents` (200 clips per camera per run),
`downloadTimeoutSeconds` (180), `rcloneRemote`, `driveFolder`.

## Requirements

- A Mac that is **awake and on your home network** during the run. The cameras and HomeBase are
  reached over your home network, so a run from a café or office Wi-Fi cannot see them.
- Homebrew, then: Node 24 or newer, ffmpeg, rclone.
- Your eufy account email + password. (Optional but recommended: make a second eufy account, share
  the cameras with it in the eufy app, and use that account here — so the backup login never
  disturbs your phone session.)

## Setup

### Fast path (recommended)

Copy this whole folder to your Mac — **all the files, not just `setup-mac.sh`** — and run the
setup from inside it:

```sh
./setup-mac.sh
```

It installs Node/ffmpeg/rclone, installs the backup's dependency, creates `config.json` (asks for
your eufy email + password), links rclone to Drive if needed, and runs the self-test. (It also fills
in the launchd plist template; you don't need that now, see "Scheduling".) Then do the first live run
below. The manual steps are kept here if you'd rather do it piece by piece.

### 1. Install the tools

```sh
brew install node ffmpeg rclone
node --version   # must be 24 or newer
```

### 2. Install the backup's own dependency

```sh
npm install
```

### 3. Configure

```sh
cp config.example.json config.json
chmod 600 config.json
```

Edit `config.json` and replace every `REPLACE_ME` / `REPLACE_WITH_…` value: `eufy.username`,
`eufy.password` (or leave it blank and set the `EUFY_PASSWORD` environment variable), the
`/Users/REPLACE_ME/…` paths (your Mac username), and `rcloneRemote` / `driveFolder` if you want
different names.

Then link rclone to Google Drive (one-time, opens a browser window):

```sh
rclone config   # n (new remote) → name it, pick Google Drive, full access, auto config = yes
rclone listremotes
```

### 4. First live run (by hand — this is the test)

```sh
node eufy-drive-backup.js --self-test
node eufy-drive-backup.js
```

The first run asks for the **emailed eufy verification code**; later runs use the cached session.
Check `ls -lh clips/`, read the `Summary:` line, and check the `Eufy Backup` folder in Google Drive.

### Scheduling (optional — retired by default)

The backup used to run daily at 03:00 through launchd. It is ad hoc now, at the owner's request. The
plist template `com.snehal.eufy-drive-backup.plist` is kept in this folder. If you want a schedule
again, copy it to `~/Library/LaunchAgents/`, set your username and the node path in it, and
`launchctl load` it. Because each run resumes from the last completed one, a schedule and manual
runs work together. To stop a loaded schedule:

```sh
launchctl bootout gui/$(id -u)/com.snehal.eufy-drive-backup
mv ~/Library/LaunchAgents/com.snehal.eufy-drive-backup.plist ~/Library/LaunchAgents/com.snehal.eufy-drive-backup.plist.disabled
```

## If a run has problems

| Symptom | Likely cause / fix |
|---|---|
| `Another backup run is already in progress` | A run is going (or the machine is running two). Wait for it. A crashed run's lock is cleared automatically. |
| Every camera `did not answer over P2P` | The Mac is not on the home network, or the HomeBase/cameras are offline. Check them in the eufy app, then rerun. |
| `the HomeBase gave no usable answer — falling back to the camera's own SD card` | The HomeBase didn't reply to the clip list. Check the HomeBase is online (wired and showing in the app) and rerun. |
| `the HomeBase's list for this day is incomplete` | A later page of a long day never arrived. Nothing is lost: the resume point is held back and the next run looks at that day again. |
| `captcha` message | eufy asked for a captcha. Open the eufy app, sign in there once, then rerun. |
| Code asked for every run | The session cache isn't saving — check `.eufy-session/` exists and is writable. |
| `RequestError` / `EPERM` right at login | The command is running inside a sandbox that blocks the network. Run it in a normal Terminal window. |
| A camera never appears in the log | It is not on the eufy account any more. Add it again in the eufy app. |
| Download starts but times out | The camera or HomeBase was busy or the signal is weak. Rerun; the clip is retried. |
| A clip plays with blocky glitches | See the `hvc1` / `hev1` note in `CONTEXT.md`: re-tagging a saved file does not fix it, the clip has to be downloaded again while it is still on the HomeBase. |
| `rclone` errors | Run `rclone listremotes` and `rclone lsd <remote>:` — the remote name in `config.json` must match exactly. |

## Files in this folder

| File | Purpose |
|---|---|
| `eufy-drive-backup.js` | the backup (v1.4.0) |
| `solocam.js` | listing, download, decryption and codec detection, for both the HomeBase and the SD card |
| `CONTEXT.md` | the technical handoff: protocols, what was verified, open items |
| `config.json` / `config.example.json` | eufy login and rclone remote (private) / blank template |
| `state.json` | which clips are downloaded, and each camera's resume point |
| `clips/` | downloaded clips |
| `backup.log`, `backup-error.log`, `library.log` | run logs |
| `probes/` | read-only diagnostic scripts and their logs, kept to show how the HomeBase protocol was worked out; run them from this folder, e.g. `node probes/probe-homebase-pagecheck.js` |
| `*.bak` | earlier versions of the script (v1.2.0, v1.3.0) |
| `setup-mac.sh`, `com.snehal.eufy-drive-backup.plist` | one-time setup; optional schedule template |

## Removing it

Delete the folder to remove the local clips and the session cache. If you set up a schedule, stop it
first (see "Scheduling"). Clips already in Drive stay there.

## Security notes

- `config.json` holds your eufy password — keep it `chmod 600` (only you can read it). Don't share
  the folder.
- `.eufy-session/` holds the eufy session token — same, keep it private.
- The script never sends your password anywhere except to eufy's own login.
- Clips are stored unencrypted in `clips/` and in your Google Drive, same as downloading them by hand
  in the app.
