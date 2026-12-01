#!/bin/bash
# Builds the native TV app (Miauwatch.Tv) into a .tpk, and optionally installs and launches it.
#
#   tizen/build.sh [build|install|run] [entry.tsx]
#
#   build    the JavaScript bundle, res/config.txt, the icon, the .tpk
#   install  build, then install on the TV with apps2samsung-cli (it re-signs for the TV)
#   run      install, then launch
#
# Settings (environment):
#   SERVER   the Miauwatch server            (default https://my.miauflix.cat)
#   BEACON   URL the app sends its log to, e.g. http://192.168.31.22:8765/ (default: none)
#   BENCH    true to replay the TV benchmark once Home renders, then exit (default false)
#   TV       the TV's address for install/run (default 192.168.31.154, the maintainer's TV)
#   PROFILE  Tizen Studio signing profile     (default flutter-spike, the maintainer's profile)
#   TIZEN    Tizen Studio's CLI               (default ~/tizen-studio/tools/ide/bin/tizen)
#   SIGN     false to skip Tizen Studio's signing (CI: no Tizen Studio; the .tpk keeps the SDK's
#            developer signature, and apps2samsung-cli re-signs for the TV anyway)
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
repo="$(dirname "$here")"
app="$here/Miauwatch.Tv"
mode="${1:-build}"
case "$mode" in
  build | install | run) ;;
  *)
    echo "usage: tizen/build.sh [build|install|run] [entry.tsx]" >&2
    exit 2
    ;;
esac
entry="${2:-$here/js/home-demo/entry.tsx}"
TV="${TV:-192.168.31.154}"
PROFILE="${PROFILE:-flutter-spike}"
TIZEN="${TIZEN:-$HOME/tizen-studio/tools/ide/bin/tizen}"
# Homebrew's .NET on macOS, when it's there and nothing else is set.
if [ -z "${DOTNET_ROOT:-}" ] && [ -d /opt/homebrew/opt/dotnet/libexec ]; then
  export DOTNET_ROOT=/opt/homebrew/opt/dotnet/libexec
fi

mkdir -p "$app/res" "$app/shared/res"
node "$here/js/build.mjs" "$entry" "$app/res/app.js" --minify
{
  echo "server=${SERVER:-https://my.miauflix.cat}"
  [ -n "${BEACON:-}" ] && echo "beacon=$BEACON"
  echo "bench=${BENCH:-false}"
} > "$app/res/config.txt"
[ -f "$app/shared/res/icon.png" ] || node "$repo/scripts/generate-tv-icons.mjs" "${app#$repo/}/shared/res"

# Only the errors and the result on the console; the whole log when the build fails.
log="$(mktemp)"
trap 'rm -f "$log"' EXIT
if ! dotnet build "$app" -c Release >"$log" 2>&1; then
  cat "$log"
  exit 1
fi
grep -E ' error |Build succeeded' "$log" | sort -u || true
tpk="$(ls -t "$app"/bin/Release/tizen40/*.tpk | head -1)"
[ "${SIGN:-true}" = false ] || "$TIZEN" package -t tpk -s "$PROFILE" -- "$tpk" | tail -1
echo "built $tpk"

[ "$mode" = build ] && exit 0
apps2samsung-cli install "$tpk" --tv "$TV" --yes --plain | tail -2
[ "$mode" = install ] && exit 0
apps2samsung-cli launch com.miauwatch.tv --tv "$TV" --plain | tail -1
