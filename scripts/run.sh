#!/usr/bin/env bash
# Rubato — Standalone Zero-HMR App Launcher
# Serves the compiled frontend directly from FastAPI on a single loopback port
# (no Vite watcher, zero HMR reloads during live piano recording).
#
# Usage:
#   ./scripts/run.sh                 # Launch single-port Rubato + chromeless browser window
#   ./scripts/run.sh --rebuild       # Rebuild frontend/dist before launching
#   ./scripts/run.sh --no-browser    # Start server without launching a browser window
#   ./scripts/run.sh --check         # Smoke check: boot, verify token-injected HTML & auth API, exit 0

set -euo pipefail

export PATH="${HOME}/.local/bin:${PATH}"

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BACKEND_DIR="${REPO_ROOT}/backend"
FRONTEND_DIR="${REPO_ROOT}/frontend"
DIST_INDEX="${FRONTEND_DIR}/dist/index.html"

CHECK_MODE=0
NO_BROWSER=0
FORCE_REBUILD=0

for arg in "$@"; do
  case "${arg}" in
    --check)
      CHECK_MODE=1
      NO_BROWSER=1
      ;;
    --no-browser)
      NO_BROWSER=1
      ;;
    --rebuild)
      FORCE_REBUILD=1
      ;;
    *)
      echo "Unknown option: ${arg}" >&2
      echo "Usage: $0 [--rebuild] [--no-browser] [--check]" >&2
      exit 2
      ;;
  esac
done

RUBATO_AUTO_PORT="${RUBATO_AUTO_PORT:-0}"

pick_free_port() {
  python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1]); s.close()'
}

port_in_use() {
  local port="$1"
  python3 - "$port" <<'PY'
import socket, sys
port = int(sys.argv[1])
s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
s.settimeout(0.25)
try:
    in_use = s.connect_ex(("127.0.0.1", port)) == 0
finally:
    s.close()
sys.exit(0 if in_use else 1)
PY
}

describe_port_owner() {
  local port="$1"
  if command -v ss >/dev/null 2>&1; then
    ss -ltnp "sport = :${port}" 2>/dev/null | tail -n +2 || true
  elif command -v lsof >/dev/null 2>&1; then
    lsof -nP -iTCP:"${port}" -sTCP:LISTEN 2>/dev/null || true
  fi
}

if [[ "${CHECK_MODE}" -eq 1 ]]; then
  RUBATO_API_PORT="${RUBATO_API_PORT:-$(pick_free_port)}"
  RUBATO_DATA_DIR="${RUBATO_DATA_DIR:-$(mktemp -d -t rubato-run-check-XXXXXX)}"
  CLEANUP_DATA_DIR=1
else
  RUBATO_API_PORT="${RUBATO_API_PORT:-8765}"
  CLEANUP_DATA_DIR=0
fi

if port_in_use "${RUBATO_API_PORT}"; then
  if [[ "${RUBATO_AUTO_PORT}" == "1" ]]; then
    new_port="$(pick_free_port)"
    echo "Notice: Port ${RUBATO_API_PORT} is busy; RUBATO_AUTO_PORT=1 selected free port ${new_port}." >&2
    RUBATO_API_PORT="${new_port}"
  else
    owner="$(describe_port_owner "${RUBATO_API_PORT}")"
    echo "Error: Port 127.0.0.1:${RUBATO_API_PORT} is already in use (possible stale Rubato server)." >&2
    if [[ -n "${owner}" ]]; then
      echo "Listening process:" >&2
      echo "${owner}" >&2
    fi
    echo "Stop the existing process first, or run RUBATO_AUTO_PORT=1 ./scripts/run.sh" >&2
    exit 1
  fi
fi

if ! command -v uv >/dev/null 2>&1; then
  echo "Error: 'uv' not found on PATH." >&2
  exit 1
fi

# Build frontend/dist if missing or --rebuild requested
if [[ "${FORCE_REBUILD}" -eq 1 || ! -f "${DIST_INDEX}" ]]; then
  echo "Building Rubato frontend bundle (${FRONTEND_DIR}/dist)..."
  VITE_BIN="${FRONTEND_DIR}/node_modules/.bin/vite"
  if [[ -x "${VITE_BIN}" ]]; then
    (cd "${FRONTEND_DIR}" && "${VITE_BIN}" build)
  elif command -v pnpm >/dev/null 2>&1; then
    pnpm --dir "${FRONTEND_DIR}" build
  else
    echo "Error: frontend/dist is missing and neither vite nor pnpm was found." >&2
    exit 1
  fi
fi

RUBATO_AUTH_TOKEN="${RUBATO_AUTH_TOKEN:-$(python3 -c 'import secrets; print(secrets.token_urlsafe(32))')}"
export RUBATO_AUTH_TOKEN
export RUBATO_SERVE_STATIC=1
export RUBATO_FRONTEND_DIST="${FRONTEND_DIR}/dist"
if [[ -n "${RUBATO_DATA_DIR:-}" ]]; then
  export RUBATO_DATA_DIR
fi

API_LOG="$(mktemp -t rubato-run-api-XXXXXX.log)"
API_PID=""

cleanup() {
  local exit_code=$?
  trap - EXIT INT TERM
  if [[ -n "${API_PID}" ]] && kill -0 "${API_PID}" 2>/dev/null; then
    kill -TERM -- "-${API_PID}" 2>/dev/null || kill -TERM "${API_PID}" 2>/dev/null || true
    for _ in $(seq 1 20); do
      if ! kill -0 "${API_PID}" 2>/dev/null; then
        break
      fi
      sleep 0.1
    done
    if kill -0 "${API_PID}" 2>/dev/null; then
      kill -KILL -- "-${API_PID}" 2>/dev/null || kill -KILL "${API_PID}" 2>/dev/null || true
    fi
    wait "${API_PID}" 2>/dev/null || true
  fi
  rm -f "${API_LOG}"
  if [[ "${CLEANUP_DATA_DIR}" -eq 1 && -n "${RUBATO_DATA_DIR:-}" && -d "${RUBATO_DATA_DIR}" ]]; then
    rm -rf "${RUBATO_DATA_DIR}"
  fi
  exit "${exit_code}"
}
trap cleanup EXIT INT TERM

APP_URL="http://127.0.0.1:${RUBATO_API_PORT}"
echo "Starting Rubato standalone studio on ${APP_URL} (zero-HMR mode)..."
setsid uv run --no-sync --directory "${BACKEND_DIR}" uvicorn rubato.api.app:app \
  --host 127.0.0.1 \
  --port "${RUBATO_API_PORT}" \
  --log-level warning >"${API_LOG}" 2>&1 &
API_PID=$!

# Verify health AND authenticated /api/projects handshake
API_READY=0
for _ in $(seq 1 60); do
  if ! kill -0 "${API_PID}" 2>/dev/null; then
    echo "Error: Rubato server exited prematurely:" >&2
    cat "${API_LOG}" >&2
    exit 1
  fi
  CHECK_RC=0
  python3 - "${RUBATO_API_PORT}" "${RUBATO_AUTH_TOKEN}" <<'PY' || CHECK_RC=$?
import sys, urllib.error, urllib.request
port, token = sys.argv[1], sys.argv[2]
base = f"http://127.0.0.1:{port}"
try:
    with urllib.request.urlopen(f"{base}/api/health", timeout=1) as r:
        if r.status != 200:
            sys.exit(2)
except Exception:
    sys.exit(2)

req = urllib.request.Request(
    f"{base}/api/projects",
    headers={"Authorization": f"Bearer {token}"},
)
try:
    with urllib.request.urlopen(req, timeout=1) as r:
        sys.exit(0 if r.status == 200 else 2)
except urllib.error.HTTPError as exc:
    sys.exit(3 if exc.code == 401 else 2)
except Exception:
    sys.exit(2)
PY
  if [[ "${CHECK_RC}" -eq 0 ]]; then
    API_READY=1
    break
  elif [[ "${CHECK_RC}" -eq 3 ]]; then
    echo "Error: Server on ${APP_URL} rejected RUBATO_AUTH_TOKEN (HTTP 401)." >&2
    exit 1
  fi
  sleep 0.25
done

if [[ "${API_READY}" -ne 1 ]]; then
  echo "Error: Timed out waiting for Rubato standalone server." >&2
  cat "${API_LOG}" >&2
  exit 1
fi

if [[ "${CHECK_MODE}" -eq 1 ]]; then
  python3 - "${APP_URL}" "${RUBATO_AUTH_TOKEN}" <<'PY'
import json, sys, urllib.error, urllib.request
url, token = sys.argv[1], sys.argv[2]

# 1. Root HTML serves built SPA with injected ephemeral token
with urllib.request.urlopen(f"{url}/", timeout=3) as r:
    html = r.read().decode("utf-8")
    assert "Rubato" in html, "Missing Rubato title in served HTML"
    assert f'window.__RUBATO_TOKEN__="{token}"' in html, "Missing injected __RUBATO_TOKEN__"

# 2. Protected API rejects unauthenticated requests
try:
    urllib.request.urlopen(f"{url}/api/projects", timeout=3)
    raise AssertionError("Expected 401 without token")
except urllib.error.HTTPError as exc:
    assert exc.code == 401

# 3. Protected API succeeds with injected token
req = urllib.request.Request(f"{url}/api/projects", headers={"Authorization": f"Bearer {token}"})
with urllib.request.urlopen(req, timeout=3) as r:
    projects = json.loads(r.read().decode("utf-8"))
    assert isinstance(projects, list) and len(projects) >= 1

print(f"Rubato standalone --check OK: {url} (projects={len(projects)}, zero-HMR static SPA verified)")
PY
  exit 0
fi

cat <<BANNER

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  Rubato — Play freely. Engrave faithfully. (Standalone App Mode)
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  Studio URL : ${APP_URL}
  Mode       : Single-port static bundle (zero Vite HMR reloads)
  Press Ctrl+C to stop Rubato cleanly.
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

BANNER

if [[ "${NO_BROWSER}" -eq 0 ]]; then
  if command -v vivaldi >/dev/null 2>&1; then
    vivaldi --app="${APP_URL}" --class=rubato >/dev/null 2>&1 &
  elif command -v chromium >/dev/null 2>&1; then
    chromium --app="${APP_URL}" --class=rubato >/dev/null 2>&1 &
  elif command -v google-chrome >/dev/null 2>&1; then
    google-chrome --app="${APP_URL}" --class=rubato >/dev/null 2>&1 &
  elif command -v xdg-open >/dev/null 2>&1; then
    xdg-open "${APP_URL}" >/dev/null 2>&1 &
  fi
fi

wait "${API_PID}"
