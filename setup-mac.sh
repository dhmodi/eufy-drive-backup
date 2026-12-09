#!/usr/bin/env bash
# setup-mac.sh — one-command setup for the eufy daily backup on your Mac.
#
# What it does:
#   1. Installs Node 24+, ffmpeg and rclone via Homebrew (skips what you have).
#   2. Installs the backup's own dependency (eufy-security-client).
#   3. Creates config.json from the example — asks for your eufy email + password,
#      fills in the paths for this folder, and locks it down (chmod 600).
#   4. Fills in the launchd plist with your username and node path (does NOT load
#      the schedule — do the first live backup by hand first, see README).
#   5. Runs the self-test.
#
# Run from this folder:  ./setup-mac.sh
# If anything fails, the script stops and says what to do — nothing is half-done.
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$DIR"

# Guard: the whole folder must be present, not just this script.
MISSING=()
for f in package.json eufy-drive-backup.js config.example.json com.snehal.eufy-drive-backup.plist README.md; do
  [ -f "$f" ] || MISSING+=("$f")
done
if [ "${#MISSING[@]}" -gt 0 ]; then
  echo "Missing files in $DIR: ${MISSING[*]}"
  echo "Copy the WHOLE eufy-drive-backup folder, not just this script —"
  echo "download the zip, unzip it, and run the setup from inside that folder."
  exit 1
fi

echo "eufy daily backup — Mac setup"
echo "Folder: $DIR"
echo

# 1. macOS + Homebrew -------------------------------------------------------
if [ "$(uname -s)" != "Darwin" ]; then
  echo "This setup script is for a Mac (it found: $(uname -s))."
  exit 1
fi

if ! command -v brew >/dev/null 2>&1; then
  echo "Homebrew is not installed. Install it first with:"
  echo '  /bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"'
  echo "Then run ./setup-mac.sh again."
  exit 1
fi

# 2. Tools ------------------------------------------------------------------
for tool in node ffmpeg rclone; do
  if brew list "$tool" >/dev/null 2>&1; then
    echo "$tool already installed."
  else
    echo "Installing $tool …"
    brew install "$tool"
  fi
done

NODE_MAJOR="$(node --version | sed 's/^v//; s/\..*//')"
if [ "$NODE_MAJOR" -lt 24 ]; then
  echo "Node is older than 24 — upgrading …"
  brew upgrade node
  NODE_MAJOR="$(node --version | sed 's/^v//; s/\..*//')"
fi
echo "Node $(node --version) OK."

# 3. Backup dependency ------------------------------------------------------
echo "Installing the backup's dependency …"
if [ -f package-lock.json ]; then
  npm ci --no-audit --no-fund
else
  npm install --no-audit --no-fund
fi

# 4. Config -----------------------------------------------------------------
if [ -f config.json ]; then
  echo "config.json already exists — leaving it alone."
else
  echo
  read -r -p "eufy account email: " EUFY_EMAIL
  read -r -s -p "eufy account password (hidden): " EUFY_PASS
  echo
  python3 - "$DIR" "$EUFY_EMAIL" "$EUFY_PASS" <<'EOF'
import json, sys
folder, email, password = sys.argv[1], sys.argv[2], sys.argv[3]
with open("config.example.json") as f:
    cfg = json.load(f)
cfg["eufy"]["username"] = email
cfg["eufy"]["password"] = password
cfg["downloadDir"] = f"{folder}/clips"
cfg["stateFile"] = f"{folder}/state.json"
cfg["persistentDir"] = f"{folder}/.eufy-session"
with open("config.json", "w") as f:
    json.dump(cfg, f, indent=2)
    f.write("\n")
EOF
  chmod 600 config.json
  echo "config.json created (only you can read it)."
fi

# 5. rclone → Google Drive ---------------------------------------------------
if rclone listremotes 2>/dev/null | grep -qx "gdrive:"; then
  echo "rclone remote 'gdrive' already configured."
else
  echo
  echo "rclone is not linked to Google Drive yet. This opens the interactive setup:"
  echo "  - n (new remote), name it: gdrive"
  echo "  - pick Google Drive, leave client id/secret blank"
  echo "  - scope: full access; say no to advanced config"
  echo "  - say yes to auto config so the browser opens for sign-in"
  rclone config
fi

# 6. Launchd plist (fill in, do NOT load yet) --------------------------------
NODE_PATH="$(command -v node)"
python3 - "$DIR" "$NODE_PATH" <<'EOF'
import sys
folder, node_path = sys.argv[1], sys.argv[2]
with open("com.snehal.eufy-drive-backup.plist") as f:
    text = f.read()
text = text.replace("/opt/homebrew/bin/node", node_path)
text = text.replace("/Users/REPLACE_ME/eufy-drive-backup", folder)
with open("com.snehal.eufy-drive-backup.plist", "w") as f:
    f.write(text)
EOF
echo "Launchd plist updated (node at $NODE_PATH, folder $DIR; schedule NOT loaded yet)."

# 7. Self-test ----------------------------------------------------------------
echo
node eufy-drive-backup.js --self-test

echo
echo "Setup done. Next, the first live backup — by hand, so you can see it work:"
echo "  node eufy-drive-backup.js"
echo "It will ask for the emailed eufy verification code the first time."
echo "Check the clips land in Google Drive (folder 'Eufy Backup'), then start"
echo "the daily schedule with:"
echo "  cp com.snehal.eufy-drive-backup.plist ~/Library/LaunchAgents/"
echo "  launchctl load ~/Library/LaunchAgents/com.snehal.eufy-drive-backup.plist"
