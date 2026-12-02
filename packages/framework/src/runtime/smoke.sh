#!/usr/bin/env bash
set -euo pipefail

export PATH="$HOME/.local/share/mise/shims:$PATH"
framework=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
cd "$framework/../.."
tmp=$(mktemp -d "$PWD/.w1-smoke.XXXXXX")
pid=
cleanup() {
  if [[ -n $pid ]]; then
    kill "$pid" 2>/dev/null || true
    wait "$pid" 2>/dev/null || true
  fi
  rm -rf "$tmp"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

cp -R app/. "$tmp/"
if [[ ! -f "$tmp/database/migrations/index.ts" ]]; then
  mkdir -p "$tmp/database/migrations"
  printf 'export const migrations = [];\n' > "$tmp/database/migrations/index.ts"
fi
cp "$framework/src/runtime/smoke-app.ts" "$tmp/smoke-app.ts"
cat > "$tmp/tsconfig.json" <<'JSON'
{
  "extends": "../tsconfig.json",
  "include": ["**/*.ts"]
}
JSON
node node_modules/typescript/bin/tsc -p "$tmp/tsconfig.json"

run() {
  local runtime=$1 port=
  shift
  local log="$tmp/$runtime.log"
  APP_ENV=production APP_DEBUG=false APP_URL=http://127.0.0.1 HOST=127.0.0.1 PORT=0 \
    "$@" "$tmp/smoke-app.ts" serve > "$log" 2>&1 &
  pid=$!

  for ((attempt = 0; attempt < 100; attempt++)); do
    port=$(sed -n 's/^Listening on http:\/\/127\.0\.0\.1:\([0-9][0-9]*\)$/\1/p' "$log")
    [[ -n $port ]] && break
    kill -0 "$pid" 2>/dev/null || break
    sleep 0.1
  done
  if [[ -z $port ]]; then
    cat "$log" >&2
    printf '%s did not start\n' "$runtime" >&2
    return 1
  fi

  local base="http://127.0.0.1:$port" body status
  status=$(curl --fail --silent --show-error --max-time 5 -o "$tmp/body" -w '%{http_code}' "$base/up")
  [[ $status == 200 && ! -s "$tmp/body" ]]
  body=$(curl --fail --silent --show-error --max-time 5 "$base/api/v1/chirps/1")
  [[ $body == '{"id":1,"text":"smoke chirp"}' ]]
  printf '%s: /up and /api/v1/chirps/1 passed\n' "$runtime"

  kill "$pid"
  wait "$pid" 2>/dev/null || true
  pid=
}

run node node
run bun bun
run deno deno run --node-modules-dir=manual --allow-env --allow-read --allow-net
