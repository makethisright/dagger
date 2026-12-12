{
  description = "Dagger — Nix devShell and headless Chromium + Playwright MCP harness";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixpkgs-unstable";
  };

  outputs = { self, nixpkgs }:
    let
      systems = [ "x86_64-linux" "aarch64-linux" ];
      forAllSystems = f: nixpkgs.lib.genAttrs systems (system: f nixpkgs.legacyPackages.${system});
    in {
      packages = forAllSystems (pkgs: {
        playwright-mcp-headless = pkgs.writeShellScriptBin "playwright-mcp-headless" ''
          exec ${pkgs.playwright-mcp}/bin/playwright-mcp \
            --headless \
            --no-sandbox \
            --isolated \
            --executable-path ${pkgs.chromium}/bin/chromium \
            "$@"
        '';
      });

      devShells = forAllSystems (pkgs: {
        default = pkgs.mkShell {
          packages = [
            pkgs.bun
            pkgs.nodejs
            pkgs.chromium
            pkgs.playwright-mcp
            self.packages.${pkgs.stdenv.hostPlatform.system}.playwright-mcp-headless
          ];
          shellHook = ''
            export PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH="${pkgs.chromium}/bin/chromium"
            export PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1
          '';
        };
      });
    };
}
