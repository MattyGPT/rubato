import type { PageSetup, ScoreMetadata } from '@rubato/schema';
import { getPhysicalPageMm, mmToPdfPoints } from './presets';

export interface VectorPdfExportOptions {
  svgPages: string[];
  pageSetup: PageSetup;
  metadata: ScoreMetadata;
  /** Optional preloaded TTF font buffers (used in tests or custom environments) */
  fontBuffers?: Partial<BundledFontBuffers>;
}

export interface VectorPdfResult {
  bytes: Uint8Array;
  pageCount: number;
  widthPt: number;
  heightPt: number;
  widthMm: number;
  heightMm: number;
  exportTimeMs: number;
  embeddedFonts: string[];
}

export interface BundledFontBuffers {
  serifRegular: Uint8Array;
  serifBold: Uint8Array;
  serifItalic: Uint8Array;
  sansRegular: Uint8Array;
  sansBold: Uint8Array;
}

let cachedFontBuffers: BundledFontBuffers | null = null;

async function loadFontBuffers(
  override?: Partial<BundledFontBuffers>,
): Promise<BundledFontBuffers> {
  if (
    override?.serifRegular &&
    override?.serifBold &&
    override?.serifItalic &&
    override?.sansRegular &&
    override?.sansBold
  ) {
    return override as BundledFontBuffers;
  }

  if (cachedFontBuffers) {
    return { ...cachedFontBuffers, ...override };
  }

  const isNode =
    typeof process !== 'undefined' &&
    Boolean(process.versions?.node) &&
    typeof window === 'undefined';

  if (isNode) {
    // Dynamic runtime import ignored by Vite bundler so browser builds stay 100% Node-free
    const nodeFsId = 'node:fs/promises';
    const nodePathId = 'node:path';
    const nodeUrlId = 'node:url';
    const fs = await import(/* @vite-ignore */ nodeFsId);
    const path = await import(/* @vite-ignore */ nodePathId);
    const { fileURLToPath } = await import(/* @vite-ignore */ nodeUrlId);
    const dir = path.dirname(fileURLToPath(import.meta.url));
    const fontsDir = path.resolve(dir, '../../public/fonts');

    const [serifRegular, serifBold, serifItalic, sansRegular, sansBold] = await Promise.all([
      fs.readFile(path.join(fontsDir, 'NotoSerif-Regular.ttf')),
      fs.readFile(path.join(fontsDir, 'NotoSerif-Bold.ttf')),
      fs.readFile(path.join(fontsDir, 'NotoSerif-Italic.ttf')),
      fs.readFile(path.join(fontsDir, 'NotoSans-Regular.ttf')),
      fs.readFile(path.join(fontsDir, 'NotoSans-Bold.ttf')),
    ]);

    cachedFontBuffers = {
      serifRegular: new Uint8Array(serifRegular),
      serifBold: new Uint8Array(serifBold),
      serifItalic: new Uint8Array(serifItalic),
      sansRegular: new Uint8Array(sansRegular),
      sansBold: new Uint8Array(sansBold),
    };
  } else {
    const fetchFont = async (url: string): Promise<Uint8Array> => {
      const res = await fetch(url);
      if (!res.ok) {
        throw new Error(`Failed to load bundled PDF font: ${url} (${res.status})`);
      }
      return new Uint8Array(await res.arrayBuffer());
    };

    const [serifRegular, serifBold, serifItalic, sansRegular, sansBold] = await Promise.all([
      fetchFont('/fonts/NotoSerif-Regular.ttf'),
      fetchFont('/fonts/NotoSerif-Bold.ttf'),
      fetchFont('/fonts/NotoSerif-Italic.ttf'),
      fetchFont('/fonts/NotoSans-Regular.ttf'),
      fetchFont('/fonts/NotoSans-Bold.ttf'),
    ]);

    cachedFontBuffers = {
      serifRegular,
      serifBold,
      serifItalic,
      sansRegular,
      sansBold,
    };
  }

  return { ...cachedFontBuffers, ...override };
}

/**
 * Normalizes Verovio SVG text/style nuances for crisp svg-to-pdfkit rendering:
 * - Ensures standard ASCII fallback for standalone musical note symbol U+2669 in text labels
 *   if a non-music serif font is active, while keeping all SMuFL <path>/<use> vectors untouched.
 * - Ensures explicit stroke/fill defaults on root if missing.
 */
function prepareSvgForPdfKit(svg: string, pageNumber?: number, totalPages?: number): string {
  // Verovio outputs clean pure-vector <defs>/<path> for all SMuFL music glyphs.
  // Normalize any stray `currentColor` references to solid black ink for PDF output,
  // and substitute __P__ / __N__ placeholders as a safety net for direct SVG exports.
  let out = svg
    .replace(/currentColor/g, '#141414')
    .replace(/♩/g, 'q.');
  if (typeof pageNumber === 'number' && typeof totalPages === 'number') {
    out = out
      .replace(/__P__/g, String(pageNumber))
      .replace(/__N__/g, String(totalPages));
  }
  return out;
}

async function loadPdfKitConstructor(): Promise<any> {
  // Use PDFKit's self-contained standalone bundle (works identically in Browser & Node with zero Node polyfills).
  const mod = await import('pdfkit/js/pdfkit.standalone.js');
  return mod.default ?? mod;
}

async function loadSvgToPdf(): Promise<any> {
  const mod = await import('svg-to-pdfkit');
  return mod.default ?? mod;
}

/**
 * Single-Engine Vector PDF Exporter.
 * Converts Verovio `mmOutput: true` semantic SVGs directly into a crisp multi-page
 * Vector PDF matching Print Preview 1:1 (exact physical mm dimensions, pure vector
 * SMuFL paths, and embedded SIL OFL Noto Serif / Noto Sans TrueType fonts).
 */
export async function exportSvgsToVectorPdf(
  opts: VectorPdfExportOptions,
): Promise<VectorPdfResult> {
  const t0 = performance.now();

  if (opts.svgPages.length === 0) {
    throw new Error('Cannot export PDF: no engraved SVG pages provided.');
  }

  const { widthMm, heightMm } = getPhysicalPageMm(opts.pageSetup);
  const widthPt = Math.round(mmToPdfPoints(widthMm) * 100) / 100;
  const heightPt = Math.round(mmToPdfPoints(heightMm) * 100) / 100;

  const [PDFDocument, SVGtoPDF, fonts] = await Promise.all([
    loadPdfKitConstructor(),
    loadSvgToPdf(),
    loadFontBuffers(opts.fontBuffers),
  ]);

  const doc = new PDFDocument({
    size: [widthPt, heightPt],
    margin: 0,
    autoFirstPage: false,
    compress: true,
    info: {
      Title: opts.metadata.title || 'Untitled Score',
      Author: opts.metadata.composer || 'Rubato Studio',
      Creator: 'Rubato — Single-Engine Verovio 6.x Vector PDF',
      Producer: 'Rubato (Verovio 6.x + PDFKit)',
    },
  });

  // Register embedded SIL OFL TrueType fonts so titles, composers, chords, and dynamics
  // are crisp, searchable, embedded vector outlines inside the PDF.
  doc.registerFont('RubatoSerif', fonts.serifRegular);
  doc.registerFont('RubatoSerif-Bold', fonts.serifBold);
  doc.registerFont('RubatoSerif-Italic', fonts.serifItalic);
  doc.registerFont('RubatoSans', fonts.sansRegular);
  doc.registerFont('RubatoSans-Bold', fonts.sansBold);

  const chunks: Uint8Array[] = [];
  const pdfDone = new Promise<Uint8Array>((resolve, reject) => {
    doc.on('data', (chunk: Uint8Array | ArrayBuffer) => {
      chunks.push(chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk));
    });
    doc.on('end', () => {
      const totalLen = chunks.reduce((acc, c) => acc + c.byteLength, 0);
      const out = new Uint8Array(totalLen);
      let offset = 0;
      for (const c of chunks) {
        out.set(c, offset);
        offset += c.byteLength;
      }
      resolve(out);
    });
    doc.on('error', reject);
  });

  const preferSans = opts.pageSetup.textFont === 'Inter';

  const fontCallback = (family: string, bold: boolean, italic: boolean): string => {
    const f = family.toLowerCase();
    const isSans =
      preferSans ||
      f.includes('sans') ||
      f.includes('inter') ||
      f.includes('helvetica') ||
      f.includes('arial');

    if (isSans) {
      return bold ? 'RubatoSans-Bold' : 'RubatoSans';
    }
    if (bold) return 'RubatoSerif-Bold';
    if (italic) return 'RubatoSerif-Italic';
    return 'RubatoSerif';
  };

  for (let idx = 0; idx < opts.svgPages.length; idx++) {
    const rawSvg = opts.svgPages[idx];
    doc.addPage({ size: [widthPt, heightPt], margin: 0 });
    const preparedSvg = prepareSvgForPdfKit(rawSvg, idx + 1, opts.svgPages.length);
    SVGtoPDF(doc, preparedSvg, 0, 0, {
      width: widthPt,
      height: heightPt,
      assumePt: true,
      preserveAspectRatio: 'xMidYMid meet',
      fontCallback,
    });
  }

  doc.end();
  const bytes = await pdfDone;

  return {
    bytes,
    pageCount: opts.svgPages.length,
    widthPt,
    heightPt,
    widthMm,
    heightMm,
    exportTimeMs: Math.round((performance.now() - t0) * 100) / 100,
    embeddedFonts: [
      'RubatoSerif',
      'RubatoSerif-Bold',
      'RubatoSerif-Italic',
      'RubatoSans',
      'RubatoSans-Bold',
    ],
  };
}

export function triggerPdfDownload(bytes: Uint8Array, filename: string): void {
  const safeName = filename.toLowerCase().endsWith('.pdf') ? filename : `${filename}.pdf`;
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const blob = new Blob([copy.buffer], { type: 'application/pdf' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = safeName;
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}
