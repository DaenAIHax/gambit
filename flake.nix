{
  description = "gambit — personal chess studio";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";
    flake-utils.url = "github:numtide/flake-utils";
  };

  outputs = { self, nixpkgs, flake-utils }:
    flake-utils.lib.eachDefaultSystem (system:
      let
        pkgs = import nixpkgs { inherit system; };

        # The project root on the user's machine. Override at install time
        # with `nix profile install --argstr gambitRoot /path/...` is not
        # possible here, so we expose GAMBIT_ROOT as an env override in the
        # launcher itself; the .desktop file uses $HOME/projects/gambit by
        # default. Single-user single-host app — that's the design.
        defaultRoot = "$HOME/projects/gambit";

        # Wrapper that re-enters the devShell (so lc0, stockfish, postgres,
        # redis, uv, etc. are on PATH and PGDATA/REDIS_DATA are set), then
        # execs the launch script. nix-store path of the script ensures
        # consistency across rebuilds.
        gambitApp = pkgs.writeShellApplication {
          name = "gambit-app";
          runtimeInputs = [ pkgs.nix pkgs.coreutils ];
          text = ''
            GAMBIT_ROOT="''${GAMBIT_ROOT:-${defaultRoot}}"
            if [ ! -d "$GAMBIT_ROOT" ]; then
              printf 'gambit-app: project root not found at %s\n' "$GAMBIT_ROOT" >&2
              printf 'set GAMBIT_ROOT to the path of your gambit checkout.\n' >&2
              exit 1
            fi
            export GAMBIT_ROOT
            # Pass the flake-required experimental features explicitly so the
            # launcher works regardless of the user's ~/.config/nix/nix.conf
            # (the system nix often ships with these disabled).
            exec nix --extra-experimental-features 'nix-command flakes' \
              develop "$GAMBIT_ROOT" \
              --command bash "$GAMBIT_ROOT/scripts/app/gambit-launch.sh"
          '';
        };

        # XDG desktop entry. `Icon=gambit` resolves via the hicolor theme
        # directory we install alongside.
        gambitDesktopItem = pkgs.makeDesktopItem {
          name = "gambit";
          desktopName = "Gambit";
          comment = "Personal chess studio";
          exec = "${gambitApp}/bin/gambit-app";
          icon = "gambit";
          terminal = false;
          type = "Application";
          categories = [ "Game" "BoardGame" ];
        };

        # Icon: the cburnett "black knight" SVG (CC-BY-SA 3.0). Inlined
        # rather than referenced from ./frontend/pieces/ so the flake
        # builds regardless of whether that directory is tracked in git.
        gambitIconSvg = pkgs.writeText "gambit.svg" ''
          <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 45 45"><g fill="none" fill-rule="evenodd" stroke="#000" stroke-linecap="round" stroke-linejoin="round" stroke-width="1.5"><path fill="#000" d="M22 10c10.5 1 16.5 8 16 29H15c0-9 10-6.5 8-21"/><path fill="#000" d="M24 18c.38 2.91-5.55 7.37-8 9-3 2-2.82 4.34-5 4-1.04-.94 1.41-3.04 0-3-1 0 .19 1.23-1 2-1 0-4 1-4-4 0-2 6-12 6-12s1.89-1.9 2-3.5c-.73-1-.5-2-.5-3 1-1 3 2.5 3 2.5h2s.78-2 2.5-3c1 0 1 3 1 3"/><path fill="#ececec" stroke="#ececec" d="M9.5 25.5a.5.5 0 1 1-1 0 .5.5 0 1 1 1 0m5.43-9.75a.5 1.5 30 1 1-.86-.5.5 1.5 30 1 1 .86.5"/><path fill="#ececec" stroke="none" d="m24.55 10.4-.45 1.45.5.15c3.15 1 5.65 2.49 7.9 6.75S35.75 29.06 35.25 39l-.05.5h2.25l.05-.5c.5-10.06-.88-16.85-3.25-21.34s-5.79-6.64-9.19-7.16z"/></g></svg>
        '';

        gambitAppBundle = pkgs.symlinkJoin {
          name = "gambit-app-bundle";
          paths = [
            gambitApp
            gambitDesktopItem
            (pkgs.runCommand "gambit-icon" { } ''
              install -Dm644 ${gambitIconSvg} \
                $out/share/icons/hicolor/scalable/apps/gambit.svg
            '')
          ];
        };
      in {
        packages.gambit-app = gambitAppBundle;
        packages.default = gambitAppBundle;
        apps.default = {
          type = "app";
          program = "${gambitApp}/bin/gambit-app";
        };

        devShells.default = pkgs.mkShell {
          packages = with pkgs; [
            python311
            uv
            stockfish
            lc0
            postgresql_16
            redis
            nodejs_20
          ];

          shellHook = ''
            export PGDATA="$PWD/.data/pg"
            export PGHOST="$PGDATA"
            export PGPORT=5433
            export PGUSER=postgres
            export PGDATABASE=gambit
            export DATABASE_URL="postgresql://postgres@/gambit?host=$PGDATA&port=$PGPORT"

            export REDIS_DATA="$PWD/.data/redis"
            export REDIS_PORT=6380
            export REDIS_URL="redis://127.0.0.1:$REDIS_PORT/0"

            export UV_PROJECT_ENVIRONMENT="$PWD/.venv"

            mkdir -p .data

            if [ ! -d "$PGDATA" ]; then
              echo "[gambit] bootstrapping Postgres cluster in $PGDATA"
              initdb -D "$PGDATA" --auth=trust --no-locale --encoding=UTF8 -U postgres > /dev/null
              {
                echo "unix_socket_directories = '$PGDATA'"
                echo "listen_addresses = '''"
                echo "port = $PGPORT"
              } >> "$PGDATA/postgresql.conf"
            fi

            mkdir -p "$REDIS_DATA"

            echo "[gambit] dev shell ready (python $(python --version | cut -d' ' -f2), uv $(uv --version | cut -d' ' -f2))"
            echo "  start services:  ./scripts/dev/pg-start.sh && ./scripts/dev/redis-start.sh"
            echo "  stop services:   ./scripts/dev/pg-stop.sh && ./scripts/dev/redis-stop.sh"
          '';
        };
      });
}
