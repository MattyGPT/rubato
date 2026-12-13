#!/usr/bin/env bash
# Rubato — Turnkey Local Studio Launcher
# Boots the authenticated Python 3.12 FastAPI backend and Vite React 19 Studio UI.
# Usage:
#   ./scripts/dev.sh                  # Interactive local studio (Ctrl+C shuts down both cleanly)
#   RUBATO_AUTO_PORT=1 ./scripts/dev.sh  # Automatically pick free ports if 8765/5173 are busy
#   ./scripts/dev.sh --check          # Automated smoke check: boot, verify health+auth+UI, exit 0

set -euo pipefail

export PATH="${HOME}/.local/bin:${PATH}"

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BACKEND_DIR="${REPO_ROOT}/backend"
FRONTEND_DIR="${REPO_ROOT}/frontend"

CHECK_MODE=0
if [[ "${1:-}" == "--check" ]]; then
  CHECK_MODE=1
fi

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

ensure_port_available() {
  local label="$1"
  local var_name="$2"
  local port="${!var_name}"
  if port_in_use "${port}"; then
    if [[ "${RUBATO_AUTO_PORT}" == "1" ]]; then
      local new_port
      new_port="$(pick_free_port)"
      echo "Notice: ${label} port ${port} is already in use; RUBATO_AUTO_PORT=1 selected free port ${new_port}." >&2
      printf -v "${var_name}" '%s' "${new_port}"
      return 0
    fi
    local owner
    owner="$(describe_port_owner "${port}")"
    echo "Error: ${label} port 127.0.0.1:${port} is already in use (possible stale Rubato/uvicorn/vite process)." >&2
    if [[ -n "${owner}" ]]; then
      echo "Listening process:" >&2
      echo "${owner}" >&2
    fi
    echo "Stop the existing process first, or run with RUBATO_AUTO_PORT=1 ./scripts/dev.sh (or ${var_name}=<free_port>)." >&2
    exit 1
  fi
}

if [[ "${CHECK_MODE}" -eq 1 ]]; then
  RUBATO_API_PORT="${RUBATO_API_PORT:-$(pick_free_port)}"
  RUBATO_UI_PORT="${RUBATO_UI_PORT:-$(pick_free_port)}"
  RUBATO_DATA_DIR="${RUBATO_DATA_DIR:-$(mktemp -d -t rubato-check-XXXXXX)}"
  CLEANUP_DATA_DIR=1
else
  RUBATO_API_PORT="${RUBATO_API_PORT:-8765}"
  RUBATO_UI_PORT="${RUBATO_UI_PORT:-5173}"
  CLEANUP_DATA_DIR=0
fi

ensure_port_available "Rubato API" RUBATO_API_PORT
ensure_port_available "Rubato Studio UI" RUBATO_UI_PORT

RUBATO_AUTH_TOKEN="${RUBATO_AUTH_TOKEN:-$(python3 -c 'import secrets; print(secrets.token_urlsafe(32))')}"
export RUBATO_AUTH_TOKEN
if [[ -n "${RUBATO_DATA_DIR:-}" ]]; then
  export RUBATO_DATA_DIR
fi

API_LOG="$(mktemp -t rubato-api-XXXXXX.log)"
UI_LOG="$(mktemp -t rubato-ui-XXXXXX.log)"
API_PID=""
UI_PID=""

terminate_group() {
  local pid="$1"
  if [[ -z "${pid}" ]] || ! kill -0 "${pid}" 2>/dev/null; then
    return 0
  fi
  kill -TERM -- "-${pid}" 2>/dev/null || kill -TERM "${pid}" 2>/dev/null || true
  for _ in $(seq 1 20); do
    if ! kill -0 "${pid}" 2>/dev/null; then
      wait "${pid}" 2>/dev/null || true
      return 0
    fi
    sleep 0.1
  done
  kill -KILL -- "-${pid}" 2>/dev/null || kill -KILL "${pid}" 2>/dev/null || true
  wait "${pid}" 2>/dev/null || true
}

cleanup() {
  local exit_code=$?
  trap - EXIT INT TERM
  terminate_group "${UI_PID}"
  terminate_group "${API_PID}"
  rm -f "${API_LOG}" "${UI_LOG}"
  if [[ "${CLEANUP_DATA_DIR}" -eq 1 && -n "${RUBATO_DATA_DIR:-}" && -d "${RUBATO_DATA_DIR}" ]]; then
    rm -rf "${RUBATO_DATA_DIR}"
  fi
  exit "${exit_code}"
}
trap cleanup EXIT INT TERM

if ! command -v uv >/dev/null 2>&1; then
  echo "Error: 'uv' not found on PATH. Install uv first (https://docs.astral.sh/uv/)." >&2
  exit 1
fi

VITE_BIN="${FRONTEND_DIR}/node_modules/.bin/vite"
if [[ -x "${VITE_BIN}" ]]; then
  VITE_CMD=("${VITE_BIN}")
elif command -v pnpm >/dev/null 2>&1; then
  VITE_CMD=(pnpm --dir "${FRONTEND_DIR}" exec vite)
else
  echo "Error: neither '${VITE_BIN}' nor 'pnpm' found. Run 'cd frontend && pnpm install' first." >&2
  exit 1
fi

echo "Starting Rubato backend on http://127.0.0.1:${RUBATO_API_PORT} ..."
setsid uv run --no-sync --directory "${BACKEND_DIR}" uvicorn rubato.api.app:app \
  --host 127.0.0.1 \
  --port "${RUBATO_API_PORT}" \
  --log-level warning >"${API_LOG}" 2>&1 &
API_PID=$!

# Wait for backend health AND authenticated /api/projects check (verifies matching token!)
API_READY=0
for _ in $(seq 1 60); do
  if ! kill -0 "${API_PID}" 2>/dev/null; then
    echo "Error: Rubato backend exited prematurely:" >&2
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
        if r.status == 200:
            sys.exit(0)
        sys.exit(2)
except urllib.error.HTTPError as exc:
    if exc.code == 401:
        sys.exit(3)
    sys.exit(2)
except Exception:
    sys.exit(2)
PY
  if [[ "${CHECK_RC}" -eq 0 ]]; then
    API_READY=1
    break
  elif [[ "${CHECK_RC}" -eq 3 ]]; then
    echo "Error: Backend on 127.0.0.1:${RUBATO_API_PORT} rejected this session's RUBATO_AUTH_TOKEN (HTTP 401)." >&2
    echo "Another stale uvicorn process may be listening on port ${RUBATO_API_PORT}." >&2
    exit 1
  fi
  sleep 0.25
done

if [[ "${API_READY}" -ne 1 ]]; then
  echo "Error: Timed out waiting for Rubato backend authenticated health check." >&2
  cat "${API_LOG}" >&2
  exit 1
fi

echo "Starting Rubato Studio UI on http://localhost:${RUBATO_UI_PORT} ..."
(
  cd "${FRONTEND_DIR}"
  exec env \
    VITE_API_TARGET="http://127.0.0.1:${RUBATO_API_PORT}" \
    VITE_RUBATO_TOKEN="${RUBATO_AUTH_TOKEN}" \
    setsid "${VITE_CMD[@]}" \
      --host 127.0.0.1 \
      --port "${RUBATO_UI_PORT}" \
      --strictPort
) >"${UI_LOG}" 2>&1 &
UI_PID=$!

# Wait for Vite dev server
UI_READY=0
for _ in $(seq 1 60); do
  if ! kill -0 "${UI_PID}" 2>/dev/null; then
    echo "Error: Rubato Vite dev server exited prematurely:" >&2
    cat "${UI_LOG}" >&2
    exit 1
  fi
  if python3 -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:${RUBATO_UI_PORT}/', timeout=1)" >/dev/null 2>&1; then
    UI_READY=1
    break
  fi
  sleep 0.25
done

if [[ "${UI_READY}" -ne 1 ]]; then
  echo "Error: Timed out waiting for Rubato Vite UI." >&2
  cat "${UI_LOG}" >&2
  exit 1
fi

if [[ "${CHECK_MODE}" -eq 1 ]]; then
  python3 - <<PY
import json, urllib.request
api = "http://127.0.0.1:${RUBATO_API_PORT}"
ui = "http://127.0.0.1:${RUBATO_UI_PORT}"
token = "${RUBATO_AUTH_TOKEN}"

with urllib.request.urlopen(f"{api}/api/health", timeout=3) as r:
    health = json.loads(r.read().decode())
    assert health["status"] == "ok" and health["app"] == "Rubato", health

req = urllib.request.Request(f"{api}/api/system/info", headers={"Authorization": f"Bearer {token}"})
with urllib.request.urlopen(req, timeout=3) as r:
    info = json.loads(r.read().decode())
    assert info["authEnabled"] is True
    assert "rubato.export.router" in info["mountedRouters"]

req_p = urllib.request.Request(f"{api}/api/projects", headers={"Authorization": f"Bearer {token}"})
with urllib.request.urlopen(req_p, timeout=3) as r:
    projects = json.loads(r.read().decode())
    assert isinstance(projects, list) and len(projects) >= 1

with urllib.request.urlopen(f"{ui}/", timeout=3) as r:
    html = r.read().decode()
    assert "Rubato" in html

print(f"Rubato --check OK: API={api} (routers={len(info['mountedRouters'])}, projects={len(projects)}) UI={ui}")
PY
  exit 0
fi

cat <<BANNER

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  Rubato — Play freely. Engrave faithfully.
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  Studio UI : http://localhost:${RUBATO_UI_PORT}
  Local API : http://127.0.0.1:${RUBATO_API_PORT}
  Auth      : Ephemeral Bearer Token (auto-wired to Vite UI)
  Press Ctrl+C to stop both backend and frontend cleanly.
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

BANNER

wait "${API_PID}" "${UI_PID}"
