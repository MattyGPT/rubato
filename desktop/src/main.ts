/**
 * Rubato Desktop Application — Electron Main Process
 *
 * Play freely. Engrave faithfully.
 *
 * Responsibilities:
 *  1. Single-instance lock (`app.requestSingleInstanceLock()`): focuses & restores
 *     existing window and forwards supported file arguments (`.pscribe`, `.musicxml`,
 *     `.mxl`, `.mid`, `.midi`, `.flac`, `.wav`, `.mp3`) via `rubato:open-file`.
 *  2. Invisible Python 3.12 FastAPI sidecar supervisor: allocates a free loopback
 *     port on `127.0.0.1`, generates a 256-bit `RUBATO_AUTH_TOKEN`, serves compiled
 *     `frontend/dist/` directly (`RUBATO_SERVE_STATIC=1`, zero Vite HMR), polls BOTH
 *     `/api/health` and authenticated `/api/projects`, and cleanly tears down the
 *     entire sidecar process group on quit/SIGINT/SIGTERM.
 *  3. Native OS menus (File, Edit, View, Transport, Help) forwarding studio actions
 *     via `rubato:menu-action`, native OS Open/Save dialogs with atomic writes, and
 *     native Chromium `webContents.printToPDF()` + Save dialog export.
 *  4. Clean Wayland/Hyprland, X11, macOS, and Windows support + automated
 *     `--smoke-test` (`RUBATO_DESKTOP_SMOKE=1`) verification mode.
 */

import { ChildProcess, execFile, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import fsSync from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";

import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  type MenuItemConstructorOptions,
  nativeImage,
  session,
  shell,
} from "electron";

import type {
  BridgeInfo,
  OpenFilePayload,
  PrinterInfo,
  PrintPdfDocumentOptions,
  PrintPdfDocumentResult,
  PrintToPdfOptions,
  PrintToPdfResult,
  RubatoMenuAction,
  SaveBinaryFileOptions,
  SaveBinaryFileResult,
} from "./preload";

const APP_DISPLAY_NAME = "Rubato";
const WINDOW_TITLE = "Rubato — Play freely. Engrave faithfully.";
const SUPPORTED_OPEN_EXT_RE = /\.(pscribe|musicxml|mxl|mid|midi|flac|wav|mp3)$/i;
const MAX_INLINE_OPEN_BYTES = 256 * 1024 * 1024; // 256 MiB safety cap

const IS_SMOKE_TEST =
  process.argv.includes("--smoke-test") ||
  process.env.RUBATO_DESKTOP_SMOKE === "1" ||
  process.env.RUBATO_DESKTOP_SMOKE?.toLowerCase() === "true";

app.setName(APP_DISPLAY_NAME);
if (process.platform === "linux") {
  // Align desktop integration with rubato.desktop (StartupWMClass=rubato)
  const linuxApp = app as typeof app & { setDesktopName?: (name: string) => void };
  if (typeof linuxApp.setDesktopName === "function") {
    linuxApp.setDesktopName("rubato.desktop");
  }
}

if (IS_SMOKE_TEST) {
  process.on("uncaughtException", (err) => {
    process.stderr.write(`[rubato-desktop] Uncaught exception in smoke test:\n${err.stack || err.message}\n`);
    stopBackendSidecarSync();
    cleanupSmokeTempDirs();
    process.exit(1);
  });
  process.on("unhandledRejection", (reason) => {
    process.stderr.write(`[rubato-desktop] Unhandled rejection in smoke test:\n${String(reason)}\n`);
    stopBackendSidecarSync();
    cleanupSmokeTempDirs();
    process.exit(1);
  });
}

let smokeTempRoot: string | null = null;
let smokeDataDir: string | null = null;

if (IS_SMOKE_TEST) {
  // Keep automated smoke tests completely isolated from a user's running instance
  // and from their ~/.local/share/rubato project library.
  smokeTempRoot = fsSync.mkdtempSync(path.join(os.tmpdir(), "rubato-desktop-smoke-"));
  app.setPath("userData", path.join(smokeTempRoot, "user-data"));
  if (!process.env.RUBATO_DATA_DIR) {
    smokeDataDir = path.join(smokeTempRoot, "data");
    fsSync.mkdirSync(smokeDataDir, { recursive: true });
  }
}

interface SidecarState {
  port: number;
  baseUrl: string;
  authToken: string;
  process: ChildProcess | null;
  exited: boolean;
  exitCode: number | null;
  exitSignal: NodeJS.Signals | null;
  recentLogs: string[];
}

const sidecar: SidecarState = {
  port: 0,
  baseUrl: "",
  authToken: "",
  process: null,
  exited: false,
  exitCode: null,
  exitSignal: null,
  recentLogs: [],
};

let mainWindow: BrowserWindow | null = null;
let rendererReady = false;
const pendingOpenFiles: string[] = [];
let shuttingDown = false;
let isReloading = false;

function getFileMtimeMs(filePath: string): number {
  try {
    return fsSync.statSync(filePath).mtimeMs;
  } catch {
    return 0;
  }
}

const startupMainMtimeMs = getFileMtimeMs(path.join(__dirname, "main.js"));
const startupPreloadMtimeMs = getFileMtimeMs(path.join(__dirname, "preload.js"));

function appendSidecarLog(chunk: string): void {
  const lines = chunk.split(/\r?\n/).filter((line) => line.trim().length > 0);
  for (const line of lines) {
    sidecar.recentLogs.push(line);
    if (sidecar.recentLogs.length > 80) {
      sidecar.recentLogs.shift();
    }
  }
}

function findFreeLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        server.close();
        reject(new Error("Failed to allocate free loopback port"));
        return;
      }
      const { port } = addr;
      server.close(() => resolve(port));
    });
  });
}

function httpGetJsonStatus(
  url: string,
  headers: Record<string, string> = {},
  timeoutMs = 1500,
): Promise<{ statusCode: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => {
        resolve({
          statusCode: res.statusCode ?? 0,
          body: Buffer.concat(chunks).toString("utf-8"),
        });
      });
    });
    req.on("error", reject);
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`HTTP timeout for ${url}`));
    });
  });
}

async function pollSidecarReady(
  baseUrl: string,
  authToken: string,
  timeoutMs = 25_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;

  while (Date.now() <= deadline) {
    if (sidecar.exited) {
      const tail = sidecar.recentLogs.slice(-12).join("\n");
      throw new Error(
        `Rubato Python sidecar exited prematurely (code=${sidecar.exitCode}, signal=${sidecar.exitSignal}).\n${tail}`,
      );
    }

    try {
      const health = await httpGetJsonStatus(`${baseUrl}/api/health`);
      if (health.statusCode === 200) {
        const projects = await httpGetJsonStatus(`${baseUrl}/api/projects`, {
          Authorization: `Bearer ${authToken}`,
        });
        if (projects.statusCode === 200) {
          return;
        }
        if (projects.statusCode === 401) {
          throw new Error(
            `Rubato sidecar at ${baseUrl} rejected ephemeral RUBATO_AUTH_TOKEN (HTTP 401).`,
          );
        }
      }
    } catch (err) {
      if (err instanceof Error && err.message.includes("HTTP 401")) {
        throw err;
      }
    }

    await new Promise((r) => setTimeout(r, 200));
  }

  const tail = sidecar.recentLogs.slice(-12).join("\n");
  throw new Error(
    `Timed out waiting for Rubato sidecar health + authenticated /api/projects at ${baseUrl}.\n${tail}`,
  );
}

function resolveBackendDir(): string {
  if (app.isPackaged) {
    return path.join(process.resourcesPath, "backend");
  }
  return path.resolve(__dirname, "..", "..", "backend");
}

function resolveFrontendDistDir(): string {
  if (process.env.RUBATO_FRONTEND_DIST) {
    return path.resolve(process.env.RUBATO_FRONTEND_DIST);
  }
  if (app.isPackaged) {
    return path.join(app.getAppPath(), "frontend", "dist");
  }
  return path.resolve(__dirname, "..", "..", "frontend", "dist");
}

function resolveAppIconPath(): string | undefined {
  const candidates = app.isPackaged
    ? [
        path.join(app.getAppPath(), "assets", "icon.png"),
        path.join(process.resourcesPath, "icon.png"),
        path.join(app.getAppPath(), "frontend", "dist", "favicon.svg"),
      ]
    : [
        path.resolve(__dirname, "..", "assets", "icon.png"),
        path.resolve(__dirname, "..", "..", "frontend", "public", "favicon.svg"),
        path.resolve(__dirname, "..", "..", "frontend", "dist", "favicon.svg"),
      ];

  for (const candidate of candidates) {
    if (fsSync.existsSync(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

function resolveUvBinary(): string {
  if (process.env.RUBATO_UV_BIN) {
    return process.env.RUBATO_UV_BIN;
  }
  const homeLocalUv = path.join(os.homedir(), ".local", "bin", "uv");
  if (fsSync.existsSync(homeLocalUv)) {
    return homeLocalUv;
  }
  return "uv";
}

async function startBackendSidecar(): Promise<void> {
  const port = await findFreeLoopbackPort();
  const token = crypto.randomBytes(32).toString("base64url");
  const backendDir = resolveBackendDir();
  const frontendDistDir = resolveFrontendDistDir();

  const indexHtml = path.join(frontendDistDir, "index.html");
  if (!process.env.RUBATO_DEV_UI_URL && !fsSync.existsSync(indexHtml)) {
    throw new Error(
      `Compiled frontend bundle missing at ${indexHtml}. Run 'pnpm --dir frontend build' or './scripts/desktop.sh --rebuild'.`,
    );
  }

  const baseUrl = `http://127.0.0.1:${port}`;
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: `${path.join(os.homedir(), ".local", "bin")}${path.delimiter}${process.env.PATH ?? ""}`,
    RUBATO_AUTH_TOKEN: token,
    RUBATO_HOST: "127.0.0.1",
    RUBATO_PORT: String(port),
    RUBATO_SERVE_STATIC: "1",
    RUBATO_FRONTEND_DIST: frontendDistDir,
    RUBATO_CORS_ORIGINS: `${baseUrl},http://localhost:${port},http://localhost:5173,http://127.0.0.1:5173`,
  };

  if (smokeDataDir) {
    env.RUBATO_DATA_DIR = smokeDataDir;
  }

  const uvBin = resolveUvBinary();
  const args = [
    "run",
    "--no-sync",
    "--directory",
    backendDir,
    "uvicorn",
    "rubato.api.app:app",
    "--host",
    "127.0.0.1",
    "--port",
    String(port),
    "--log-level",
    "warning",
  ];

  sidecar.port = port;
  sidecar.baseUrl = baseUrl;
  sidecar.authToken = token;
  sidecar.exited = false;
  sidecar.exitCode = null;
  sidecar.exitSignal = null;
  sidecar.recentLogs = [];

  const child = spawn(uvBin, args, {
    env,
    detached: process.platform !== "win32",
    stdio: ["ignore", "pipe", "pipe"],
  });

  child.stdout?.on("data", (chunk: Buffer) => {
    appendSidecarLog(chunk.toString("utf-8"));
  });

  child.stderr?.on("data", (chunk: Buffer) => {
    const text = chunk.toString("utf-8");
    appendSidecarLog(text);
    if (!IS_SMOKE_TEST) {
      process.stderr.write(`[rubato-sidecar] ${text}`);
    }
  });

  child.on("error", (err) => {
    appendSidecarLog(`spawn error: ${err.message}`);
    sidecar.exited = true;
  });

  child.on("exit", (code, signal) => {
    sidecar.exited = true;
    sidecar.exitCode = code;
    sidecar.exitSignal = signal;
  });

  sidecar.process = child;
  await pollSidecarReady(baseUrl, token);
}

function sendProcessGroupSignal(pid: number, signal: NodeJS.Signals): void {
  if (process.platform !== "win32") {
    try {
      // Negative PID signals the entire detached process group (uv + python/uvicorn)
      process.kill(-pid, signal);
      return;
    } catch {
      // Fall through to direct PID signal if process group already gone
    }
  }
  try {
    process.kill(pid, signal);
  } catch {
    // Already exited
  }
}

function stopBackendSidecarSync(): void {
  const child = sidecar.process;
  if (!child) return;
  sidecar.process = null;
  const pid = child.pid;
  if (!pid || sidecar.exited) return;

  sendProcessGroupSignal(pid, "SIGTERM");
  const timer = setTimeout(() => {
    if (!sidecar.exited) {
      sendProcessGroupSignal(pid, "SIGKILL");
    }
  }, 2500);
  timer.unref();
}

async function stopBackendSidecarAndWait(): Promise<void> {
  const child = sidecar.process;
  if (!child) return;
  sidecar.process = null;
  const pid = child.pid;
  if (!pid || sidecar.exited) return;

  await new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      resolve();
    };

    child.once("exit", finish);
    sendProcessGroupSignal(pid, "SIGTERM");

    const killTimer = setTimeout(() => {
      if (!sidecar.exited) {
        sendProcessGroupSignal(pid, "SIGKILL");
      }
      setTimeout(finish, 300).unref();
    }, 2500);
    killTimer.unref();
  });
}

function resolveDesktopDir(): string {
  return path.resolve(__dirname, "..");
}

function resolveFrontendDir(): string {
  return path.resolve(__dirname, "..", "..", "frontend");
}

function findNewestMtimeMsSync(targetPath: string): number {
  let newest = 0;
  const stack: string[] = [targetPath];

  while (stack.length > 0) {
    const current = stack.pop()!;
    let entries: fsSync.Dirent[];
    try {
      entries = fsSync.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.name === "node_modules" || entry.name === "dist" || entry.name === ".git") {
        continue;
      }
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(fullPath);
      } else if (entry.isFile()) {
        const mtime = getFileMtimeMs(fullPath);
        if (mtime > newest) {
          newest = mtime;
        }
      }
    }
  }
  return newest;
}

function isFrontendBundleStale(frontendDir: string, distIndexPath: string): boolean {
  const distMtime = getFileMtimeMs(distIndexPath);
  if (distMtime <= 0) {
    return true;
  }
  const srcNewest = findNewestMtimeMsSync(path.join(frontendDir, "src"));
  const indexHtmlMtime = getFileMtimeMs(path.join(frontendDir, "index.html"));
  const pkgJsonMtime = getFileMtimeMs(path.join(frontendDir, "package.json"));
  return Math.max(srcNewest, indexHtmlMtime, pkgJsonMtime) > distMtime;
}

function isDesktopBuildStale(desktopDir: string): boolean {
  const mainDistMtime = getFileMtimeMs(path.join(desktopDir, "dist", "main.js"));
  const preloadDistMtime = getFileMtimeMs(path.join(desktopDir, "dist", "preload.js"));
  if (mainDistMtime <= 0 || preloadDistMtime <= 0) {
    return true;
  }
  const mainSrcMtime = getFileMtimeMs(path.join(desktopDir, "src", "main.ts"));
  const preloadSrcMtime = getFileMtimeMs(path.join(desktopDir, "src", "preload.ts"));
  return mainSrcMtime > mainDistMtime || preloadSrcMtime > preloadDistMtime;
}

function runBuildCommand(
  cmd: string,
  args: string[],
  cwd: string,
): Promise<{ ok: boolean; output: string }> {
  return new Promise((resolve) => {
    const chunks: string[] = [];
    const child = spawn(cmd, args, {
      cwd,
      env: {
        ...process.env,
        PATH: `${path.join(os.homedir(), ".local", "bin")}${path.delimiter}${process.env.PATH ?? ""}`,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });

    const capture = (buf: Buffer) => {
      chunks.push(buf.toString("utf-8"));
      if (chunks.length > 64) {
        chunks.shift();
      }
    };
    child.stdout?.on("data", capture);
    child.stderr?.on("data", capture);
    child.on("error", (err) => {
      resolve({ ok: false, output: err.message });
    });
    child.on("exit", (code) => {
      resolve({ ok: code === 0, output: chunks.join("").trim() });
    });
  });
}

async function rebuildFrontendIfNeeded(forceRebuild: boolean): Promise<void> {
  const frontendDir = resolveFrontendDir();
  const distIndexPath = path.join(resolveFrontendDistDir(), "index.html");
  if (!forceRebuild && !isFrontendBundleStale(frontendDir, distIndexPath)) {
    return;
  }

  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.setTitle("Rubato — Rebuilding UI…");
  }

  const viteBin = path.join(
    frontendDir,
    "node_modules",
    ".bin",
    process.platform === "win32" ? "vite.cmd" : "vite",
  );
  const res = fsSync.existsSync(viteBin)
    ? await runBuildCommand(viteBin, ["build"], frontendDir)
    : await runBuildCommand("pnpm", ["--dir", frontendDir, "build"], frontendDir);

  if (!res.ok) {
    process.stderr.write(
      `[rubato-desktop] Warning: frontend rebuild failed; continuing with existing bundle.\n${res.output}\n`,
    );
  }
}

async function rebuildDesktopIfNeeded(forceRebuild: boolean): Promise<void> {
  const desktopDir = resolveDesktopDir();
  if (!forceRebuild && !isDesktopBuildStale(desktopDir)) {
    return;
  }

  const tscBin = path.join(
    desktopDir,
    "node_modules",
    ".bin",
    process.platform === "win32" ? "tsc.cmd" : "tsc",
  );
  const tsconfigPath = path.join(desktopDir, "tsconfig.json");
  const res = fsSync.existsSync(tscBin)
    ? await runBuildCommand(tscBin, ["-p", tsconfigPath], desktopDir)
    : await runBuildCommand("pnpm", ["--dir", desktopDir, "run", "build"], desktopDir);

  if (!res.ok) {
    process.stderr.write(
      `[rubato-desktop] Warning: desktop shell rebuild failed; continuing with current dist.\n${res.output}\n`,
    );
  }
}

async function reloadAppAndBackend(forceRebuild = false): Promise<void> {
  if (isReloading || shuttingDown) return;
  isReloading = true;

  try {
    if (!app.isPackaged && !IS_SMOKE_TEST && !process.env.RUBATO_DEV_UI_URL) {
      await rebuildFrontendIfNeeded(forceRebuild);
      await rebuildDesktopIfNeeded(forceRebuild);
    }

    const currentMainMtimeMs = getFileMtimeMs(path.join(__dirname, "main.js"));
    const currentPreloadMtimeMs = getFileMtimeMs(path.join(__dirname, "preload.js"));
    const desktopCodeChanged =
      (startupMainMtimeMs > 0 && currentMainMtimeMs > startupMainMtimeMs) ||
      (startupPreloadMtimeMs > 0 && currentPreloadMtimeMs > startupPreloadMtimeMs);

    if (desktopCodeChanged && !IS_SMOKE_TEST) {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.setTitle("Rubato — Restarting Desktop App…");
      }
      await stopBackendSidecarAndWait();
      app.releaseSingleInstanceLock();
      app.relaunch({ args: process.argv.slice(1) });
      app.exit(0);
      return;
    }

    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.setTitle("Rubato — Reloading Backend & UI…");
    }

    rendererReady = false;
    await stopBackendSidecarAndWait();
    await startBackendSidecar();
    configureSessionPermissions();
    await session.defaultSession.clearCache();

    const targetUrl = process.env.RUBATO_DEV_UI_URL || sidecar.baseUrl;
    if (mainWindow && !mainWindow.isDestroyed()) {
      await mainWindow.loadURL(targetUrl);
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.setTitle(WINDOW_TITLE);
      }
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`[rubato-desktop] Reload failed:\n${err instanceof Error ? err.stack || message : message}\n`);

    if (!IS_SMOKE_TEST) {
      const opts: Electron.MessageBoxOptions = {
        type: "error",
        title: "Reload Failed",
        message: "Rubato could not complete the full reload.",
        detail: `${message}\n\nRubato will attempt to recover the session.`,
      };
      if (mainWindow && !mainWindow.isDestroyed()) {
        await dialog.showMessageBox(mainWindow, opts);
      } else {
        await dialog.showMessageBox(opts);
      }
    }

    try {
      if (!sidecar.process || sidecar.exited) {
        await startBackendSidecar();
        configureSessionPermissions();
      }
      if (mainWindow && !mainWindow.isDestroyed()) {
        const recoveryUrl = process.env.RUBATO_DEV_UI_URL || sidecar.baseUrl;
        if (recoveryUrl) {
          await mainWindow.loadURL(recoveryUrl);
        }
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.setTitle(WINDOW_TITLE);
        }
      }
    } catch (recoveryErr) {
      process.stderr.write(
        `[rubato-desktop] Reload recovery failed: ${recoveryErr instanceof Error ? recoveryErr.message : String(recoveryErr)}\n`,
      );
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.setTitle(WINDOW_TITLE);
      }
    }
  } finally {
    isReloading = false;
  }
}

function cleanupSmokeTempDirs(): void {
  if (smokeTempRoot && fsSync.existsSync(smokeTempRoot)) {
    try {
      fsSync.rmSync(smokeTempRoot, { recursive: true, force: true });
    } catch {
      // Best-effort temp cleanup
    }
  }
}

async function writeFileAtomic(targetPath: string, data: Buffer): Promise<void> {
  const dir = path.dirname(targetPath);
  await fs.mkdir(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.${path.basename(targetPath)}.rubato-tmp-${process.pid}-${crypto.randomBytes(6).toString("hex")}`,
  );
  try {
    const handle = await fs.open(tmpPath, "w", 0o644);
    try {
      await handle.writeFile(data);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await fs.rename(tmpPath, targetPath);
  } catch (err) {
    await fs.rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  }
}

async function buildOpenFilePayload(filePath: string): Promise<OpenFilePayload> {
  const resolved = path.resolve(filePath);
  const filename = path.basename(resolved);
  try {
    const st = await fs.stat(resolved);
    if (st.isFile() && st.size <= MAX_INLINE_OPEN_BYTES) {
      const buf = await fs.readFile(resolved);
      return {
        canceled: false,
        path: resolved,
        filename,
        base64Data: buf.toString("base64"),
      };
    }
  } catch {
    // Directory bundle (e.g. unpacked .pscribe/) or unreadable file: forward path + filename
  }
  return {
    canceled: false,
    path: resolved,
    filename,
  };
}

function findSupportedFileArg(argv: string[]): string | undefined {
  for (const arg of argv) {
    if (!arg || arg.startsWith("-")) continue;
    if (SUPPORTED_OPEN_EXT_RE.test(arg)) {
      return arg;
    }
  }
  return undefined;
}

async function forwardOpenFile(filePath: string): Promise<void> {
  if (mainWindow && !mainWindow.isDestroyed() && rendererReady) {
    const payload = await buildOpenFilePayload(filePath);
    mainWindow.webContents.send("rubato:open-file", payload);
  } else {
    pendingOpenFiles.push(filePath);
  }
}

function sendMenuAction(action: RubatoMenuAction): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send("rubato:menu-action", action);
  }
}

function showAboutDialog(): void {
  const options: Electron.MessageBoxOptions = {
    type: "info",
    title: "About Rubato",
    message: WINDOW_TITLE,
    detail:
      `Version ${app.getVersion()}\n\n` +
      "Local-first acoustic piano transcription & engraving studio.\n" +
      "Engraving powered by Verovio (LGPLv3) + SMuFL Leland/Bravura/Petaluma (SIL OFL 1.1).\n" +
      "See THIRD_PARTY_LICENSES.md for complete attributions.",
  };
  if (mainWindow && !mainWindow.isDestroyed()) {
    void dialog.showMessageBox(mainWindow, options);
  } else {
    void dialog.showMessageBox(options);
  }
}

function buildAppMenu(): Menu {
  const isMac = process.platform === "darwin";

  const macAppMenu: MenuItemConstructorOptions[] = isMac
    ? [
        {
          label: APP_DISPLAY_NAME,
          submenu: [
            { label: "About Rubato", click: showAboutDialog },
            { type: "separator" },
            { role: "services" },
            { type: "separator" },
            { role: "hide" },
            { role: "hideOthers" },
            { role: "unhide" },
            { type: "separator" },
            { role: "quit" },
          ],
        },
      ]
    : [];

  const template: MenuItemConstructorOptions[] = [
    ...macAppMenu,
    {
      label: "File",
      submenu: [
        {
          label: "New Song",
          accelerator: "CmdOrCtrl+N",
          click: () => sendMenuAction("new-song"),
        },
        {
          label: "Open File…",
          accelerator: "CmdOrCtrl+O",
          click: async () => {
            if (!mainWindow || mainWindow.isDestroyed()) return;
            const res = await dialog.showOpenDialog(mainWindow, {
              title: "Open Rubato Project, Score, or Recording",
              properties: ["openFile"],
              filters: [
                {
                  name: "Rubato & Music Files",
                  extensions: ["pscribe", "musicxml", "mxl", "mid", "midi", "flac", "wav", "mp3"],
                },
                { name: "All Files", extensions: ["*"] },
              ],
            });
            if (!res.canceled && res.filePaths[0]) {
              await forwardOpenFile(res.filePaths[0]);
            }
          },
        },
        {
          label: "Save",
          accelerator: "CmdOrCtrl+S",
          click: () => sendMenuAction("save"),
        },
        {
          label: "Snapshots…",
          accelerator: "CmdOrCtrl+Shift+S",
          click: () => sendMenuAction("snapshots"),
        },
        { type: "separator" },
        {
          label: "Export Vector PDF…",
          accelerator: "CmdOrCtrl+Shift+E",
          click: () => sendMenuAction("export-pdf"),
        },
        {
          label: "Print…",
          accelerator: "CmdOrCtrl+P",
          click: () => sendMenuAction("print"),
        },
        { type: "separator" },
        isMac ? { role: "close" } : { role: "quit" },
      ],
    },
    {
      label: "Edit",
      submenu: [
        // `registerAccelerator: false` keeps Ctrl/Cmd+Z flowing cleanly to
        // Rubato's score Undo/Redo stack AND native text inputs.
        { role: "undo", registerAccelerator: false },
        { role: "redo", registerAccelerator: false },
        { type: "separator" },
        { role: "cut" },
        { role: "copy" },
        { role: "paste" },
        { role: "selectAll" },
      ],
    },
    {
      label: "View",
      submenu: [
        {
          label: "Toggle Piano Roll",
          accelerator: "CmdOrCtrl+Shift+P",
          click: () => sendMenuAction("toggle-roll"),
        },
        { type: "separator" },
        { role: "zoomIn" },
        { role: "zoomOut" },
        { role: "resetZoom" },
        { type: "separator" },
        {
          label: "Reload App & Backend",
          accelerator: "CmdOrCtrl+R",
          click: () => {
            void reloadAppAndBackend(false);
          },
        },
        ...(!app.isPackaged
          ? [
              {
                label: "Force Rebuild & Reload",
                accelerator: "CmdOrCtrl+Alt+R",
                click: () => {
                  void reloadAppAndBackend(true);
                },
              } as MenuItemConstructorOptions,
            ]
          : []),
        { role: "toggleDevTools" },
        { type: "separator" },
        { role: "togglefullscreen" },
      ],
    },
    {
      label: "Transport",
      submenu: [
        {
          label: "Play / Pause",
          accelerator: "Space",
          registerAccelerator: false,
          click: () => sendMenuAction("toggle-play"),
        },
        {
          label: "Record",
          accelerator: "CmdOrCtrl+Shift+R",
          click: () => sendMenuAction("record"),
        },
        {
          label: "Flip Mic / Synth",
          accelerator: "CmdOrCtrl+B",
          click: () => sendMenuAction("flip-ab"),
        },
      ],
    },
    {
      label: "Help",
      submenu: [
        {
          label: "Keyboard Shortcuts",
          accelerator: "CmdOrCtrl+/",
          click: () => sendMenuAction("shortcuts"),
        },
        { type: "separator" },
        {
          label: "About Rubato",
          click: showAboutDialog,
        },
      ],
    },
  ];

  return Menu.buildFromTemplate(template);
}

const PAGE_RANGE_RE = /^\d+(?:-\d+)?(?:\s*,\s*\d+(?:-\d+)?)*$/;

function parseLpstatOutput(output: string): PrinterInfo[] {
  let defaultName = "";
  const printers: PrinterInfo[] = [];

  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;

    const defaultMatch = /^system default destination:\s*(\S+)/i.exec(line);
    if (defaultMatch) {
      defaultName = defaultMatch[1];
      continue;
    }

    const printerMatch = /^printer\s+(\S+)\s+(.*)$/i.exec(line);
    if (printerMatch) {
      const name = printerMatch[1];
      const desc = printerMatch[2].trim();
      printers.push({
        name,
        displayName: name.replace(/_/g, " "),
        description: desc,
        status: desc.toLowerCase().includes("disabled") ? 1 : 0,
        isDefault: false,
      });
    }
  }

  if (defaultName) {
    for (const p of printers) {
      if (p.name === defaultName) {
        p.isDefault = true;
      }
    }
  }
  return printers;
}

function discoverPrintersViaLpstat(): Promise<PrinterInfo[]> {
  if (process.platform === "win32") {
    return Promise.resolve([]);
  }
  return new Promise((resolve) => {
    execFile("lpstat", ["-p", "-d"], { timeout: 5000 }, (_err, stdout) => {
      // lpstat may exit non-zero when no default destination is configured while still
      // listing all installed printers on stdout; always parse stdout cleanly.
      const text = typeof stdout === "string" ? stdout : "";
      resolve(text ? parseLpstatOutput(text) : []);
    });
  });
}

async function discoverPrinters(): Promise<PrinterInfo[]> {
  if (mainWindow && !mainWindow.isDestroyed()) {
    try {
      const electronPrinters = await mainWindow.webContents.getPrintersAsync();
      if (Array.isArray(electronPrinters) && electronPrinters.length > 0) {
        return electronPrinters.map((p) => ({
          name: p.name,
          displayName: p.displayName || p.name,
          description: p.description || "",
          status: typeof p.status === "number" ? p.status : 0,
          isDefault: Boolean(p.isDefault),
        }));
      }
    } catch {
      // Fall through to lpstat fallback on Linux/macOS
    }
  }

  if (process.platform !== "win32") {
    return discoverPrintersViaLpstat();
  }
  return [];
}

function runLpCommand(args: string[]): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const outChunks: string[] = [];
    const errChunks: string[] = [];
    const child = spawn("lp", args, { stdio: ["ignore", "pipe", "pipe"] });

    child.stdout?.on("data", (buf: Buffer) => outChunks.push(buf.toString("utf-8")));
    child.stderr?.on("data", (buf: Buffer) => errChunks.push(buf.toString("utf-8")));
    child.on("error", (err) => {
      resolve({ ok: false, stdout: "", stderr: err.message });
    });
    child.on("exit", (code) => {
      resolve({
        ok: code === 0,
        stdout: outChunks.join("").trim(),
        stderr: errChunks.join("").trim(),
      });
    });
  });
}

function getBridgeInfoPayload(): BridgeInfo {
  return {
    apiBaseUrl: sidecar.baseUrl,
    authToken: sidecar.authToken,
    platform: process.platform,
    isDesktop: true,
  };
}

function registerIpcHandlers(): void {
  ipcMain.on("rubato:get-bridge-info-sync", (event) => {
    event.returnValue = getBridgeInfoPayload();
  });

  ipcMain.handle("rubato:get-bridge-info", () => getBridgeInfoPayload());

  ipcMain.handle(
    "rubato:open-file-dialog",
    async (
      _evt,
      opts?: { title?: string; filters?: Electron.FileFilter[] },
    ): Promise<OpenFilePayload | null> => {
      if (!mainWindow || mainWindow.isDestroyed()) return null;
      const res = await dialog.showOpenDialog(mainWindow, {
        title: opts?.title || "Open File",
        properties: ["openFile"],
        filters: opts?.filters ?? [
          {
            name: "Rubato & Music Files",
            extensions: ["pscribe", "musicxml", "mxl", "mid", "midi", "flac", "wav", "mp3"],
          },
          { name: "All Files", extensions: ["*"] },
        ],
      });
      if (res.canceled || !res.filePaths[0]) {
        return null;
      }
      return buildOpenFilePayload(res.filePaths[0]);
    },
  );

  ipcMain.handle(
    "rubato:save-file-dialog",
    async (
      _evt,
      opts?: { title?: string; defaultPath?: string; filters?: Electron.FileFilter[] },
    ): Promise<string | null> => {
      if (!mainWindow || mainWindow.isDestroyed()) return null;
      const res = await dialog.showSaveDialog(mainWindow, {
        title: opts?.title || "Save File",
        defaultPath: opts?.defaultPath,
        filters: opts?.filters,
      });
      return res.canceled ? null : (res.filePath ?? null);
    },
  );

  ipcMain.handle(
    "rubato:save-binary-file",
    async (_evt, opts: SaveBinaryFileOptions): Promise<SaveBinaryFileResult> => {
      if (!mainWindow || mainWindow.isDestroyed()) {
        throw new Error("No active Rubato window for saveBinaryFile");
      }
      const defaultPath = opts?.defaultFilename || opts?.defaultPath || "rubato-export.bin";
      const res = await dialog.showSaveDialog(mainWindow, {
        title: opts?.title || "Save Export",
        defaultPath,
        filters: opts?.filters,
      });
      if (res.canceled || !res.filePath) {
        return { canceled: true, saved: false, byteLength: 0 };
      }

      const buf = Buffer.from(opts.base64Data || "", "base64");
      await writeFileAtomic(res.filePath, buf);
      return {
        canceled: false,
        saved: true,
        filePath: res.filePath,
        savedPath: res.filePath,
        byteLength: buf.byteLength,
      };
    },
  );

  ipcMain.handle(
    "rubato:print-to-pdf",
    async (_evt, opts?: PrintToPdfOptions): Promise<PrintToPdfResult> => {
      if (!mainWindow || mainWindow.isDestroyed()) {
        throw new Error("No active Rubato window for printToPDF");
      }

      const pdfBuf = await mainWindow.webContents.printToPDF({
        printBackground: true,
        landscape: Boolean(opts?.landscape),
        pageSize: opts?.pageSize ?? "Letter",
        margins: { top: 0, bottom: 0, left: 0, right: 0 },
      });

      if (opts?.savePath) {
        await writeFileAtomic(opts.savePath, pdfBuf);
        return {
          canceled: false,
          saved: true,
          filePath: opts.savePath,
          savedPath: opts.savePath,
          byteLength: pdfBuf.byteLength,
        };
      }

      if (opts?.skipDialog) {
        return {
          canceled: false,
          saved: false,
          base64: pdfBuf.toString("base64"),
          byteLength: pdfBuf.byteLength,
        };
      }

      const res = await dialog.showSaveDialog(mainWindow, {
        title: opts?.title || "Export Score to PDF",
        defaultPath: opts?.defaultFilename || "rubato-score.pdf",
        filters: [{ name: "PDF Document", extensions: ["pdf"] }],
      });

      if (res.canceled || !res.filePath) {
        return { canceled: true, saved: false, byteLength: 0 };
      }

      await writeFileAtomic(res.filePath, pdfBuf);
      return {
        canceled: false,
        saved: true,
        filePath: res.filePath,
        savedPath: res.filePath,
        byteLength: pdfBuf.byteLength,
      };
    },
  );

  ipcMain.handle("rubato:get-printers", async (): Promise<PrinterInfo[]> => {
    return discoverPrinters();
  });

  ipcMain.handle(
    "rubato:print-pdf-document",
    async (_evt, opts: PrintPdfDocumentOptions): Promise<PrintPdfDocumentResult> => {
      if (process.platform === "win32") {
        return {
          ok: false,
          error:
            "Direct CUPS PDF spooling is unavailable on Windows; use System Print Dialog or Save as PDF.",
        };
      }

      if (!opts || typeof opts.base64Data !== "string" || !opts.base64Data.trim()) {
        return { ok: false, error: "PDF payload is empty." };
      }

      const pdfBuf = Buffer.from(opts.base64Data, "base64");
      if (pdfBuf.byteLength < 5 || !pdfBuf.subarray(0, 5).equals(Buffer.from("%PDF-"))) {
        return { ok: false, error: "Invalid PDF document payload." };
      }

      const rawCopies =
        typeof opts.copies === "number" && Number.isFinite(opts.copies)
          ? Math.round(opts.copies)
          : 1;
      const copies = Math.max(1, Math.min(99, rawCopies));

      let cleanPageRange = "";
      if (typeof opts.pageRange === "string" && opts.pageRange.trim()) {
        const trimmedRange = opts.pageRange.trim();
        if (!PAGE_RANGE_RE.test(trimmedRange)) {
          return {
            ok: false,
            error: "Invalid page range format (expected e.g. '1-4, 6').",
          };
        }
        cleanPageRange = trimmedRange.replace(/\s+/g, "");
      }

      const requestedPrinter =
        typeof opts.printerName === "string" ? opts.printerName.trim() : "";
      if (requestedPrinter) {
        const availablePrinters = await discoverPrinters();
        const found = availablePrinters.some((p) => p.name === requestedPrinter);
        if (!found) {
          return {
            ok: false,
            error: `Printer "${requestedPrinter}" was not found on this system.`,
          };
        }
      }

      const safeTitle = (typeof opts.title === "string" ? opts.title : "Rubato Score")
        .replace(/[\r\n\0]/g, " ")
        .trim()
        .slice(0, 120);

      const tmpPdfPath = path.join(os.tmpdir(), `rubato-print-${crypto.randomUUID()}.pdf`);
      try {
        await fs.writeFile(tmpPdfPath, pdfBuf, { mode: 0o600 });

        const lpArgs: string[] = [];
        if (requestedPrinter) {
          lpArgs.push("-d", requestedPrinter);
        }
        lpArgs.push("-n", String(copies));
        if (safeTitle) {
          lpArgs.push("-t", safeTitle);
        }
        if (cleanPageRange) {
          lpArgs.push("-P", cleanPageRange);
        }
        if (opts.duplex === "long-edge") {
          lpArgs.push("-o", "sides=two-sided-long-edge");
        } else if (opts.duplex === "short-edge") {
          lpArgs.push("-o", "sides=two-sided-short-edge");
        } else if (opts.duplex === "none") {
          lpArgs.push("-o", "sides=one-sided");
        }
        lpArgs.push("--", tmpPdfPath);

        const res = await runLpCommand(lpArgs);
        if (!res.ok) {
          return {
            ok: false,
            printerName: requestedPrinter || undefined,
            error: res.stderr || "CUPS lp command failed to queue print job.",
          };
        }
        return {
          ok: true,
          jobInfo: res.stdout || "Print job queued",
          printerName: requestedPrinter || undefined,
        };
      } catch (err) {
        return {
          ok: false,
          printerName: requestedPrinter || undefined,
          error: err instanceof Error ? err.message : String(err),
        };
      } finally {
        await fs.unlink(tmpPdfPath).catch(() => {});
      }
    },
  );

  ipcMain.handle(
    "rubato:print-native",
    async (): Promise<{ ok: boolean; error?: string }> => {
      if (!mainWindow || mainWindow.isDestroyed()) {
        return { ok: false, error: "No active Rubato window for printing." };
      }
      return new Promise((resolve) => {
        mainWindow!.webContents.print(
          { silent: false, printBackground: true },
          (success, failureReason) => {
            if (success) {
              resolve({ ok: true });
            } else {
              resolve({
                ok: false,
                error: failureReason || "Print canceled or failed.",
              });
            }
          },
        );
      });
    },
  );

  ipcMain.handle("rubato:open-external", async (_evt, url: string) => {
    if (typeof url === "string" && (url.startsWith("https://") || url.startsWith("http://"))) {
      await shell.openExternal(url);
    }
  });
}

function getAllowedOrigin(): string {
  return new URL(process.env.RUBATO_DEV_UI_URL || sidecar.baseUrl).origin;
}

function configureSessionPermissions(): void {
  const allowedPermissions = new Set([
    "media",
    "audioCapture",
    "midi",
    "midiSysex",
    "clipboard-read",
    "clipboard-sanitized-write",
    "fullscreen",
  ]);

  session.defaultSession.setPermissionRequestHandler((webContents, permission, callback) => {
    try {
      const origin = new URL(webContents.getURL()).origin;
      callback(origin === getAllowedOrigin() && allowedPermissions.has(permission));
    } catch {
      callback(false);
    }
  });
}

async function createMainWindow(): Promise<void> {
  rendererReady = false;

  const iconPath = resolveAppIconPath();
  const iconImage = iconPath ? nativeImage.createFromPath(iconPath) : undefined;

  const showImmediately = process.platform === "linux" && !IS_SMOKE_TEST;

  mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1080,
    minHeight: 700,
    show: showImmediately,
    title: WINDOW_TITLE,
    backgroundColor: "#101217",
    icon: iconImage && !iconImage.isEmpty() ? iconImage : iconPath,
    titleBarStyle: process.platform === "darwin" ? "hiddenInset" : "default",
    autoHideMenuBar: false,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  Menu.setApplicationMenu(buildAppMenu());

  const targetUrl = process.env.RUBATO_DEV_UI_URL || sidecar.baseUrl;

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith("https://") || url.startsWith("http://")) {
      void shell.openExternal(url);
    }
    return { action: "deny" };
  });

  mainWindow.webContents.on("will-navigate", (event, navUrl) => {
    try {
      if (new URL(navUrl).origin !== getAllowedOrigin()) {
        event.preventDefault();
        if (navUrl.startsWith("https://") || navUrl.startsWith("http://")) {
          void shell.openExternal(navUrl);
        }
      }
    } catch {
      event.preventDefault();
    }
  });

  mainWindow.webContents.on("before-input-event", (event, input) => {
    if (input.type !== "keyDown") return;
    if (input.key === "F5" && !input.control && !input.meta && !input.alt && !input.shift) {
      event.preventDefault();
      void reloadAppAndBackend(false);
    }
  });

  const revealWindow = () => {
    if (IS_SMOKE_TEST || !mainWindow || mainWindow.isDestroyed()) return;
    if (!mainWindow.isVisible()) {
      mainWindow.show();
    }
    mainWindow.focus();
  };

  if (!IS_SMOKE_TEST) {
    mainWindow.once("ready-to-show", revealWindow);
  }

  mainWindow.webContents.on("did-finish-load", () => {
    rendererReady = true;
    revealWindow();
    while (pendingOpenFiles.length > 0) {
      const next = pendingOpenFiles.shift();
      if (next) {
        void forwardOpenFile(next);
      }
    }
  });

  mainWindow.on("closed", () => {
    mainWindow = null;
    rendererReady = false;
  });

  await mainWindow.loadURL(targetUrl);
}

async function runSmokeVerification(): Promise<void> {
  if (!mainWindow || mainWindow.isDestroyed()) {
    throw new Error("Smoke test failed: mainWindow not created");
  }

  // 1. Verify unauthenticated API request is rejected (401)
  const unauth = await httpGetJsonStatus(`${sidecar.baseUrl}/api/projects`);
  if (unauth.statusCode !== 401) {
    throw new Error(`Expected 401 for unauthenticated /api/projects, got ${unauth.statusCode}`);
  }

  // 2. Verify authenticated API request returns projects JSON
  const authed = await httpGetJsonStatus(`${sidecar.baseUrl}/api/projects`, {
    Authorization: `Bearer ${sidecar.authToken}`,
  });
  if (authed.statusCode !== 200) {
    throw new Error(`Expected 200 for authenticated /api/projects, got ${authed.statusCode}`);
  }
  const projects = JSON.parse(authed.body) as unknown[];
  if (!Array.isArray(projects)) {
    throw new Error("Expected /api/projects to return a JSON array");
  }

  // 3. Verify renderer loaded compiled frontend/dist + complete window.__RUBATO_BRIDGE__
  const probe = (await mainWindow.webContents.executeJavaScript(
    `(async () => {
      const deadline = Date.now() + 8000;
      while (Date.now() < deadline) {
        const root = document.getElementById('root');
        if (root && root.childElementCount > 0) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      const b = window.__RUBATO_BRIDGE__;
      return {
        title: document.title,
        origin: window.location.origin,
        rootChildren: document.getElementById('root')?.childElementCount ?? 0,
        hasBridge: Boolean(b),
        isDesktop: b?.isDesktop === true,
        platform: b?.platform ?? null,
        apiBaseUrl: b?.getApiBaseUrl?.() ?? null,
        tokenMatches: b?.getAuthToken?.() === ${JSON.stringify(sidecar.authToken)},
        methods: {
          printToPDF: typeof b?.printToPDF === 'function',
          getPrinters: typeof b?.getPrinters === 'function',
          printPdfDocument: typeof b?.printPdfDocument === 'function',
          printNative: typeof b?.printNative === 'function',
          saveBinaryFile: typeof b?.saveBinaryFile === 'function',
          openFileDialog: typeof b?.openFileDialog === 'function',
          onMenuAction: typeof b?.onMenuAction === 'function',
          onOpenFile: typeof b?.onOpenFile === 'function',
        },
      };
    })()`,
    true,
  )) as {
    title: string;
    origin: string;
    rootChildren: number;
    hasBridge: boolean;
    isDesktop: boolean;
    platform: string | null;
    apiBaseUrl: string | null;
    tokenMatches: boolean;
    methods: Record<string, boolean>;
  };

  if (!probe.hasBridge || !probe.isDesktop) {
    throw new Error(`PlatformBridge missing or isDesktop !== true: ${JSON.stringify(probe)}`);
  }
  if (probe.apiBaseUrl !== sidecar.baseUrl) {
    throw new Error(`Bridge apiBaseUrl mismatch: expected ${sidecar.baseUrl}, got ${probe.apiBaseUrl}`);
  }
  if (!probe.tokenMatches) {
    throw new Error("Bridge authToken did not match ephemeral sidecar token");
  }
  for (const [name, ok] of Object.entries(probe.methods)) {
    if (!ok) {
      throw new Error(`Bridge method missing: ${name}`);
    }
  }
  if (!probe.title.includes("Rubato") || probe.rootChildren < 1) {
    throw new Error(`Frontend SPA did not hydrate properly: ${JSON.stringify(probe)}`);
  }

  // 4. Verify native Chromium printToPDF works end-to-end
  const pdfBuf = await mainWindow.webContents.printToPDF({
    printBackground: true,
    pageSize: "Letter",
  });
  if (!pdfBuf.subarray(0, 5).equals(Buffer.from("%PDF-"))) {
    throw new Error("printToPDF did not emit a valid %PDF- document");
  }

  process.stdout.write(
    `RUBATO_DESKTOP_SMOKE_OK port=${sidecar.port} platform=${probe.platform} projects=${projects.length} rootChildren=${probe.rootChildren} pdfBytes=${pdfBuf.byteLength}\n`,
  );
}

async function shutdownGracefully(exitCode = 0): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.destroy();
    mainWindow = null;
  }
  await stopBackendSidecarAndWait();
  cleanupSmokeTempDirs();
  app.exit(exitCode);
}

// macOS Finder file-association double-clicks
app.on("open-file", (event, filePath) => {
  event.preventDefault();
  void forwardOpenFile(filePath);
});

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on("second-instance", (_event, argv) => {
    const fileArg = findSupportedFileArg(argv);
    if (fileArg) {
      void forwardOpenFile(fileArg);
    }
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      if (!mainWindow.isVisible()) mainWindow.show();
      mainWindow.focus();
    }
  });

  app.whenReady().then(async () => {
    try {
      const cliFile = findSupportedFileArg(process.argv.slice(1));
      if (cliFile) {
        pendingOpenFiles.push(cliFile);
      }

      registerIpcHandlers();
      await startBackendSidecar();
      configureSessionPermissions();
      await createMainWindow();

      if (IS_SMOKE_TEST) {
        await runSmokeVerification();
        await shutdownGracefully(0);
      }
    } catch (err) {
      const message = err instanceof Error ? err.stack || err.message : String(err);
      process.stderr.write(`[rubato-desktop] Startup failed:\n${message}\n`);
      if (!IS_SMOKE_TEST) {
        dialog.showErrorBox("Rubato Failed to Start", err instanceof Error ? err.message : String(err));
      }
      await shutdownGracefully(1);
    }
  });

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0 && sidecar.baseUrl && !IS_SMOKE_TEST) {
      void createMainWindow();
    }
  });

  app.on("before-quit", () => {
    stopBackendSidecarSync();
  });

  app.on("will-quit", () => {
    stopBackendSidecarSync();
    cleanupSmokeTempDirs();
  });

  app.on("window-all-closed", () => {
    if (IS_SMOKE_TEST) return;
    if (process.platform !== "darwin") {
      stopBackendSidecarSync();
      app.quit();
    }
  });

  process.on("SIGINT", () => {
    void shutdownGracefully(0);
  });

  process.on("SIGTERM", () => {
    void shutdownGracefully(0);
  });

  process.on("exit", () => {
    stopBackendSidecarSync();
  });
}
