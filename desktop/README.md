# Rubato Desktop Application (`desktop/`)

Native **Electron** desktop application for **Rubato** (*"Play freely. Engrave faithfully."*) across Linux (Omarchy/Hyprland Wayland + X11), macOS, and Windows.

## Architecture
- **Zero localhost URL & zero Vite HMR:** The Electron main process (`desktop/src/main.ts`) spawns the Python 3.12 FastAPI sidecar invisibly on a random free loopback port (`127.0.0.1`) with an ephemeral 256-bit `RUBATO_AUTH_TOKEN` and `RUBATO_SERVE_STATIC=1`, serving the compiled `frontend/dist/` bundle directly.
- **Deterministic Audio & Engraving:** Blink/Chromium provides consistent `AudioWorklet` timing (`SpessaSynth` + WSOLA time-stretching locked to one `AudioContext` master clock) and crisp Verovio SMuFL SVG/Canvas engraving across PipeWire/ALSA, CoreAudio, and WASAPI.
- **Process-Group Supervision:** Polls both `/api/health` and authenticated `/api/projects` before showing the window, and terminates the entire sidecar process group (`uv` + `uvicorn`) cleanly on quit, `SIGINT`, or `SIGTERM`.
- **Single-Instance Lock & File Associations:** Second invocations focus & restore the active window and forward `.pscribe`, `.musicxml`, `.mxl`, `.mid`, `.midi`, `.flac`, `.wav`, and `.mp3` paths via `rubato:open-file`.

## `PlatformBridge` Contract (`window.__RUBATO_BRIDGE__`)
Exposed safely via `desktop/src/preload.ts` (`contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`):
- `isDesktop: true`, `platform` — synchronous desktop detection and OS platform
- `getApiBaseUrl()` / `getAuthToken()` / `getBridgeInfo()` — loopback sidecar URL + ephemeral 256-bit Bearer token (loaded synchronously before first React render)
- `printToPDF(opts?)` — native Chromium `webContents.printToPDF()` + native OS Save dialog with atomic write
- `saveBinaryFile({ defaultFilename, filters, base64Data })` — native OS Save dialog with atomic write
- `openFileDialog({ filters })` — native OS Open dialog returning `{ path, filename, base64Data }`
- `onMenuAction(cb)` — subscribes to native OS menu actions (`new-song`, `save`, `snapshots`, `export-pdf`, `toggle-roll`, `toggle-play`, `record`, `flip-ab`, `shortcuts`), returning an unsubscribe function
- `onOpenFile(cb)` — subscribes to OS file-open / single-instance forwarded files, returning an unsubscribe function

## Quick Start
```bash
# Launch the native desktop app (auto-builds frontend/dist and desktop/dist if needed)
./scripts/desktop.sh

# Force clean rebuild of frontend + desktop before launching
./scripts/desktop.sh --rebuild

# Run automated end-to-end desktop smoke test (sidecar auth + Electron + PlatformBridge + PDF)
./scripts/desktop.sh --smoke-test

# Install Omarchy/Linux app launcher entry (Super + Space -> Rubato)
./scripts/install-desktop-entry.sh
```

## Packaging
```bash
pnpm --dir frontend build
pnpm --dir desktop install
pnpm --dir desktop run build
pnpm --dir desktop run package:linux   # Linux AppImage
pnpm --dir desktop run package:mac     # macOS DMG
pnpm --dir desktop run package:win     # Windows NSIS installer
```

To attach Electron to a running Vite HMR server during UI development:
```bash
RUBATO_DEV_UI_URL=http://127.0.0.1:5173 pnpm --dir desktop run dev
```
