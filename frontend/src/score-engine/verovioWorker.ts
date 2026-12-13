import { engraveMei, getVerovioToolkit, type EngravingResult } from './verovioCore';
import type { VerovioRenderOptions } from './presets';

export type VerovioWorkerRequest =
  | { type: 'warmup'; requestId: number }
  | {
      type: 'render';
      requestId: number;
      meiXml: string;
      options: VerovioRenderOptions;
    };

export type VerovioWorkerResponse =
  | {
      type: 'ready';
      requestId: number;
      verovioVersion: string;
      initTimeMs: number;
    }
  | {
      type: 'rendered';
      requestId: number;
      result: EngravingResult;
    }
  | {
      type: 'error';
      requestId: number;
      message: string;
    };

const WARMUP_MEI = `<?xml version="1.0" encoding="UTF-8"?>
<mei xmlns="http://www.music-encoding.org/ns/mei" meiversion="5.1">
  <music><body><mdiv><score>
    <scoreDef><staffGrp><staffDef n="1" lines="5" clef.shape="G" clef.line="2"/></staffGrp></scoreDef>
    <section><measure n="1"><staff n="1"><layer n="1"><note pname="c" oct="4" dur="4"/></layer></staff></measure></section>
  </score></mdiv></body></music>
</mei>`;

const ctx = self as unknown as DedicatedWorkerGlobalScope;

ctx.onmessage = async (event: MessageEvent<VerovioWorkerRequest>) => {
  const msg = event.data;

  try {
    if (msg.type === 'warmup') {
      const t0 = performance.now();
      const tk = await getVerovioToolkit();
      // Prime SMuFL font & SVG renderer caches so the first score render runs at warm speed
      tk.setOptions({ font: 'Leland', mmOutput: true, scale: 100 });
      tk.loadData(WARMUP_MEI);
      tk.renderToSVG(1);
      const initTimeMs = Math.round((performance.now() - t0) * 100) / 100;
      const response: VerovioWorkerResponse = {
        type: 'ready',
        requestId: msg.requestId,
        verovioVersion: tk.getVersion(),
        initTimeMs,
      };
      ctx.postMessage(response);
      return;
    }

    if (msg.type === 'render') {
      const result = await engraveMei(msg.meiXml, msg.options);
      const response: VerovioWorkerResponse = {
        type: 'rendered',
        requestId: msg.requestId,
        result,
      };
      ctx.postMessage(response);
    }
  } catch (err) {
    const response: VerovioWorkerResponse = {
      type: 'error',
      requestId: msg.requestId,
      message: err instanceof Error ? err.message : String(err),
    };
    ctx.postMessage(response);
  }
};
