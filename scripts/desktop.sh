#!/usr/bin/env bash
# Rubato — Native Electron Desktop App Launcher
#
# Launches the compiled native desktop shell (zero localhost URL, zero Vite HMR,
# invisible Python 3.12 backend sidecar, native OS menus/dialogs/PDF export,
# and clean Wayland/Hyprland + X11 support).
#
# Usage:
#   ./scripts/desktop.sh [file]            # Launch Rubato desktop app (optionally opening a file)
#   ./scripts/desktop.sh --rebuild         # Rebuild frontend/dist and desktop/dist before launching
#   ./scripts/desktop.sh --smoke-test      # Automated end-to-end smoke check (exits 0 on success)
#   ./scripts/desktop.sh --check           # Alias for --smoke-test
#   ./scripts/desktop.sh --no-sandbox      # Pass --no-sandbox to Electron (useful in restricted containers)

set -euo pipefail

export PATH="${HOME}/.local/bin:${PATH}"

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
FRONTEND_DIR="${REPO_ROOT}/frontend"
DESKTOP_DIR="${REPO_ROOT}/desktop"
FRONTEND_DIST_INDEX="${FRONTEND_DIR}/dist/index.html"
DESKTOP_MAIN_JS="${DESKTOP_DIR}/dist/main.js"
DESKTOP_PRELOAD_JS="${DESKTOP_DIR}/dist/preload.js"
ELECTRON_BIN="${DESKTOP_DIR}/node_modules/.bin/electron"
TSC_BIN="${DESKTOP_DIR}/node_modules/.bin/tsc"

FORCE_REBUILD=0
SMOKE_TEST=0
NO_SANDBOX="${RUBATO_ELECTRON_NO_SANDBOX:-0}"
DISABLE_GPU_COMPOSITING="${RUBATO_ELECTRON_DISABLE_GPU_COMPOSITING:-auto}"
PASSTHROUGH_ARGS=()

for arg in "$@"; do
  case "${arg}" in
    --rebuild)
      FORCE_REBUILD=1
      ;;
    --smoke-test|--check)
      SMOKE_TEST=1
      ;;
    --no-sandbox)
      NO_SANDBOX=1
      ;;
    --disable-gpu-compositing)
      DISABLE_GPU_COMPOSITING=1
      ;;
    -h|--help)
      sed -n '2,15p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *)
      PASSTHROUGH_ARGS+=("${arg}")
      ;;
  esac
done

if [[ ! -x "${ELECTRON_BIN}" ]]; then
  echo "Error: Electron is not installed in ${DESKTOP_DIR}." >&2
  echo "Run: pnpm --dir \"${DESKTOP_DIR}\" install" >&2
  exit 1
fi

if ! command -v uv >/dev/null 2>&1; then
  echo "Error: 'uv' was not found on PATH (required for Python 3.12 backend sidecar)." >&2
  exit 1
fi

# 1. Ensure compiled frontend/dist exists and is up to date
NEEDS_FRONTEND_BUILD=0
if [[ "${FORCE_REBUILD}" -eq 1 || ! -f "${FRONTEND_DIST_INDEX}" ]]; then
  NEEDS_FRONTEND_BUILD=1
elif [[ "${FRONTEND_DIR}/index.html" -nt "${FRONTEND_DIST_INDEX}" || "${FRONTEND_DIR}/package.json" -nt "${FRONTEND_DIST_INDEX}" ]]; then
  NEEDS_FRONTEND_BUILD=1
elif find "${FRONTEND_DIR}/src" -type f -newer "${FRONTEND_DIST_INDEX}" -print -quit | grep -q .; then
  NEEDS_FRONTEND_BUILD=1
fi

if [[ "${NEEDS_FRONTEND_BUILD}" -eq 1 ]]; then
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

# 2. Ensure compiled desktop/dist exists and is up to date
NEEDS_DESKTOP_BUILD=0
if [[ "${FORCE_REBUILD}" -eq 1 || ! -f "${DESKTOP_MAIN_JS}" || ! -f "${DESKTOP_PRELOAD_JS}" ]]; then
  NEEDS_DESKTOP_BUILD=1
elif [[ "${DESKTOP_DIR}/src/main.ts" -nt "${DESKTOP_MAIN_JS}" || "${DESKTOP_DIR}/src/preload.ts" -nt "${DESKTOP_PRELOAD_JS}" ]]; then
  NEEDS_DESKTOP_BUILD=1
fi

if [[ "${NEEDS_DESKTOP_BUILD}" -eq 1 ]]; then
  echo "Building Rubato desktop shell (${DESKTOP_DIR}/dist)..."
  if [[ -x "${TSC_BIN}" ]]; then
    "${TSC_BIN}" -p "${DESKTOP_DIR}/tsconfig.json"
  elif command -v pnpm >/dev/null 2>&1; then
    pnpm --dir "${DESKTOP_DIR}" run build
  else
    echo "Error: desktop/dist needs compilation and neither tsc nor pnpm was found." >&2
    exit 1
  fi
fi

# 3. Assemble Electron flags (Wayland/Hyprland + X11 auto-detection)
ELECTRON_FLAGS=()

if [[ "${SMOKE_TEST}" -eq 1 ]]; then
  export RUBATO_DESKTOP_SMOKE=1
  if [[ -z "${WAYLAND_DISPLAY:-}" && -z "${DISPLAY:-}" ]]; then
    ELECTRON_FLAGS+=(--ozone-platform=headless --disable-gpu)
  else
    ELECTRON_FLAGS+=(--ozone-platform-hint=auto)
  fi
  ELECTRON_FLAGS+=(--disable-dev-shm-usage)
else
  ELECTRON_FLAGS+=(--ozone-platform-hint=auto)
fi

if [[ "$(uname -s)" == "Linux" ]]; then
  ELECTRON_FLAGS+=(--class=rubato)
  if [[ "${DISABLE_GPU_COMPOSITING}" == "auto" && -n "${WAYLAND_DISPLAY:-}" && -e /dev/nvidia0 ]]; then
    DISABLE_GPU_COMPOSITING=1
  fi
fi

if [[ "${DISABLE_GPU_COMPOSITING}" == "1" ]]; then
  ELECTRON_FLAGS+=(--disable-gpu-compositing)
fi

if [[ "${NO_SANDBOX}" == "1" ]]; then
  ELECTRON_FLAGS+=(--no-sandbox)
fi

APP_ARGS=()
if [[ "${SMOKE_TEST}" -eq 1 ]]; then
  APP_ARGS+=(--smoke-test)
fi
if [[ ${#PASSTHROUGH_ARGS[@]} -gt 0 ]]; then
  APP_ARGS+=("${PASSTHROUGH_ARGS[@]}")
fi

exec "${ELECTRON_BIN}" "${ELECTRON_FLAGS[@]}" "${DESKTOP_DIR}" "${APP_ARGS[@]}"
