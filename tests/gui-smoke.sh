#!/usr/bin/env bash
set -euo pipefail

# The packaged WebView calls restore_google on first load, even without a grant.
identifier=$(node -p 'require("./src-tauri/tauri.conf.json").identifier')
tr -d '\r' < .copier-answers.yml | grep -Fxq "tauri_identifier: $identifier"
case "$1" in
  *-apple-darwin)
    data="$HOME/Library/Application Support"
    plist="$(dirname "$2")/../Info.plist"
    test "$(plutil -extract CFBundleIdentifier raw "$plist")" = "$identifier"
    ;;
  *-pc-windows-msvc) data=$(cygpath -u "$LOCALAPPDATA") ;;
  *-unknown-linux-gnu) data=${XDG_DATA_HOME:-"$HOME/.local/share"} ;;
  *) echo "Unsupported target: $1" >&2; exit 1 ;;
esac

if [[ ! -f "$data/$identifier/google-oauth.lock" ]]; then
  echo "No Google connection lock for $identifier after launching $1" >&2
  exit 1
fi
echo "$1 started with $identifier"
