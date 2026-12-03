{
  description = "Harmony desktop app";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";

  outputs =
    { self, nixpkgs }:
    let
      # Linux releases are x86-64 only.
      system = "x86_64-linux";
    in
    {
      packages.${system} = rec {
        harmony = nixpkgs.legacyPackages.${system}.callPackage ./nix/package.nix { };
        default = harmony;
      };

      # Builds against the nixpkgs of the system that applies it, so the app shares that
      # system's graphics stack.
      overlays.default = final: _prev: {
        harmony = final.callPackage ./nix/package.nix { };
      };
    };
}
