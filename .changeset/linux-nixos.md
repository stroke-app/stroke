### New Features

#### Linux
- **NixOS** - Stroke installs on NixOS and with Nix on any distro: `nix run github:stroke-app/stroke`, or the flake's package or overlay in a system configuration. The AppImage and the .deb and .rpm packages can't start on NixOS because it has no /lib64 loader.

### Bug Fixes
- The Linux menu entry has a category again (Development), so GNOME, KDE and other menus list Stroke with the developer tools instead of under Other.
- A copy installed with Nix no longer offers to install a .deb over itself when an update comes out.
