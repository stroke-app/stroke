#!/bin/sh
# Writes ui/fonts/ from GNOME's Adwaita fonts (SIL Open Font License), with the
# Latin letters and the signs the studio draws. Other scripts come from the system.
# Usage: scripts/fonts.sh <unpacked adwaita-fonts>   (needs fonttools and brotli)
set -eu
cd "$(dirname "$0")/.."
letters='U+0020-007E,U+00A0-017F,U+0192,U+0218-021B,U+02C6,U+02DA,U+02DC,U+1E9E,U+2010-2015,U+2018-201E,U+2020-2022,U+2026,U+2030,U+2032-2033,U+2039-203A,U+2044,U+20AC,U+20B9,U+20BD,U+2116,U+2122,U+2190-2193,U+2196-2199,U+21B5,U+21E7,U+2212,U+221E,U+2248,U+2260,U+2264-2265,U+2318,U+2325,U+232B'
tmp=$(mktemp -d)
fonttools varLib.instancer "$1/sans/AdwaitaSans-Regular.ttf" opsz=14 wght=400:700 -o "$tmp/sans.ttf" -q
pyftsubset "$tmp/sans.ttf" --unicodes="$letters" --layout-features=kern,liga,calt,ccmp,locl,mark,mkmk,tnum,case --flavor=woff2 --no-hinting --output-file=ui/fonts/sans.woff2
pyftsubset "$1/mono/AdwaitaMono-Regular.ttf" --unicodes="$letters" --layout-features=ccmp,locl,mark,mkmk --flavor=woff2 --no-hinting --output-file=ui/fonts/mono.woff2
cp "$1/LICENSE" ui/fonts/LICENSE
