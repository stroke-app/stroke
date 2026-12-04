#!/usr/bin/env bash
# Install a Linux build of Stroke and check that it opens: the main window is
# built hidden and only shown by the page's first finished screen
# (src/lib/app-reveal.js -> reveal_window), so a viewable "Stroke" window
# means GTK, WebKit's web process and the frontend all came up.
#
#   scripts/linux-launch-check.sh deb      path/to/stroke.deb
#   scripts/linux-launch-check.sh rpm      path/to/stroke.rpm
#   scripts/linux-launch-check.sh appimage path/to/stroke.AppImage
#   scripts/linux-launch-check.sh aur      path/to/stroke.deb      (Arch: what stroke-bin installs)
#   scripts/linux-launch-check.sh bin      path/to/bin/stroke   (already installed, e.g. Nix)
#
# Runs as root in a fresh distro container (CI) or as a user with sudo.
# Writes the screenshot and log to $OUT (default ./launch-check).

set -euo pipefail

FORMAT="${1:?usage: $0 deb|rpm|appimage|aur|bin FILE}"
FILE="$(realpath "${2:?usage: $0 deb|rpm|appimage|aur|bin FILE}")"
OUT="$(realpath -m "${OUT:-launch-check}")"
TIMEOUT="${TIMEOUT:-120}"
mkdir -p "$OUT"

SUDO=""
[ "$(id -u)" = 0 ] || SUDO="sudo"

# Xvfb, xwininfo and ImageMagick, plus the package itself with its
# dependencies, through whatever package manager this distro has.
if command -v apt-get >/dev/null; then
  export DEBIAN_FRONTEND=noninteractive
  $SUDO apt-get update -qq
  $SUDO apt-get install -y -qq xvfb x11-utils imagemagick dbus-x11 ca-certificates >/dev/null
  [ "$FORMAT" = deb ] && $SUDO apt-get install -y -qq "$FILE" >/dev/null
elif command -v dnf >/dev/null; then
  # RHEL and its rebuilds keep ImageMagick in EPEL.
  if grep -qE '^ID_LIKE=.*rhel' /etc/os-release; then
    $SUDO dnf install -y -q epel-release >/dev/null
    $SUDO dnf config-manager --set-enabled crb >/dev/null 2>&1 || true
  fi
  $SUDO dnf install -y -q xorg-x11-server-Xvfb xwininfo ImageMagick dbus-x11 findutils >/dev/null
  [ "$FORMAT" = rpm ] && $SUDO dnf install -y -q "$FILE" >/dev/null
elif command -v zypper >/dev/null; then
  $SUDO zypper -q -n install xorg-x11-server-Xvfb xwininfo ImageMagick dbus-1 >/dev/null
  [ "$FORMAT" = rpm ] && $SUDO zypper -q -n --no-gpg-checks install "$FILE" >/dev/null
elif command -v pacman >/dev/null; then
  # A desktop always has Mesa and fonts; a base container doesn't, and the
  # AppImage takes both from the host.
  $SUDO pacman -Syu --noconfirm --needed -q xorg-server-xvfb xorg-xwininfo imagemagick \
    mesa fontconfig ttf-dejavu libarchive >/dev/null
  # The same dependencies and files packaging/aur/stroke-bin/PKGBUILD.in installs.
  if [ "$FORMAT" = aur ]; then
    $SUDO pacman -S --noconfirm --needed -q webkit2gtk-4.1 gtk3 hicolor-icon-theme >/dev/null
    root="$(mktemp -d)"
    (cd "$root" && bsdtar -xf "$FILE" && bsdtar -xf data.tar.gz)
    FILE="$root/usr/bin/stroke"
  fi
fi

case "$FORMAT" in
  deb|rpm) BIN="$(command -v stroke)" ;;
  appimage)
    chmod +x "$FILE"
    BIN="$FILE"
    # No FUSE in a container: the runtime unpacks to /tmp instead of mounting.
    export APPIMAGE_EXTRACT_AND_RUN=1
    ;;
  bin|aur) BIN="$FILE" ;;
  *) echo "unknown format: $FORMAT" >&2; exit 2 ;;
esac

# A fresh profile, so nothing from an earlier run decides the outcome.
export HOME="$(mktemp -d)"
export XDG_RUNTIME_DIR="$HOME/run"
mkdir -p -m 700 "$XDG_RUNTIME_DIR"
unset WAYLAND_DISPLAY

APP=""
export DISPLAY=:99
Xvfb :99 -screen 0 1600x1000x24 -nolisten tcp >/dev/null 2>&1 &
XVFB=$!
trap 'kill "$APP" "$XVFB" 2>/dev/null || true' EXIT
for _ in $(seq 50); do xwininfo -root >/dev/null 2>&1 && break; sleep 0.2; done

launch=("$BIN")
command -v dbus-run-session >/dev/null && launch=(dbus-run-session -- "$BIN")
RUST_LOG=info "${launch[@]}" >"$OUT/app.log" 2>&1 &
APP=$!

shown=""
for _ in $(seq "$TIMEOUT"); do
  if ! kill -0 "$APP" 2>/dev/null; then
    echo "FAIL: Stroke exited before showing a window" >&2
    tail -40 "$OUT/app.log" >&2
    exit 1
  fi
  for id in $(xwininfo -root -tree 2>/dev/null | awk '/"Stroke"/ {print $1}'); do
    if xwininfo -id "$id" 2>/dev/null | grep -q 'Map State: IsViewable'; then
      shown="$id"
      break 2
    fi
  done
  sleep 1
done

if [ -z "$shown" ]; then
  echo "FAIL: no Stroke window after ${TIMEOUT}s" >&2
  tail -40 "$OUT/app.log" >&2
  exit 1
fi

# Let the first screen settle, then make sure it isn't a blank surface.
sleep 3
import -window root "$OUT/screen.png"
colors="$(identify -format '%k' "$OUT/screen.png")"
if [ "$colors" -lt 32 ]; then
  echo "FAIL: the window is up but blank ($colors colours)" >&2
  tail -40 "$OUT/app.log" >&2
  exit 1
fi

echo "OK: Stroke opened ($colors colours on screen)"
