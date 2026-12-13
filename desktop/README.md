# Rubato Desktop Shell (`desktop/`)

Thin **Electron** desktop wrapper (Milestone `M6`) hosting the local-first Rubato Studio UI and supervising the authenticated Python 3.12 FastAPI audio/ML sidecar.

## Why Electron (Blink/Chromium)
Rubato relies on deterministic Chromium `AudioWorklet` timing (`SpessaSynth` + WSOLA time-stretching locked to one `AudioContext` master clock) and crisp SVG/Canvas rendering across Linux (PipeWire/ALSA), macOS (CoreAudio), and Windows (WASAPI). Wrapping the React/Vite app in a thin context-isolated Electron shell avoids Linux WebKitGTK `AudioWorklet` and GStreamer inconsistencies while keeping desktop-specific APIs strictly behind `window.__RUBATO_BRIDGE__`.

## `PlatformBridge` Contract (`window.__RUBATO_BRIDGE__`)
Exposed safely via `desktop/src/preload.ts` (`contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`):
- `isDesktop()` — `true` inside Electron
- `getBridgeInfo()` / `getApiBaseUrl()` / `getAuthToken()` — loopback sidecar URL + per-launch 256-bit ephemeral Bearer token
- `openFileDialog(opts)` / `saveFileDialog(opts)` — native OS file pickers
- `printToPdf(opts)` — native Chromium `webContents.printToPDF()` parity fallback (full Unicode shaping for CJK/Cyrillic/Arabic titles & lyrics)
- `onOpenExternalFile(cb)` — handles OS `.pscribe`, `.musicxml`, `.mxl`, and `.mid` file-association double-clicks

## Development & Packaging
```bash
# 1. Build the frontend production bundle
cd frontend && pnpm build

# 2. Install desktop dependencies & run Electron locally
cd ../desktop
pnpm install
pnpm dev

# 3. Package cross-platform installers
pnpm package:linux   # Linux AppImage
pnpm package:mac     # macOS Universal DMG
pnpm package:win     # Windows NSIS installer
```

To attach Electron to a running Vite HMR server during UI development:
```bash
RUBATO_DEV_UI_URL=http://127.0.0.1:5173 pnpm dev
```
