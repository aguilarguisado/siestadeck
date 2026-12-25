#!/bin/zsh
# Starts the menu bar app without a terminal and without npm. This is what
# ~/Desktop/Siesta.app runs — see install-launcher.mjs.
#
# Finder hands a double-clicked app a bare PATH with no Homebrew in it, so
# Electron is run by its full path. node is only needed when something has to be
# built, and that goes through a login shell to get the user's own PATH.
#
# Safe to run twice: the app is a singleton, and the copy that finds the lock
# taken asks the running one to open its menu and exits 0.

setopt no_unset

DESKTOP_DIR="${0:A:h:h}"
ROOT="${DESKTOP_DIR:h:h}"
ELECTRON="$ROOT/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron"
LOG="$HOME/Library/Logs/siesta.log"

mkdir -p "${LOG:h}"
# Appending, because a second launch must not wipe the log of the copy that is
# already running. Kept small by starting over once it passes a megabyte.
if [[ -f "$LOG" ]] && (( $(/usr/bin/stat -f %z "$LOG") > 1048576 )); then : >"$LOG"; fi
exec >>"$LOG" 2>&1
echo "launch: $(/bin/date '+%Y-%m-%d %H:%M:%S')"

fail() {
  echo "launch: $1"
  # Arguments, not interpolation: the message must not be able to become script.
  /usr/bin/osascript - "$1" "$LOG" <<'APPLESCRIPT' >/dev/null
on run argv
  display alert "Siesta could not start" message (item 1 of argv) & return & return & "Log: " & (item 2 of argv) as critical
end run
APPLESCRIPT
  exit 1
}

in_login_shell() {
  /bin/zsh -lic 'cd -- "$1" && shift && "$@"' siesta "$ROOT" "$@"
}

# In a function because zsh reads a script as it runs it, and this one runs for
# as long as the app does: updating the checkout meanwhile would otherwise have
# it carry on from the middle of a different file.
main() {
  if [[ ! -x "$ELECTRON" ]]; then
    in_login_shell npm install || fail "Installing dependencies failed."
  fi

  if [[ ! -f "$DESKTOP_DIR/dist/main.cjs" || ! -f "$DESKTOP_DIR/imgs/trayTemplate.png" ]]; then
    in_login_shell npm run build:desktop || fail "Building the menu bar app failed."
  fi

  local started=$SECONDS
  "$ELECTRON" "$DESKTOP_DIR" --open-menu
  local code=$?

  # Past the first few seconds a non-zero exit is a crash or a kill, not a failure
  # to start, and an alert about starting would be wrong. Codes above 128 are
  # signals: somebody stopped it on purpose.
  if (( code != 0 && code <= 128 && SECONDS - started < 15 )); then
    fail "It exited with code $code."
  fi
  exit 0
}

main
