/**
 * Rubato Desktop Shell (M6) — Secure Context-Isolated Preload Bridge
 *
 * Exposes `window.__RUBATO_BRIDGE__` implementing the `PlatformBridge` contract
 * so `frontend/` stays 100% decoupled from Electron APIs.
 */

import { contextBridge, ipcRenderer } from "electron";

interface BridgeInfo {
  apiBaseUrl: string;
  authToken: string;
  platform: string;
  isDesktop: boolean;
}

let cachedInfo: BridgeInfo | null = null;
const infoPromise: Promise<BridgeInfo> = ipcRenderer
  .invoke("rubato:get-bridge-info")
  .then((info: BridgeInfo) => {
    cachedInfo = info;
    return info;
  });

export interface RubatoPlatformBridge {
  isDesktop: () => boolean;
  getBridgeInfo: () => Promise<BridgeInfo>;
  getApiBaseUrl: () => string | null;
  getAuthToken: () => string | null;
  openFileDialog: (opts?: {
    title?: string;
    filters?: Array<{ name: string; extensions: string[] }>;
  }) => Promise<string | null>;
  saveFileDialog: (opts?: {
    title?: string;
    defaultPath?: string;
    filters?: Array<{ name: string; extensions: string[] }>;
  }) => Promise<string | null>;
  printToPdf: (opts?: {
    pageSize?: "Letter" | "A4" | "A5" | { width: number; height: number };
    landscape?: boolean;
    savePath?: string;
  }) => Promise<{ savedPath?: string; base64?: string; byteLength: number }>;
  openExternal: (url: string) => Promise<void>;
  onOpenExternalFile: (callback: (filePath: string) => void) => () => void;
}

const bridge: RubatoPlatformBridge = {
  isDesktop: () => true,
  getBridgeInfo: () => infoPromise,
  getApiBaseUrl: () => cachedInfo?.apiBaseUrl ?? null,
  getAuthToken: () => cachedInfo?.authToken ?? null,
  openFileDialog: (opts) => ipcRenderer.invoke("rubato:open-file-dialog", opts),
  saveFileDialog: (opts) => ipcRenderer.invoke("rubato:save-file-dialog", opts),
  printToPdf: (opts) => ipcRenderer.invoke("rubato:print-to-pdf", opts),
  openExternal: (url) => ipcRenderer.invoke("rubato:open-external", url),
  onOpenExternalFile: (callback) => {
    const handler = (_event: Electron.IpcRendererEvent, filePath: string) => {
      callback(filePath);
    };
    ipcRenderer.on("rubato:open-external-file", handler);
    return () => {
      ipcRenderer.removeListener("rubato:open-external-file", handler);
    };
  },
};

contextBridge.exposeInMainWorld("__RUBATO_BRIDGE__", bridge);
