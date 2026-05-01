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
      in {
        devShells.default = pkgs.mkShell {
          packages = with pkgs; [
            python311
            uv
            stockfish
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
