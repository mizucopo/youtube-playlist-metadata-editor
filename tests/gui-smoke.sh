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

# One-time 2.0.3 -> new identifier check for the transition PR on hosted runners.
if [[ ${GITHUB_EVENT_NAME:-} == pull_request && ${RUNNER_ENVIRONMENT:-} == github-hosted ]]; then
  interpreter=python3
  if [[ $1 == *-pc-windows-msvc ]]; then interpreter=python; fi
  "$interpreter" - "$2" "$data" "$identifier" <<'PY'
import hashlib
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import zipfile

checksums = {
    "macos-arm64": "79c8d2c84ecbd91a4eeb53e3013efa697e7c9dedadf8e4e46bf7ad8a346aa25c",
    "linux-x86_64": "384a9b985bfe5dbc376220f557fa458ade1d658de26d78ffb2c57c1619782f7b",
    "windows-x64": "8acf289ab38bae355c3b7cd8c488fee8e0ae86a68f4338e426e0663f6ea4e4b5",
    "windows-arm64": "4c956b47c7125c3d70bdc8e0470ae0c4b349d446ad193a9479d8517a996a5d85",
}
platform = os.environ["ARTIFACT_PLATFORM"]
app = Path(sys.argv[1])
data = Path(sys.argv[2])
current = data / sys.argv[3] / "google-oauth.lock"
previous = data / "io.github.mizucopo.youtube-playlist-metadata-editor" / current.name

def launch(binary, lock):
    with subprocess.Popen([binary], cwd=binary.parent) as process:
        try:
            process.wait(timeout=8)
            raise RuntimeError(f"{binary.name} exited during startup")
        except subprocess.TimeoutExpired:
            if not lock.is_file():
                raise RuntimeError(f"Missing {lock}")
        finally:
            process.kill()

if previous.parent.exists():
    raise RuntimeError("Expected a fresh runner without an old profile")
with tempfile.TemporaryDirectory() as folder:
    root = Path(folder)
    archive = root / "old.zip"
    url = ("https://github.com/mizucopo/youtube-playlist-metadata-editor/releases/"
           f"download/2.0.3/youtube-playlist-metadata-editor-2.0.3-{platform}.zip")
    subprocess.run(["curl", "-fsSL", "--retry", "2", "--max-time", "45", "-o", archive, url], check=True)
    if hashlib.sha256(archive.read_bytes()).hexdigest() != checksums[platform]:
        raise RuntimeError("Unexpected 2.0.3 archive")
    if platform == "macos-arm64":
        subprocess.run(["ditto", "-x", "-k", archive, root], check=True)
        old = next(root.glob("*.app/Contents/MacOS/*"))
    else:
        with zipfile.ZipFile(archive) as bundle:
            bundle.extractall(root)
        old = root / app.name
        old.chmod(0o755)
    current.rename(current.with_suffix(".first-launch"))
    launch(old, previous)
    if current.exists():
        raise RuntimeError("2.0.3 wrote the new lock")
    marker = previous.parent / "switch-test"
    marker.write_bytes(b"keep")
    launch(app, current)
    if not previous.is_file() or marker.read_bytes() != b"keep":
        raise RuntimeError("Old application data changed")
    print(f"{platform}: 2.0.3 -> {sys.argv[3]} verified with separate locks")
PY
fi
