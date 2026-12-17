import createVerovioModule from 'verovio/wasm';
import { VerovioToolkit } from 'verovio/esm';
import type { VerovioRenderOptions } from './presets';

export interface EngravingResult {
  pages: string[];
  pageCount: number;
  verovioVersion: string;
  renderTimeMs: number;
  loadTimeMs: number;
  svgRenderTimeMs: number;
  log: string;
}

let toolkitPromise: Promise<VerovioToolkit> | null = null;

export async function getVerovioToolkit(): Promise<VerovioToolkit> {
  if (!toolkitPromise) {
    toolkitPromise = (async () => {
      const mod = await createVerovioModule();
      return new VerovioToolkit(mod);
    })();
  }
  return toolkitPromise;
}

/**
 * Engraves MEI 5.1 XML into per-page semantic SVG strings using Verovio 6.x WASM.
 * Measures wall-clock engraving latency (excluding one-time WASM bootstrap).
 */
export async function engraveMei(
  meiXml: string,
  options: VerovioRenderOptions,
): Promise<EngravingResult> {
  const tk = await getVerovioToolkit();

  const tStart = performance.now();
  tk.resetOptions();
  tk.setOptions(options as unknown as Record<string, unknown>);

  const loaded = tk.loadData(meiXml);
  const tAfterLoad = performance.now();

  if (!loaded) {
    const log = tk.getLog();
    throw new Error(`Verovio failed to load MEI data: ${log || 'unknown error'}`);
  }

  const pageCount = tk.getPageCount();
  const pages: string[] = [];
  for (let p = 1; p <= pageCount; p++) {
    const svg = tk
      .renderToSVG(p)
      .replace(/__P__/g, String(p))
      .replace(/__N__/g, String(pageCount));
    pages.push(svg);
  }
  const tEnd = performance.now();

  const log = tk.getLog();
  return {
    pages,
    pageCount,
    verovioVersion: tk.getVersion(),
    loadTimeMs: Math.round((tAfterLoad - tStart) * 100) / 100,
    svgRenderTimeMs: Math.round((tEnd - tAfterLoad) * 100) / 100,
    renderTimeMs: Math.round((tEnd - tStart) * 100) / 100,
    log,
  };
}
