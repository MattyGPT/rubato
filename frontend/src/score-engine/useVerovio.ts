import { useEffect, useMemo, useRef, useState } from 'react';
import type { ScoreDocument } from '@rubato/schema';
import { compileScoreToMei } from './meiCompiler';
import { buildVerovioOptions } from './presets';
import type { VerovioWorkerRequest, VerovioWorkerResponse } from './verovioWorker';

export interface UseVerovioState {
  pages: string[];
  pageCount: number;
  isReady: boolean;
  isRendering: boolean;
  verovioVersion: string;
  compileMs: number;
  renderTimeMs: number;
  loadTimeMs: number;
  svgRenderTimeMs: number;
  meiXml: string;
  verovioLog: string;
  error: string | null;
}

export function useVerovio(score: ScoreDocument | null): UseVerovioState {
  const workerRef = useRef<Worker | null>(null);
  const latestRequestIdRef = useRef<number>(0);

  const [state, setState] = useState<Omit<UseVerovioState, 'meiXml' | 'compileMs'>>({
    pages: [],
    pageCount: 0,
    isReady: false,
    isRendering: false,
    verovioVersion: '',
    renderTimeMs: 0,
    loadTimeMs: 0,
    svgRenderTimeMs: 0,
    verovioLog: '',
    error: null,
  });

  const compiled = useMemo(() => {
    if (!score) return null;
    return compileScoreToMei(score);
  }, [score]);

  const options = useMemo(() => {
    if (!score || !compiled) return null;
    return buildVerovioOptions(score.pageSetup, compiled.hasManualBreaks);
  }, [score, compiled]);

  // Spawn dedicated Verovio WASM Web Worker once
  useEffect(() => {
    const worker = new Worker(new URL('./verovioWorker.ts', import.meta.url), {
      type: 'module',
    });
    workerRef.current = worker;

    worker.onmessage = (event: MessageEvent<VerovioWorkerResponse>) => {
      const msg = event.data;
      if (msg.type === 'ready') {
        setState((prev) => ({
          ...prev,
          isReady: true,
          verovioVersion: msg.verovioVersion,
        }));
        return;
      }

      if (msg.requestId !== latestRequestIdRef.current) {
        return;
      }

      if (msg.type === 'rendered') {
        setState((prev) => ({
          ...prev,
          pages: msg.result.pages,
          pageCount: msg.result.pageCount,
          isReady: true,
          isRendering: false,
          verovioVersion: msg.result.verovioVersion,
          renderTimeMs: msg.result.renderTimeMs,
          loadTimeMs: msg.result.loadTimeMs,
          svgRenderTimeMs: msg.result.svgRenderTimeMs,
          verovioLog: msg.result.log,
          error: null,
        }));
      } else if (msg.type === 'error') {
        setState((prev) => ({
          ...prev,
          isRendering: false,
          error: msg.message,
        }));
      }
    };

    worker.onerror = (err) => {
      setState((prev) => ({
        ...prev,
        isRendering: false,
        error: err.message || 'Verovio worker crashed',
      }));
    };

    const warmupReq: VerovioWorkerRequest = { type: 'warmup', requestId: 0 };
    worker.postMessage(warmupReq);

    return () => {
      worker.terminate();
      workerRef.current = null;
    };
  }, []);

  // Dispatch engraving job whenever MEI or PageSetup options change
  useEffect(() => {
    const worker = workerRef.current;
    if (!worker || !compiled || !options) return;

    const requestId = ++latestRequestIdRef.current;
    setState((prev) => ({ ...prev, isRendering: true, error: null }));

    const req: VerovioWorkerRequest = {
      type: 'render',
      requestId,
      meiXml: compiled.meiXml,
      options,
    };
    worker.postMessage(req);
  }, [compiled, options]);

  return {
    ...state,
    meiXml: compiled?.meiXml ?? '',
    compileMs: compiled?.compileMs ?? 0,
  };
}
