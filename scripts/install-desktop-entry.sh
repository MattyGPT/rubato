#!/usr/bin/env bash
# Install Rubato desktop launcher entry into ~/.local/share/applications/rubato.desktop
# so Rubato appears directly in the Omarchy app launcher (Super + Space -> Rubato).

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
APP_DIR="${XDG_DATA_HOME:-${HOME}/.local/share}/applications"
ICON_DIR="${XDG_DATA_HOME:-${HOME}/.local/share}/icons/hicolor/scalable/apps"
DESKTOP_FILE="${APP_DIR}/rubato.desktop"
ICON_SRC="${REPO_ROOT}/frontend/public/favicon.svg"
ICON_DST="${ICON_DIR}/rubato.svg"

mkdir -p "${APP_DIR}" "${ICON_DIR}"

if [[ -f "${ICON_SRC}" ]]; then
  cp -f "${ICON_SRC}" "${ICON_DST}"
fi

cat > "${DESKTOP_FILE}" <<EOF
[Desktop Entry]
Type=Application
Version=1.0
Name=Rubato
GenericName=Piano Transcription & Engraving Studio
Comment=Play freely. Engrave faithfully.
Exec=${REPO_ROOT}/scripts/run.sh
Path=${REPO_ROOT}
Icon=${ICON_DST}
Terminal=false
Categories=AudioVideo;Audio;Music;
Keywords=piano;sheet music;transcription;engraving;midi;musicxml;rubato;
StartupWMClass=rubato
StartupNotify=true
EOF

chmod 0644 "${DESKTOP_FILE}"

if command -v update-desktop-database >/dev/null 2>&1; then
  update-desktop-database "${APP_DIR}" >/dev/null 2>&1 || true
fi

echo "Installed Rubato desktop entry: ${DESKTOP_FILE}"
echo "Icon installed at: ${ICON_DST}"
echo "You can now launch Rubato from your app launcher (Super + Space -> Rubato)."
