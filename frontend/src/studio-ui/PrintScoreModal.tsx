import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  FileDown,
  Loader2,
  Printer,
  RefreshCw,
  X,
} from 'lucide-react';
import type { PageSetup, ScoreMetadata } from '@rubato/schema';
import {
  getPlatformBridge,
  saveBlobViaBridgeOrBrowser,
  uint8ArrayToBase64,
  type PrinterInfo,
} from '@/data/apiClient';
import { PAPER_PRESETS } from '@/score-engine/presets';
import { exportSvgsToVectorPdf } from '@/score-engine/vectorPdfExport';

export const SAVE_PDF_DESTINATION = '__SAVE_PDF__';

const PAGE_RANGE_REGEX = /^\d+(?:-\d+)?(?:\s*,\s*\d+(?:-\d+)?)*$/;

export interface ParsedPageRange {
  valid: boolean;
  indices: number[];
  normalized: string;
  error?: string;
}

export function parsePrintPageRange(raw: string, pageCount: number): ParsedPageRange {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { valid: false, indices: [], normalized: '', error: 'Enter pages (e.g. 1-4, 6).' };
  }
  if (!PAGE_RANGE_REGEX.test(trimmed)) {
    return {
      valid: false,
      indices: [],
      normalized: '',
      error: 'Use numbers and ranges like 1-3, 5.',
    };
  }
  if (pageCount <= 0) {
    return { valid: false, indices: [], normalized: '', error: 'No engraved pages ready.' };
  }

  const parts = trimmed.split(',').map((p) => p.trim());
  const selected = new Set<number>();
  const normalizedParts: string[] = [];

  for (const part of parts) {
    if (part.includes('-')) {
      const [startStr, endStr] = part.split('-');
      const start = Number.parseInt(startStr, 10);
      const end = Number.parseInt(endStr, 10);
      if (start < 1 || end < 1 || start > pageCount || end > pageCount) {
        return {
          valid: false,
          indices: [],
          normalized: '',
          error: `Pages must be between 1 and ${pageCount}.`,
        };
      }
      if (start > end) {
        return {
          valid: false,
          indices: [],
          normalized: '',
          error: `Invalid range ${start}-${end} (start > end).`,
        };
      }
      for (let p = start; p <= end; p++) {
        selected.add(p - 1);
      }
      normalizedParts.push(start === end ? `${start}` : `${start}-${end}`);
    } else {
      const pageNum = Number.parseInt(part, 10);
      if (pageNum < 1 || pageNum > pageCount) {
        return {
          valid: false,
          indices: [],
          normalized: '',
          error: `Pages must be between 1 and ${pageCount}.`,
        };
      }
      selected.add(pageNum - 1);
      normalizedParts.push(`${pageNum}`);
    }
  }

  return {
    valid: true,
    indices: Array.from(selected).sort((a, b) => a - b),
    normalized: normalizedParts.join(','),
  };
}

export interface PrintScoreModalProps {
  open: boolean;
  svgPages: string[];
  pageSetup: PageSetup;
  metadata: ScoreMetadata;
  onClose: () => void;
  onNotify?: (kind: 'success' | 'error' | 'info', title: string, detail?: string) => void;
}

export const PrintScoreModal: React.FC<PrintScoreModalProps> = ({
  open,
  svgPages,
  pageSetup,
  metadata,
  onClose,
  onNotify,
}) => {
  const [printers, setPrinters] = useState<PrinterInfo[]>([]);
  const [loadingPrinters, setLoadingPrinters] = useState(false);
  const [destination, setDestination] = useState<string>(SAVE_PDF_DESTINATION);
  const [pageScope, setPageScope] = useState<'all' | 'custom'>('all');
  const [pageRangeInput, setPageRangeInput] = useState<string>('');
  const [copies, setCopies] = useState<number>(1);
  const [duplex, setDuplex] = useState<'none' | 'long-edge' | 'short-edge'>('none');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isSavingPdf, setIsSavingPdf] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

  const pageCount = svgPages.length;
  const isSavePdfSelected = destination === SAVE_PDF_DESTINATION;

  const refreshPrinters = useCallback(async (preserveSelection = false) => {
    const bridge = getPlatformBridge();
    if (typeof bridge?.getPrinters !== 'function') {
      setPrinters([]);
      setDestination(SAVE_PDF_DESTINATION);
      return;
    }
    setLoadingPrinters(true);
    try {
      const list = (await bridge.getPrinters()) ?? [];
      setPrinters(list);
      setDestination((prev) => {
        if (preserveSelection && prev !== SAVE_PDF_DESTINATION) {
          if (list.some((p) => p.name === prev)) return prev;
        }
        const defaultPrinter = list.find((p) => p.isDefault) ?? list[0];
        return defaultPrinter ? defaultPrinter.name : SAVE_PDF_DESTINATION;
      });
    } catch {
      setPrinters([]);
      setDestination(SAVE_PDF_DESTINATION);
    } finally {
      setLoadingPrinters(false);
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    setErrorMessage(null);
    setStatusMessage(null);
    void refreshPrinters(false);
  }, [open, refreshPrinters]);

  const parsedRange = useMemo(() => {
    if (pageScope === 'all') {
      return {
        valid: pageCount > 0,
        indices: svgPages.map((_, idx) => idx),
        normalized: '',
      };
    }
    return parsePrintPageRange(pageRangeInput, pageCount);
  }, [pageScope, pageRangeInput, pageCount, svgPages]);

  const paperLabel =
    pageSetup.paperSize === 'custom'
      ? `Custom (${pageSetup.widthMm} × ${pageSetup.heightMm} mm)`
      : (PAPER_PRESETS[pageSetup.paperSize]?.label ?? pageSetup.paperSize);
  const selectedPrinterInfo = useMemo(
    () => printers.find((p) => p.name === destination) ?? null,
    [printers, destination],
  );

  const buildPdfSlug = useCallback(() => {
    return (
      (metadata.title || 'rubato-score')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '') || 'rubato-score'
    );
  }, [metadata.title]);

  const handleSaveVectorPdf = useCallback(async () => {
    if (pageCount === 0 || isSavingPdf || isSubmitting) return;
    if (pageScope === 'custom' && !parsedRange.valid) {
      setErrorMessage(parsedRange.error ?? 'Invalid page range.');
      return;
    }

    setErrorMessage(null);
    setStatusMessage(null);
    setIsSavingPdf(true);
    try {
      const pagesToExport =
        pageScope === 'custom'
          ? parsedRange.indices.map((i) => svgPages[i]).filter(Boolean)
          : svgPages;

      const result = await exportSvgsToVectorPdf({
        svgPages: pagesToExport,
        pageSetup,
        metadata,
      });

      const pdfBlob = new Blob([new Uint8Array(result.bytes)], { type: 'application/pdf' });
      const saved = await saveBlobViaBridgeOrBrowser(pdfBlob, `${buildPdfSlug()}.pdf`, [
        { name: 'Vector PDF', extensions: ['pdf'] },
      ]);
      if (saved.canceled) return;

      const kb = Math.round(result.bytes.byteLength / 1024);
      const detail =
        saved.filePath ||
        `${result.widthMm} × ${result.heightMm} mm · ${pageSetup.musicFont} SMuFL · ${result.exportTimeMs} ms`;
      onNotify?.(
        'success',
        `Vector PDF saved (${result.pageCount} ${result.pageCount === 1 ? 'page' : 'pages'}, ${kb} KB)`,
        detail,
      );
      onClose();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setErrorMessage(`Vector PDF export failed: ${msg}`);
      onNotify?.('error', 'Vector PDF export failed', msg);
    } finally {
      setIsSavingPdf(false);
    }
  }, [
    pageCount,
    isSavingPdf,
    isSubmitting,
    pageScope,
    parsedRange,
    svgPages,
    pageSetup,
    metadata,
    buildPdfSlug,
    onNotify,
    onClose,
  ]);

  const handlePrimarySubmit = useCallback(async () => {
    if (isSavePdfSelected) {
      await handleSaveVectorPdf();
      return;
    }
    if (pageCount === 0 || isSubmitting || isSavingPdf) return;
    if (pageScope === 'custom' && !parsedRange.valid) {
      setErrorMessage(parsedRange.error ?? 'Invalid page range.');
      return;
    }

    const bridge = getPlatformBridge();
    if (typeof bridge?.printPdfDocument !== 'function') {
      await handleSaveVectorPdf();
      return;
    }

    setErrorMessage(null);
    setStatusMessage(null);
    setIsSubmitting(true);
    try {
      const result = await exportSvgsToVectorPdf({
        svgPages,
        pageSetup,
        metadata,
      });
      const clampedCopies = Math.max(1, Math.min(99, Math.round(copies) || 1));
      const base64Data = uint8ArrayToBase64(result.bytes);
      const printRes = await bridge.printPdfDocument({
        base64Data,
        title: metadata.title || 'Rubato Score',
        printerName: destination,
        copies: clampedCopies,
        pageRange: pageScope === 'custom' ? parsedRange.normalized : undefined,
        duplex,
      });

      if (!printRes.ok) {
        const errText = printRes.error || 'Printer rejected print job.';
        setErrorMessage(errText);
        onNotify?.('error', 'Print failed', errText);
        return;
      }

      const printerLabel =
        selectedPrinterInfo?.displayName || printRes.printerName || destination;
      const summary =
        printRes.jobInfo ||
        `${parsedRange.indices.length} ${parsedRange.indices.length === 1 ? 'page' : 'pages'} · ${clampedCopies} ${clampedCopies === 1 ? 'copy' : 'copies'}`;
      setStatusMessage(`Sent to ${printerLabel}`);
      onNotify?.('success', `Sent score to ${printerLabel}`, summary);
      onClose();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setErrorMessage(`Printing failed: ${msg}`);
      onNotify?.('error', 'Print failed', msg);
    } finally {
      setIsSubmitting(false);
    }
  }, [
    isSavePdfSelected,
    handleSaveVectorPdf,
    pageCount,
    isSubmitting,
    isSavingPdf,
    pageScope,
    parsedRange,
    svgPages,
    pageSetup,
    metadata,
    copies,
    destination,
    duplex,
    selectedPrinterInfo,
    onNotify,
    onClose,
  ]);

  const handleSystemPrintDialog = useCallback(async () => {
    setErrorMessage(null);
    const bridge = getPlatformBridge();
    if (typeof bridge?.printNative === 'function') {
      try {
        const res = await bridge.printNative();
        if (!res.ok && res.error && res.error.toLowerCase() !== 'cancelled') {
          setErrorMessage(res.error);
          onNotify?.('error', 'System Print Dialog failed', res.error);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        setErrorMessage(msg);
      }
      return;
    }
    window.print();
  }, [onNotify]);

  if (!open) return null;

  const busy = isSubmitting || isSavingPdf;
  const effectivePageCount =
    pageScope === 'custom' && parsedRange.valid ? parsedRange.indices.length : pageCount;

  return (
    <div
      className="no-print fixed inset-0 z-50 flex items-center justify-center bg-black/65 p-4 backdrop-blur-[2px]"
      onClick={(e) => {
        if (e.target === e.currentTarget && !busy) onClose();
      }}
      data-testid="print-score-modal"
    >
      <div className="w-full max-w-lg overflow-hidden rounded-xl border border-[#2A2F3D] bg-[#171A21] shadow-2xl">
        {/* Header */}
        <div className="flex items-center justify-between border-b border-[#2A2F3D] bg-[#13161D] px-5 py-3.5">
          <div className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 items-center justify-center rounded-lg border border-[#E5A93C]/35 bg-[#E5A93C]/12 text-[#E5A93C]">
              <Printer className="h-4 w-4" />
            </div>
            <div>
              <h2 className="text-[14px] font-semibold text-[#E8EAF0]">Print Score</h2>
              <p className="text-[11px] text-[#98A0B3] truncate max-w-[320px]">
                {metadata.title || 'Untitled Piano Piece'}
                {metadata.composer ? ` · ${metadata.composer}` : ''}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={busy}
            aria-label="Close print dialog"
            data-testid="print-modal-close-btn"
            className="rounded-md p-1.5 text-[#98A0B3] transition hover:bg-[#212530] hover:text-[#E8EAF0] disabled:opacity-40"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Body */}
        <div className="space-y-4 px-5 py-4">
          {/* Destination */}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between">
              <label
                htmlFor="print-destination-select"
                className="text-[11px] font-semibold uppercase tracking-wider text-[#98A0B3]"
              >
                Destination
              </label>
              <button
                type="button"
                onClick={() => void refreshPrinters(true)}
                disabled={loadingPrinters || busy}
                data-testid="print-refresh-printers-btn"
                className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-[#98A0B3] transition hover:bg-[#212530] hover:text-[#E8EAF0] disabled:opacity-40"
                title="Rescan available printers"
              >
                <RefreshCw className={`h-3 w-3 ${loadingPrinters ? 'animate-spin' : ''}`} />
                Refresh
              </button>
            </div>
            <select
              id="print-destination-select"
              data-testid="print-destination-select"
              value={destination}
              onChange={(e) => {
                setDestination(e.target.value);
                setErrorMessage(null);
              }}
              disabled={busy}
              className="w-full rounded-lg border border-[#2A2F3D] bg-[#101217] px-3 py-2 text-[13px] text-[#E8EAF0] outline-none focus:border-[#E5A93C]"
            >
              {printers.map((p) => (
                <option key={p.name} value={p.name}>
                  {p.displayName || p.name}
                  {p.isDefault ? ' (Default)' : ''}
                </option>
              ))}
              <option value={SAVE_PDF_DESTINATION}>Save as Vector PDF…</option>
            </select>
            {printers.length === 0 && !loadingPrinters && (
              <p className="text-[11px] text-[#7D8599]">
                No direct CUPS printers detected in this session — save a crisp Vector PDF or use
                System Print Dialog below.
              </p>
            )}
          </div>

          {/* Pages */}
          <div className="space-y-2">
            <span className="block text-[11px] font-semibold uppercase tracking-wider text-[#98A0B3]">
              Pages
            </span>
            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={() => {
                  setPageScope('all');
                  setErrorMessage(null);
                }}
                disabled={busy}
                data-testid="print-pages-all-btn"
                className={`rounded-lg border px-3 py-1.5 text-[12px] font-medium transition ${
                  pageScope === 'all'
                    ? 'border-[#E5A93C]/70 bg-[#E5A93C]/12 text-[#F5D28B]'
                    : 'border-[#2A2F3D] bg-[#101217] text-[#98A0B3] hover:border-[#3A4154] hover:text-[#E8EAF0]'
                }`}
              >
                All ({pageCount > 0 ? `1–${pageCount}` : '0'})
              </button>
              <button
                type="button"
                onClick={() => {
                  setPageScope('custom');
                  if (!pageRangeInput && pageCount > 0) {
                    setPageRangeInput(pageCount > 1 ? `1-${pageCount}` : '1');
                  }
                  setErrorMessage(null);
                }}
                disabled={busy}
                data-testid="print-pages-custom-btn"
                className={`rounded-lg border px-3 py-1.5 text-[12px] font-medium transition ${
                  pageScope === 'custom'
                    ? 'border-[#E5A93C]/70 bg-[#E5A93C]/12 text-[#F5D28B]'
                    : 'border-[#2A2F3D] bg-[#101217] text-[#98A0B3] hover:border-[#3A4154] hover:text-[#E8EAF0]'
                }`}
              >
                Custom Range
              </button>
            </div>
            {pageScope === 'custom' && (
              <div className="space-y-1">
                <input
                  type="text"
                  value={pageRangeInput}
                  onChange={(e) => {
                    setPageRangeInput(e.target.value);
                    setErrorMessage(null);
                  }}
                  placeholder={`e.g. 1-${Math.min(4, Math.max(1, pageCount))}${pageCount >= 6 ? ', 6' : ''}`}
                  data-testid="print-page-range-input"
                  disabled={busy}
                  className="font-mono-tabular w-full rounded-lg border border-[#2A2F3D] bg-[#101217] px-3 py-1.5 text-[12.5px] text-[#E8EAF0] placeholder-[#5F677A] outline-none focus:border-[#E5A93C]"
                />
                {!parsedRange.valid && parsedRange.error && (
                  <p className="text-[11px] text-rose-400">{parsedRange.error}</p>
                )}
              </div>
            )}
          </div>

          {/* Copies & Two-Sided */}
          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <label
                htmlFor="print-copies-input"
                className="block text-[11px] font-semibold uppercase tracking-wider text-[#98A0B3]"
              >
                Copies
              </label>
              <input
                id="print-copies-input"
                type="number"
                min={1}
                max={99}
                value={copies}
                onChange={(e) => {
                  const n = Number.parseInt(e.target.value, 10);
                  setCopies(Number.isFinite(n) ? Math.max(1, Math.min(99, n)) : 1);
                }}
                disabled={busy || isSavePdfSelected}
                data-testid="print-copies-input"
                className="font-mono-tabular w-full rounded-lg border border-[#2A2F3D] bg-[#101217] px-3 py-2 text-[13px] text-[#E8EAF0] outline-none focus:border-[#E5A93C] disabled:opacity-45"
              />
            </div>

            <div className="space-y-1.5">
              <label
                htmlFor="print-duplex-select"
                className="block text-[11px] font-semibold uppercase tracking-wider text-[#98A0B3]"
              >
                Two-Sided
              </label>
              <select
                id="print-duplex-select"
                value={duplex}
                onChange={(e) =>
                  setDuplex(e.target.value as 'none' | 'long-edge' | 'short-edge')
                }
                disabled={busy || isSavePdfSelected}
                data-testid="print-duplex-select"
                className="w-full rounded-lg border border-[#2A2F3D] bg-[#101217] px-3 py-2 text-[13px] text-[#E8EAF0] outline-none focus:border-[#E5A93C] disabled:opacity-45"
              >
                <option value="none">One-Sided</option>
                <option value="long-edge">Long Edge (Book)</option>
                <option value="short-edge">Short Edge</option>
              </select>
            </div>
          </div>

          {/* Summary Pill */}
          <div
            data-testid="print-summary-pill"
            className="rounded-lg border border-[#2A2F3D] bg-[#101217]/80 px-3.5 py-2.5 text-[11.5px]"
          >
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[#D6DBE7] font-medium">
              <span className="font-mono-tabular text-[#E5A93C]">
                {effectivePageCount} {effectivePageCount === 1 ? 'page' : 'pages'}
              </span>
              <span className="text-[#4B5366]">·</span>
              <span>{paperLabel}</span>
              <span className="text-[#4B5366]">·</span>
              <span>{pageSetup.musicFont} SMuFL</span>
            </div>
            <p className="mt-1 text-[11px] text-[#8E96A9]">
              Prints crisp true-vector notation — halos, playhead &amp; UI excluded.
            </p>
          </div>

          {errorMessage && (
            <div className="flex items-start gap-2 rounded-lg border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-[12px] text-rose-200">
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
              <span>{errorMessage}</span>
            </div>
          )}

          {statusMessage && (
            <div className="flex items-center gap-2 rounded-lg border border-emerald-500/40 bg-emerald-500/10 px-3 py-2 text-[12px] text-emerald-200">
              <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-400" />
              <span>{statusMessage}</span>
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[#2A2F3D] bg-[#13161D] px-5 py-3.5">
          <button
            type="button"
            onClick={() => void handleSystemPrintDialog()}
            disabled={busy || pageCount === 0}
            data-testid="print-system-dialog-btn"
            className="rounded-lg border border-[#2A2F3D] bg-[#171A21] px-3 py-1.5 text-[12px] font-medium text-[#B8C0D2] transition hover:border-[#3A4154] hover:text-[#E8EAF0] disabled:opacity-40"
          >
            System Print Dialog
          </button>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => void handleSaveVectorPdf()}
              disabled={busy || pageCount === 0 || (pageScope === 'custom' && !parsedRange.valid)}
              data-testid="print-save-pdf-btn"
              className="inline-flex items-center gap-1.5 rounded-lg border border-[#2A2F3D] bg-[#212530] px-3 py-1.5 text-[12px] font-medium text-[#E8EAF0] transition hover:border-[#E5A93C]/50 hover:bg-[#282D3B] disabled:opacity-40"
            >
              {isSavingPdf ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin text-[#E5A93C]" />
              ) : (
                <FileDown className="h-3.5 w-3.5 text-[#E5A93C]" />
              )}
              Save as PDF…
            </button>

            <button
              type="button"
              onClick={() => void handlePrimarySubmit()}
              disabled={busy || pageCount === 0 || (pageScope === 'custom' && !parsedRange.valid)}
              data-testid="print-submit-btn"
              className="inline-flex items-center gap-1.5 rounded-lg bg-[#E5A93C] px-4 py-1.5 text-[12.5px] font-semibold text-[#101217] transition hover:bg-[#F0BA54] disabled:opacity-40"
            >
              {isSubmitting || (isSavePdfSelected && isSavingPdf) ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Printer className="h-3.5 w-3.5" />
              )}
              {isSavePdfSelected ? 'Save as Vector PDF…' : 'Print'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
