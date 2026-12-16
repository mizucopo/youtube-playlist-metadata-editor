#!/usr/bin/env bash
set -euo pipefail

# The packaged WebView calls restore_google on first load, even without a grant.
identifier=$(node -p 'require("./src-tauri/tauri.conf.json").identifier')
tr -d '\r' < .copier-answers.yml | grep -Fxq "tauri_identifier: $identifier"
case "$1" in
  *-apple-darwin)
    plist="$(dirname "$2")/../Info.plist"
    test "$(plutil -extract CFBundleIdentifier raw "$plist")" = "$identifier"

    # The common liveness probe stops the app after five seconds. If WebKit
    # has not reached restore_google, keep a second launch alive on CI.
    data="$HOME/Library/Application Support"
    if [[ ${GITHUB_ACTIONS:-} == true && ! -f "$data/$identifier/google-oauth.lock" ]]; then
      "$2" &
      pid=$!
      trap 'kill -KILL "$pid" 2>/dev/null || true; wait "$pid" 2>/dev/null || true' EXIT
      for ((attempt = 0; attempt < 45; attempt++)); do
        if ! kill -0 "$pid" 2>/dev/null; then
          echo "Packaged macOS app exited before WebView startup" >&2
          exit 1
        fi
        if [[ -f "$data/$identifier/google-oauth.lock" ]]; then
          break
        fi
        sleep 1
      done
    fi
    ;;
  *-pc-windows-msvc)
    # Only relaunch against a disposable Windows profile. Local checks must
    # leave the user's credential lock and WebView data alone.
    if [[ ${GITHUB_ACTIONS:-} == true ]]; then
      pwsh -NoProfile -NonInteractive -File tests/gui-smoke-windows.ps1 "$2" "$identifier"
      echo "$1 started with $identifier"
      exit 0
    fi
    data=$(cygpath -u "$LOCALAPPDATA")
    ;;
  *-unknown-linux-gnu) data=${XDG_DATA_HOME:-"$HOME/.local/share"} ;;
  *) echo "Unsupported target: $1" >&2; exit 1 ;;
esac

if [[ ! -f "$data/$identifier/google-oauth.lock" ]]; then
  echo "No Google connection lock for $identifier after launching $1" >&2
  exit 1
fi
echo "$1 started with $identifier"
