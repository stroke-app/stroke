{
  description = "Free, open source database client for PostgreSQL, MySQL, SQLite, MongoDB and Redis";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";

  outputs =
    { self, nixpkgs }:
    let
      systems = [ "x86_64-linux" ];
      forAllSystems =
        f:
        nixpkgs.lib.genAttrs systems (
          system:
          f (
            import nixpkgs {
              inherit system;
              config.allowUnfreePredicate = pkg: nixpkgs.lib.getName pkg == "stroke";
            }
          )
        );
    in
    {
      packages = forAllSystems (pkgs: rec {
        stroke = pkgs.callPackage ./packaging/nix/package.nix { };
        default = stroke;
      });

      apps = forAllSystems (pkgs: {
        default = {
          type = "app";
          program = "${self.packages.${pkgs.stdenv.hostPlatform.system}.stroke}/bin/stroke";
        };
      });

      overlays.default = final: _prev: {
        stroke = final.callPackage ./packaging/nix/package.nix { };
      };
    };
}
