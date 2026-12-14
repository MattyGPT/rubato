#!/usr/bin/env bash
# Install Rubato desktop launcher entry into ~/.local/share/applications/rubato.desktop
# so Rubato appears directly in the Omarchy app launcher (Super + Space -> Rubato).
#
# Usage:
#   ./scripts/install-desktop-entry.sh                 # Native Electron desktop app (default)
#   ./scripts/install-desktop-entry.sh --browser-mode  # Chromeless browser mode via scripts/run.sh

set -euo pipefail

BROWSER_MODE=0
for arg in "$@"; do
  case "${arg}" in
    --browser-mode)
      BROWSER_MODE=1
      ;;
    -h|--help)
      sed -n '2,8p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *)
      echo "Unknown option: ${arg}" >&2
      echo "Usage: $0 [--browser-mode]" >&2
      exit 2
      ;;
  esac
done

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
APP_DIR="${XDG_DATA_HOME:-${HOME}/.local/share}/applications"
ICON_SCALABLE_DIR="${XDG_DATA_HOME:-${HOME}/.local/share}/icons/hicolor/scalable/apps"
ICON_PNG_DIR="${XDG_DATA_HOME:-${HOME}/.local/share}/icons/hicolor/256x256/apps"
DESKTOP_FILE="${APP_DIR}/rubato.desktop"
SVG_SRC="${REPO_ROOT}/frontend/public/favicon.svg"
PNG_SRC="${REPO_ROOT}/desktop/assets/icon.png"
ICON_SVG_DST="${ICON_SCALABLE_DIR}/rubato.svg"
ICON_PNG_DST="${ICON_PNG_DIR}/rubato.png"

mkdir -p "${APP_DIR}" "${ICON_SCALABLE_DIR}" "${ICON_PNG_DIR}"

ICON_ENTRY="${ICON_SVG_DST}"
if [[ -f "${SVG_SRC}" ]]; then
  cp -f "${SVG_SRC}" "${ICON_SVG_DST}"
fi

if [[ -f "${PNG_SRC}" ]]; then
  cp -f "${PNG_SRC}" "${ICON_PNG_DST}"
  ICON_ENTRY="${ICON_PNG_DST}"
elif [[ -f "${SVG_SRC}" ]] && command -v rsvg-convert >/dev/null 2>&1; then
  rsvg-convert -w 256 -h 256 "${SVG_SRC}" -o "${ICON_PNG_DST}"
  ICON_ENTRY="${ICON_PNG_DST}"
fi

if [[ "${BROWSER_MODE}" -eq 1 ]]; then
  EXEC_CMD="${REPO_ROOT}/scripts/run.sh"
  MODE_LABEL="browser mode (scripts/run.sh)"
else
  EXEC_CMD="${REPO_ROOT}/scripts/desktop.sh %F"
  MODE_LABEL="native Electron desktop app (scripts/desktop.sh)"
fi

cat > "${DESKTOP_FILE}" <<EOF
[Desktop Entry]
Type=Application
Version=1.0
Name=Rubato
GenericName=Piano Transcription & Engraving Studio
Comment=Play freely. Engrave faithfully.
Exec=${EXEC_CMD}
Path=${REPO_ROOT}
Icon=${ICON_ENTRY}
Terminal=false
Categories=AudioVideo;Audio;Music;
Keywords=piano;sheet music;transcription;engraving;midi;musicxml;rubato;
MimeType=application/vnd.rubato.pscribe+zip;application/vnd.recordare.musicxml+xml;application/vnd.recordare.musicxml;audio/midi;audio/flac;audio/wav;audio/mpeg;
StartupWMClass=rubato
StartupNotify=true
EOF

chmod 0644 "${DESKTOP_FILE}"

if command -v update-desktop-database >/dev/null 2>&1; then
  update-desktop-database "${APP_DIR}" >/dev/null 2>&1 || true
fi

if command -v gtk-update-icon-cache >/dev/null 2>&1; then
  gtk-update-icon-cache -f -t "${XDG_DATA_HOME:-${HOME}/.local/share}/icons/hicolor" >/dev/null 2>&1 || true
fi

echo "Installed Rubato desktop entry: ${DESKTOP_FILE}"
echo "Launch mode: ${MODE_LABEL}"
echo "Icon installed at: ${ICON_ENTRY}"
echo "You can now launch Rubato from your app launcher (Super + Space -> Rubato)."
