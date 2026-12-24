#!/usr/bin/env bash
# Builds and (re)starts the sync server with Docker on Ubuntu. Run it again to update.
#
#   bash apps/relay/run.sh [env-file]        default env-file: apps/relay/.env
#
# Order: build -> migrate the schema named by DB_SCHEMA -> replace the container -> wait until
# healthy. A failure before the replacement leaves the running server alone; a failure after
# it brings the previous container back (migrations are forward-only and stay applied).
#
# The server listens on 127.0.0.1 only: put a reverse proxy with HTTPS in front of it.
set -euo pipefail

NAME=ghichu-relay
IMAGE=ghichu-relay
OLD="$NAME-old"

say() { printf '\n==> %s\n' "$*"; }
die() { printf '\nLỖI: %s\n' "$*" >&2; exit 1; }

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
ENV_FILE="$(realpath -m "${1:-$ROOT/apps/relay/.env}")"

command -v docker >/dev/null || die "chưa cài Docker (https://docs.docker.com/engine/install/ubuntu/)"
docker info >/dev/null 2>&1 || die "không gọi được Docker: chạy bằng sudo, hoặc kiểm tra 'systemctl status docker'"
[ -r "$ENV_FILE" ] || die "không đọc được file cấu hình $ENV_FILE"

# Last value of a variable in the env file. The file is never sourced: it is data, not code.
value() { sed -n "s/^$1=//p" "$ENV_FILE" | tail -n 1 | tr -d '\r'; }

# Messages name the variables only, never their values.
for key in DATABASE_URL DB_SCHEMA ALLOWED_EMAILS OPAQUE_SERVER_SETUP; do
  [ -n "$(value "$key")" ] || die "thiếu $key trong $ENV_FILE"
done
quoted="$(grep -oE "^[A-Za-z_][A-Za-z0-9_]*=[\"']" "$ENV_FILE" | sed 's/=.*//' | paste -sd ' ' || true)"
[ -z "$quoted" ] || die "bỏ dấu nháy quanh giá trị của: $quoted (Docker coi dấu nháy là một phần của giá trị)"

# --network host: 127.0.0.1 in DATABASE_URL is then this machine.
opts=(--network host --env-file "$ENV_FILE" -e HOST=127.0.0.1 --init
  --read-only --cap-drop ALL --security-opt no-new-privileges)

# DB_CA_FILE is a path on this machine; the container sees the file at a fixed place.
ca="$(value DB_CA_FILE)"
if [ -n "$ca" ]; then
  ca="$(cd "$(dirname "$ENV_FILE")" && realpath -m "$ca")"
  [ -f "$ca" ] || die "không thấy chứng chỉ DB_CA_FILE: $ca"
  opts+=(-v "$ca:/certs/db.pem:ro" -e DB_CA_FILE=/certs/db.pem)
fi

exists() { docker container inspect "$1" >/dev/null 2>&1; }

say "Build image"
docker build -f "$ROOT/apps/relay/Dockerfile" -t "$IMAGE" "$ROOT"

say "Cập nhật bảng trong schema \"$(value DB_SCHEMA)\""
docker run --rm "${opts[@]}" "$IMAGE" node dist/migrate-cli.mjs || die "cập nhật bảng thất bại; máy chủ đang chạy (nếu có) vẫn giữ nguyên"

# A leftover from an interrupted run: it is the last good container if the current one is gone.
if exists "$OLD"; then
  if exists "$NAME"; then docker rm -f "$OLD" >/dev/null; else docker rename "$OLD" "$NAME"; fi
fi

restore() {
  trap - EXIT INT TERM
  docker logs --tail 30 "$NAME" >&2 2>&1 || true
  docker rm -f "$NAME" >/dev/null 2>&1 || true
  if exists "$OLD"; then
    docker rename "$OLD" "$NAME"
    docker start "$NAME" >/dev/null
    die "bản mới không chạy được, đã bật lại bản cũ"
  fi
  die "máy chủ không chạy được, xem log ở trên"
}

say "Khởi động máy chủ"
if exists "$NAME"; then
  docker rename "$NAME" "$OLD"
  trap restore EXIT INT TERM
  docker stop "$OLD" >/dev/null
fi
trap restore EXIT INT TERM
docker run -d --name "$NAME" --restart unless-stopped \
  --log-opt max-size=10m --log-opt max-file=3 "${opts[@]}" "$IMAGE" >/dev/null

for _ in $(seq 60); do
  state="$(docker inspect -f '{{.State.Health.Status}} {{.RestartCount}}' "$NAME")"
  case "$state" in
    "healthy "*) break ;;
    *" 0") sleep 1 ;;
    *) restore ;; # it has already crashed and been restarted
  esac
done
[ "${state% *}" = healthy ] || restore

trap - EXIT INT TERM
if exists "$OLD"; then docker rm "$OLD" >/dev/null; fi

say "Xong"
docker logs --tail 1 "$NAME"
echo "Xem log: docker logs -f $NAME   ·   Dừng: docker stop $NAME"
