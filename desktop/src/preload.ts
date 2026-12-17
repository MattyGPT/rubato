/**
 * Rubato Desktop Shell — Secure Context-Isolated Preload Bridge
 *
 * Exposes `window.__RUBATO_BRIDGE__` implementing the `PlatformBridge` contract
 * under `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`,
 * keeping `frontend/` 100% decoupled from Electron internals.
 */

import { contextBridge, ipcRenderer, type IpcRendererEvent } from "electron";

export interface RubatoFileFilter {
  name: string;
  extensions: string[];
}

export interface BridgeInfo {
  apiBaseUrl: string;
  authToken: string;
  platform: string;
  isDesktop: true;
}

export interface PrintToPdfOptions {
  defaultFilename?: string;
  title?: string;
  pageSize?: "Letter" | "A4" | "A5" | { width: number; height: number };
  landscape?: boolean;
  savePath?: string;
  skipDialog?: boolean;
}

export interface PrintToPdfResult {
  canceled: boolean;
  saved: boolean;
  filePath?: string;
  savedPath?: string;
  base64?: string;
  byteLength: number;
}

export interface PrinterInfo {
  name: string;
  displayName: string;
  description: string;
  status: number;
  isDefault: boolean;
}

export interface PrintPdfDocumentOptions {
  base64Data: string;
  title?: string;
  printerName?: string;
  copies?: number;
  pageRange?: string;
  duplex?: "none" | "long-edge" | "short-edge";
}

export interface PrintPdfDocumentResult {
  ok: boolean;
  jobInfo?: string;
  printerName?: string;
  error?: string;
}

export interface SaveBinaryFileOptions {
  defaultFilename?: string;
  defaultPath?: string;
  title?: string;
  filters?: RubatoFileFilter[];
  base64Data: string;
}

export interface SaveBinaryFileResult {
  canceled: boolean;
  saved: boolean;
  filePath?: string;
  savedPath?: string;
  byteLength: number;
}

export interface OpenFilePayload {
  canceled?: boolean;
  path: string;
  filename: string;
  base64Data?: string;
}

export type RubatoMenuAction =
  | "new-song"
  | "open-file"
  | "save"
  | "snapshots"
  | "export-pdf"
  | "print"
  | "toggle-roll"
  | "toggle-play"
  | "record"
  | "flip-ab"
  | "shortcuts"
  | "about";

export interface RubatoPlatformBridge {
  readonly isDesktop: true;
  readonly platform: string;
  getBridgeInfo: () => Promise<BridgeInfo>;
  getApiBaseUrl: () => string;
  getAuthToken: () => string;
  printToPDF: (opts?: PrintToPdfOptions) => Promise<PrintToPdfResult>;
  printToPdf: (opts?: PrintToPdfOptions) => Promise<PrintToPdfResult>;
  getPrinters: () => Promise<PrinterInfo[]>;
  printPdfDocument: (opts: PrintPdfDocumentOptions) => Promise<PrintPdfDocumentResult>;
  printNative: () => Promise<{ ok: boolean; error?: string }>;
  saveBinaryFile: (opts: SaveBinaryFileOptions) => Promise<SaveBinaryFileResult>;
  openFileDialog: (opts?: {
    title?: string;
    filters?: RubatoFileFilter[];
  }) => Promise<OpenFilePayload | null>;
  saveFileDialog: (opts?: {
    title?: string;
    defaultPath?: string;
    filters?: RubatoFileFilter[];
  }) => Promise<string | null>;
  openExternal: (url: string) => Promise<void>;
  onMenuAction: (callback: (action: RubatoMenuAction) => void) => () => void;
  onOpenFile: (callback: (payload: OpenFilePayload) => void) => () => void;
  onOpenExternalFile: (callback: (filePath: string) => void) => () => void;
}

// Fetch bridge metadata synchronously once at preload time so React's very first
// render immediately has the loopback API URL, 256-bit auth token, and platform.
const initialInfo = (ipcRenderer.sendSync("rubato:get-bridge-info-sync") ?? {
  apiBaseUrl: "",
  authToken: "",
  platform: process.platform,
  isDesktop: true,
}) as BridgeInfo;

const invokePrintToPdf = (opts?: PrintToPdfOptions): Promise<PrintToPdfResult> =>
  ipcRenderer.invoke("rubato:print-to-pdf", opts);

const bridge: RubatoPlatformBridge = {
  isDesktop: true,
  platform: initialInfo.platform,
  getBridgeInfo: () => ipcRenderer.invoke("rubato:get-bridge-info"),
  getApiBaseUrl: () => initialInfo.apiBaseUrl,
  getAuthToken: () => initialInfo.authToken,
  printToPDF: invokePrintToPdf,
  printToPdf: invokePrintToPdf,
  getPrinters: () => ipcRenderer.invoke("rubato:get-printers"),
  printPdfDocument: (opts) => ipcRenderer.invoke("rubato:print-pdf-document", opts),
  printNative: () => ipcRenderer.invoke("rubato:print-native"),
  saveBinaryFile: (opts) => ipcRenderer.invoke("rubato:save-binary-file", opts),
  openFileDialog: (opts) => ipcRenderer.invoke("rubato:open-file-dialog", opts),
  saveFileDialog: (opts) => ipcRenderer.invoke("rubato:save-file-dialog", opts),
  openExternal: (url) => ipcRenderer.invoke("rubato:open-external", url),
  onMenuAction: (callback) => {
    const handler = (_event: IpcRendererEvent, action: RubatoMenuAction) => {
      callback(action);
    };
    ipcRenderer.on("rubato:menu-action", handler);
    return () => {
      ipcRenderer.removeListener("rubato:menu-action", handler);
    };
  },
  onOpenFile: (callback) => {
    const handler = (_event: IpcRendererEvent, payload: OpenFilePayload) => {
      callback(payload);
    };
    ipcRenderer.on("rubato:open-file", handler);
    return () => {
      ipcRenderer.removeListener("rubato:open-file", handler);
    };
  },
  onOpenExternalFile: (callback) => {
    const handler = (_event: IpcRendererEvent, payload: OpenFilePayload | string) => {
      const filePath = typeof payload === "string" ? payload : payload.path;
      if (filePath) {
        callback(filePath);
      }
    };
    ipcRenderer.on("rubato:open-file", handler);
    return () => {
      ipcRenderer.removeListener("rubato:open-file", handler);
    };
  },
};

contextBridge.exposeInMainWorld("__RUBATO_BRIDGE__", bridge);
