#!/usr/bin/env bash
# Rubato — Turnkey Local Studio Launcher
# Boots the authenticated Python 3.12 FastAPI backend and Vite React 19 Studio UI.
# Usage:
#   ./scripts/dev.sh           # Interactive local studio (Ctrl+C shuts down both cleanly)
#   ./scripts/dev.sh --check   # Automated smoke check: boot, verify health+auth+UI, exit 0

set -euo pipefail

export PATH="${HOME}/.local/bin:${PATH}"

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BACKEND_DIR="${REPO_ROOT}/backend"
FRONTEND_DIR="${REPO_ROOT}/frontend"

CHECK_MODE=0
if [[ "${1:-}" == "--check" ]]; then
  CHECK_MODE=1
fi

pick_free_port() {
  python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1]); s.close()'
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

RUBATO_AUTH_TOKEN="${RUBATO_AUTH_TOKEN:-$(python3 -c 'import secrets; print(secrets.token_urlsafe(32))')}"
export RUBATO_AUTH_TOKEN
if [[ -n "${RUBATO_DATA_DIR:-}" ]]; then
  export RUBATO_DATA_DIR
fi

API_LOG="$(mktemp -t rubato-api-XXXXXX.log)"
UI_LOG="$(mktemp -t rubato-ui-XXXXXX.log)"
API_PID=""
UI_PID=""

cleanup() {
  local exit_code=$?
  trap - EXIT INT TERM
  if [[ -n "${UI_PID}" ]] && kill -0 "${UI_PID}" 2>/dev/null; then
    kill -TERM -- "-${UI_PID}" 2>/dev/null || kill -TERM "${UI_PID}" 2>/dev/null || true
    wait "${UI_PID}" 2>/dev/null || true
  fi
  if [[ -n "${API_PID}" ]] && kill -0 "${API_PID}" 2>/dev/null; then
    kill -TERM -- "-${API_PID}" 2>/dev/null || kill -TERM "${API_PID}" 2>/dev/null || true
    wait "${API_PID}" 2>/dev/null || true
  fi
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
setsid uv run --directory "${BACKEND_DIR}" uvicorn rubato.api.app:app \
  --host 127.0.0.1 \
  --port "${RUBATO_API_PORT}" \
  --log-level warning >"${API_LOG}" 2>&1 &
API_PID=$!

# Wait for backend health check
API_READY=0
for _ in $(seq 1 60); do
  if ! kill -0 "${API_PID}" 2>/dev/null; then
    echo "Error: Rubato backend exited prematurely:" >&2
    cat "${API_LOG}" >&2
    exit 1
  fi
  if python3 -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:${RUBATO_API_PORT}/api/health', timeout=1)" >/dev/null 2>&1; then
    API_READY=1
    break
  fi
  sleep 0.25
done

if [[ "${API_READY}" -ne 1 ]]; then
  echo "Error: Timed out waiting for Rubato backend health check." >&2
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

with urllib.request.urlopen(f"{ui}/", timeout=3) as r:
    html = r.read().decode()
    assert "Rubato" in html

print(f"Rubato --check OK: API={api} (routers={len(info['mountedRouters'])}) UI={ui}")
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
