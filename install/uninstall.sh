#!/usr/bin/env bash
# Removes the SF Org Opener native messaging host on macOS and Linux.
set -euo pipefail

HOST_NAME="com.sf.orgopener"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
HOST_DIR="$(cd "$SCRIPT_DIR/../host" && pwd)"

case "$(uname -s)" in
  Darwin)
    BASE="$HOME/Library/Application Support"
    BROWSER_DIRS=("$BASE/Google/Chrome" "$BASE/Chromium" "$BASE/Microsoft Edge")
    ;;
  Linux)
    BROWSER_DIRS=("$HOME/.config/google-chrome" "$HOME/.config/chromium" "$HOME/.config/microsoft-edge")
    ;;
  *)
    echo "Unsupported OS. On Windows use install/uninstall.ps1." >&2
    exit 1
    ;;
esac

for dir in "${BROWSER_DIRS[@]}"; do
  file="$dir/NativeMessagingHosts/$HOST_NAME.json"
  if [ -f "$file" ]; then
    rm -f "$file"
    echo "removed $file"
  fi
done
rm -f "$HOST_DIR/host.sh"

echo "SF Org Opener native host uninstalled. Remove the extension itself from chrome://extensions."
