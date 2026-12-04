{
  description = "KB development environment";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixpkgs-unstable";

  outputs =
    { nixpkgs, ... }:
    let
      supportedSystems = [
        "x86_64-linux"
        "aarch64-linux"
        "aarch64-darwin"
      ];
      forEachSupportedSystem =
        f:
        nixpkgs.lib.genAttrs supportedSystems (system: f (import nixpkgs { inherit system; }));
    in
    {
      devShells = forEachSupportedSystem (pkgs: {
        default = pkgs.mkShellNoCC {
          packages = with pkgs; [
            python313
            uv
            nodejs_24
            pnpm_10
            poppler-utils
          ];

          shellHook = ''
            export UV_PROJECT_ENVIRONMENT="$PWD/.venv"
            if uv --no-python-downloads sync --locked --python ${pkgs.python313}/bin/python3.13; then
              source "$UV_PROJECT_ENVIRONMENT/bin/activate"
            fi
          '';
        };
      });
    };
}
