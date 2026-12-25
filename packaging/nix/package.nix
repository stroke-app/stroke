# Stroke for NixOS and Nix on any distro.
#
# The release binary expects /lib64/ld-linux-x86-64.so.2 and the libraries in
# /usr/lib, which NixOS doesn't have, so neither the AppImage nor the .deb
# starts there. This repackages the stable .deb: autoPatchelf points the
# binary at the loader and libraries in the Nix store, and wrapGAppsHook adds
# what WebKitGTK loads at run time (GIO modules for TLS, GStreamer, schemas).
#
# sources.json holds the version and hash; release.yml rewrites it on every
# stable release.
{
  lib,
  stdenv,
  fetchurl,
  dpkg,
  autoPatchelfHook,
  wrapGAppsHook3,
  webkitgtk_4_1,
  gtk3,
  libsoup_3,
  glib,
  glib-networking,
  cairo,
  gdk-pixbuf,
  dbus,
  openssl,
  gst_all_1,
}:

let
  source = lib.importJSON ./sources.json;
in
stdenv.mkDerivation {
  pname = "stroke";
  inherit (source) version;

  src = fetchurl { inherit (source) url hash; };

  nativeBuildInputs = [
    dpkg
    autoPatchelfHook
    wrapGAppsHook3
  ];

  buildInputs = [
    webkitgtk_4_1
    gtk3
    libsoup_3
    glib
    glib-networking
    cairo
    gdk-pixbuf
    dbus
    openssl
    stdenv.cc.cc.lib
    gst_all_1.gstreamer
    gst_all_1.gst-plugins-base
    gst_all_1.gst-plugins-good
  ];

  unpackPhase = ''
    runHook preUnpack
    dpkg-deb -x $src .
    runHook postUnpack
  '';

  dontConfigure = true;
  dontBuild = true;
  # The release binary is already stripped where it should be.
  dontStrip = true;

  installPhase = ''
    runHook preInstall

    install -Dm755 usr/bin/stroke $out/bin/stroke
    install -Dm644 usr/share/applications/Stroke.desktop $out/share/applications/stroke.desktop

    # Tauri writes the 2x icon to "256x256@2", which icon themes don't read.
    for dir in usr/share/icons/hicolor/*/apps; do
      size=$(basename "$(dirname "$dir")")
      size=''${size%@2}
      install -Dm644 "$dir/stroke.png" "$out/share/icons/hicolor/$size/apps/stroke.png"
    done

    # Releases before 3.9.3 ship an empty Categories line.
    sed -i 's/^Categories=.*/Categories=Development;Database;/' $out/share/applications/stroke.desktop

    runHook postInstall
  '';

  meta = {
    description = "Free, open source database client for PostgreSQL, MySQL, SQLite, MongoDB and Redis";
    homepage = "https://stroke.click";
    license = lib.licenses.unfree;
    sourceProvenance = [ lib.sourceTypes.binaryNativeCode ];
    platforms = [ "x86_64-linux" ];
    mainProgram = "stroke";
  };
}
