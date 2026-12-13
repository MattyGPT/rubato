/**
 * Rubato Desktop Shell (M6) — Electron Main Process
 *
 * Responsibilities:
 *  1. Spawns the authenticated Python 3.12 FastAPI backend sidecar on a free loopback port
 *     with a freshly generated 256-bit ephemeral Bearer token (`RUBATO_AUTH_TOKEN`).
 *  2. Polls `/api/health` before revealing the 1440×900 dark-studio BrowserWindow.
 *  3. Implements native OS menus, `.pscribe`/`.musicxml` file-association forwarding,
 *     native file dialogs, and Chromium `webContents.printToPDF()` parity export.
 *  4. Guarantees clean sidecar teardown on app quit or OS termination signals.
 */

import { ChildProcess, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import path from "node:path";

import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  MenuItemConstructorOptions,
  shell,
} from "electron";

interface SidecarState {
  port: number;
  baseUrl: string;
  authToken: string;
  process: ChildProcess | null;
}

const sidecar: SidecarState = {
  port: 0,
  baseUrl: "",
  authToken: "",
  process: null,
};

let mainWindow: BrowserWindow | null = null;
let pendingOpenFile: string | null = null;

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

function pollHealth(baseUrl: string, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const attempt = () => {
      const req = http.get(`${baseUrl}/api/health`, (res) => {
        res.resume();
        if (res.statusCode === 200) {
          resolve();
          return;
        }
        retry();
      });
      req.on("error", retry);
      req.setTimeout(1000, () => {
        req.destroy();
        retry();
      });
    };

    const retry = () => {
      if (Date.now() > deadline) {
        reject(new Error(`Timed out waiting for Rubato sidecar at ${baseUrl}/api/health`));
        return;
      }
      setTimeout(attempt, 200);
    };

    attempt();
  });
}

function resolveBackendDir(): string {
  if (app.isPackaged) {
    return path.join(process.resourcesPath, "backend");
  }
  return path.resolve(__dirname, "..", "..", "backend");
}

function resolveFrontendEntry(): { url?: string; file?: string } {
  const devUrl = process.env.RUBATO_DEV_UI_URL;
  if (devUrl) {
    return { url: devUrl };
  }
  const distIndex = app.isPackaged
    ? path.join(app.getAppPath(), "frontend", "dist", "index.html")
    : path.resolve(__dirname, "..", "..", "frontend", "dist", "index.html");
  return { file: distIndex };
}

async function startBackendSidecar(): Promise<void> {
  const port = await findFreeLoopbackPort();
  const token = crypto.randomBytes(32).toString("base64url");
  const backendDir = resolveBackendDir();

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    RUBATO_AUTH_TOKEN: token,
    RUBATO_HOST: "127.0.0.1",
    RUBATO_PORT: String(port),
    RUBATO_CORS_ORIGINS: "http://localhost:5173,http://127.0.0.1:5173,file://",
  };

  const uvBin = process.env.RUBATO_UV_BIN || "uv";
  const child = spawn(
    uvBin,
    [
      "run",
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
    ],
    {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );

  child.stderr?.on("data", (chunk: Buffer) => {
    process.stderr.write(`[rubato-sidecar] ${chunk.toString("utf-8")}`);
  });

  sidecar.port = port;
  sidecar.baseUrl = `http://127.0.0.1:${port}`;
  sidecar.authToken = token;
  sidecar.process = child;

  await pollHealth(sidecar.baseUrl);
}

function stopBackendSidecar(): void {
  const child = sidecar.process;
  if (!child) return;
  sidecar.process = null;
  if (!child.killed) {
    child.kill("SIGTERM");
    setTimeout(() => {
      if (!child.killed) {
        child.kill("SIGKILL");
      }
    }, 3000).unref();
  }
}

function forwardOpenFile(filePath: string): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send("rubato:open-external-file", filePath);
  } else {
    pendingOpenFile = filePath;
  }
}

function buildAppMenu(): Menu {
  const template: MenuItemConstructorOptions[] = [
    {
      label: "File",
      submenu: [
        {
          label: "Open Project or Score...",
          accelerator: "CmdOrCtrl+O",
          click: async () => {
            if (!mainWindow) return;
            const res = await dialog.showOpenDialog(mainWindow, {
              title: "Open Rubato Project or Score",
              properties: ["openFile"],
              filters: [
                {
                  name: "Rubato & Music Files",
                  extensions: ["pscribe", "musicxml", "mxl", "mid", "midi", "wav", "flac", "mp3"],
                },
              ],
            });
            if (!res.canceled && res.filePaths[0]) {
              forwardOpenFile(res.filePaths[0]);
            }
          },
        },
        { type: "separator" },
        {
          label: "Print Score...",
          accelerator: "CmdOrCtrl+P",
          click: () => {
            mainWindow?.webContents.print({ silent: false, printBackground: true });
          },
        },
        { type: "separator" },
        { role: "quit" },
      ],
    },
    {
      label: "Edit",
      submenu: [
        { role: "undo" },
        { role: "redo" },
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
        { role: "reload" },
        { role: "toggleDevTools" },
        { type: "separator" },
        { role: "resetZoom" },
        { role: "zoomIn" },
        { role: "zoomOut" },
        { type: "separator" },
        { role: "togglefullscreen" },
      ],
    },
    {
      label: "Help",
      submenu: [
        {
          label: "About Rubato",
          click: () => {
            dialog.showMessageBox({
              type: "info",
              title: "About Rubato",
              message: "Rubato — Play freely. Engrave faithfully.",
              detail:
                "Local-first acoustic-to-engraved-score piano studio.\n" +
                "Engraving powered by Verovio (LGPLv3) + SMuFL Leland/Bravura/Petaluma (SIL OFL 1.1).\n" +
                "See THIRD_PARTY_LICENSES.md for complete attributions.",
            });
          },
        },
      ],
    },
  ];
  return Menu.buildFromTemplate(template);
}

function registerIpcHandlers(): void {
  ipcMain.handle("rubato:get-bridge-info", () => ({
    apiBaseUrl: sidecar.baseUrl,
    authToken: sidecar.authToken,
    platform: process.platform,
    isDesktop: true,
  }));

  ipcMain.handle(
    "rubato:open-file-dialog",
    async (_evt, opts?: { title?: string; filters?: Electron.FileFilter[] }) => {
      if (!mainWindow) return null;
      const res = await dialog.showOpenDialog(mainWindow, {
        title: opts?.title || "Open File",
        properties: ["openFile"],
        filters: opts?.filters,
      });
      return res.canceled ? null : (res.filePaths[0] ?? null);
    },
  );

  ipcMain.handle(
    "rubato:save-file-dialog",
    async (
      _evt,
      opts?: { title?: string; defaultPath?: string; filters?: Electron.FileFilter[] },
    ) => {
      if (!mainWindow) return null;
      const res = await dialog.showSaveDialog(mainWindow, {
        title: opts?.title || "Save File",
        defaultPath: opts?.defaultPath,
        filters: opts?.filters,
      });
      return res.canceled ? null : (res.filePath ?? null);
    },
  );

  ipcMain.handle(
    "rubato:print-to-pdf",
    async (
      _evt,
      opts?: {
        pageSize?: "Letter" | "A4" | "A5" | { width: number; height: number };
        landscape?: boolean;
        savePath?: string;
      },
    ) => {
      if (!mainWindow) {
        throw new Error("No active Rubato window for printToPDF");
      }
      const pdfBuf = await mainWindow.webContents.printToPDF({
        printBackground: true,
        landscape: Boolean(opts?.landscape),
        pageSize: opts?.pageSize ?? "Letter",
        margins: { top: 0, bottom: 0, left: 0, right: 0 },
      });
      if (opts?.savePath) {
        await fs.writeFile(opts.savePath, pdfBuf);
        return { savedPath: opts.savePath, byteLength: pdfBuf.byteLength };
      }
      return { base64: pdfBuf.toString("base64"), byteLength: pdfBuf.byteLength };
    },
  );

  ipcMain.handle("rubato:open-external", async (_evt, url: string) => {
    if (url.startsWith("https://") || url.startsWith("http://")) {
      await shell.openExternal(url);
    }
  });
}

async function createMainWindow(): Promise<void> {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1080,
    minHeight: 700,
    title: "Rubato — Play freely. Engrave faithfully.",
    backgroundColor: "#101217",
    titleBarStyle: process.platform === "darwin" ? "hiddenInset" : "default",
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  Menu.setApplicationMenu(buildAppMenu());

  const entry = resolveFrontendEntry();
  if (entry.url) {
    await mainWindow.loadURL(entry.url);
  } else if (entry.file) {
    await mainWindow.loadFile(entry.file);
  }

  mainWindow.webContents.once("did-finish-load", () => {
    if (pendingOpenFile) {
      forwardOpenFile(pendingOpenFile);
      pendingOpenFile = null;
    }
  });

  mainWindow.on("closed", () => {
    mainWindow = null;
  });
}

// Handle macOS Finder file-association double-clicks
app.on("open-file", (event, filePath) => {
  event.preventDefault();
  forwardOpenFile(filePath);
});

// Single-instance lock so double-clicking .pscribe on Linux/Windows focuses existing window
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on("second-instance", (_event, argv) => {
    const fileArg = argv.find((arg) =>
      /\.(pscribe|musicxml|mxl|mid|midi)$/i.test(arg),
    );
    if (fileArg) {
      forwardOpenFile(fileArg);
    }
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app.whenReady().then(async () => {
    // Pass startup CLI file argument if launched by file association
    const cliFile = process.argv.find((arg) =>
      /\.(pscribe|musicxml|mxl|mid|midi)$/i.test(arg),
    );
    if (cliFile) {
      pendingOpenFile = cliFile;
    }

    registerIpcHandlers();
    await startBackendSidecar();
    await createMainWindow();
  });

  app.on("before-quit", () => {
    stopBackendSidecar();
  });

  app.on("window-all-closed", () => {
    stopBackendSidecar();
    if (process.platform !== "darwin") {
      app.quit();
    }
  });

  process.on("SIGINT", () => {
    stopBackendSidecar();
    app.quit();
  });

  process.on("SIGTERM", () => {
    stopBackendSidecar();
    app.quit();
  });
}
