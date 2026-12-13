import type { PageSetup, PaperSizePreset, SmuflFontName } from '@rubato/schema';

export type PaperSurfaceTheme = 'ivory' | 'white' | 'midnight';

export interface PaperPresetSpec {
  id: Exclude<PaperSizePreset, 'custom'>;
  label: string;
  shortLabel: string;
  widthMm: number;
  heightMm: number;
  /** Verovio pageWidth in 1/10 mm */
  verovioWidth: number;
  /** Verovio pageHeight in 1/10 mm */
  verovioHeight: number;
  description: string;
}

export const PAPER_PRESETS: Record<Exclude<PaperSizePreset, 'custom'>, PaperPresetSpec> = {
  letter: {
    id: 'letter',
    label: 'US Letter (8.5 × 11 in)',
    shortLabel: 'Letter',
    widthMm: 215.9,
    heightMm: 279.4,
    verovioWidth: 2159,
    verovioHeight: 2794,
    description: 'Standard North American sheet music & home printing',
  },
  a4: {
    id: 'a4',
    label: 'ISO A4 (210 × 297 mm)',
    shortLabel: 'A4',
    widthMm: 210,
    heightMm: 297,
    verovioWidth: 2100,
    verovioHeight: 2970,
    description: 'International standard sheet music printing',
  },
  concert_9x12: {
    id: 'concert_9x12',
    label: 'Concert Folio (9 × 12 in)',
    shortLabel: 'Concert',
    widthMm: 228.6,
    heightMm: 304.8,
    verovioWidth: 2286,
    verovioHeight: 3048,
    description: 'Traditional Urtext / Henle concert music folio',
  },
  tablet: {
    id: 'tablet',
    label: 'Digital Tablet (forScore / iPad)',
    shortLabel: 'Tablet',
    widthMm: 196,
    heightMm: 262,
    verovioWidth: 1960,
    verovioHeight: 2620,
    description: 'Slim-margin 3:4 portrait optimized for music stands',
  },
  a5: {
    id: 'a5',
    label: 'Study Score A5 (148 × 210 mm)',
    shortLabel: 'A5',
    widthMm: 148,
    heightMm: 210,
    verovioWidth: 1480,
    verovioHeight: 2100,
    description: 'Compact pocket study edition',
  },
};

export interface RastralPresetSpec {
  id: 'compact' | 'standard' | 'large';
  label: string;
  /** Verovio unit parameter: physical staff height in mm = 8 * unit / 10 */
  verovioUnit: number;
  staffHeightMm: number;
  description: string;
}

export const RASTRAL_PRESETS: RastralPresetSpec[] = [
  {
    id: 'compact',
    label: 'Compact (6.2 mm)',
    verovioUnit: 7.75,
    staffHeightMm: 6.2,
    description: 'Dense concert scores & fewer page turns',
  },
  {
    id: 'standard',
    label: 'Standard (7.2 mm)',
    verovioUnit: 9.0,
    staffHeightMm: 7.2,
    description: 'Behind Bars reference piano engraving gauge',
  },
  {
    id: 'large',
    label: 'Large Print (8.4 mm)',
    verovioUnit: 10.5,
    staffHeightMm: 8.4,
    description: 'Easy sight-reading & generous ledger clearance',
  },
];

export interface SmuflFontSpec {
  id: SmuflFontName;
  label: string;
  tagline: string;
}

export const SMUFL_FONTS: SmuflFontSpec[] = [
  {
    id: 'Leland',
    label: 'Leland',
    tagline: 'Warm, rich engraved weight (default)',
  },
  {
    id: 'Bravura',
    label: 'Bravura',
    tagline: 'Crisp European concert engraving',
  },
  {
    id: 'Petaluma',
    label: 'Petaluma',
    tagline: 'Hand-copied jazz & lead-sheet aesthetic',
  },
];

export const PAPER_SURFACES: Record<
  PaperSurfaceTheme,
  { label: string; bg: string; ink: string; border: string }
> = {
  ivory: {
    label: 'Paper Ivory',
    bg: '#FCFBF7',
    ink: '#141414',
    border: '#E5DFD2',
  },
  white: {
    label: 'Print White',
    bg: '#FFFFFF',
    ink: '#111111',
    border: '#E2E4E9',
  },
  midnight: {
    label: 'Midnight Practice',
    bg: '#1A1D24',
    ink: '#ECE9E2',
    border: '#2E3444',
  },
};

export interface VerovioRenderOptions {
  pageWidth: number;
  pageHeight: number;
  pageMarginTop: number;
  pageMarginBottom: number;
  pageMarginLeft: number;
  pageMarginRight: number;
  unit: number;
  scale: number;
  staffLineWidth: number;
  font: SmuflFontName;
  smuflTextFont: 'embedded' | 'linked' | 'none';
  mmOutput: boolean;
  svgViewBox: boolean;
  svgRemoveXlink: boolean;
  justifyVertically: boolean;
  header: 'encoded' | 'auto' | 'none';
  footer: 'encoded' | 'auto' | 'none';
  breaks: 'auto' | 'smart' | 'encoded' | 'none';
  mnumInterval?: number;
}

export function getPhysicalPageMm(pageSetup: PageSetup): { widthMm: number; heightMm: number } {
  const baseWidth = pageSetup.widthMm;
  const baseHeight = pageSetup.heightMm;
  if (pageSetup.orientation === 'landscape') {
    return {
      widthMm: Math.max(baseWidth, baseHeight),
      heightMm: Math.min(baseWidth, baseHeight),
    };
  }
  return {
    widthMm: Math.min(baseWidth, baseHeight),
    heightMm: Math.max(baseWidth, baseHeight),
  };
}

/**
 * Converts a canonical PageSetup into exact Verovio 6.x engraving options.
 * Strictly preserves `mmOutput: true` + `scale: 100` + `staffLineWidth: 0.20`
 * so physical rastral height is `8 * unit / 10` mm (7.75=6.2mm, 9.0=7.2mm, 10.5=8.4mm).
 */
export function buildVerovioOptions(
  pageSetup: PageSetup,
  hasManualBreaks: boolean,
): VerovioRenderOptions {
  const { widthMm, heightMm } = getPhysicalPageMm(pageSetup);
  const pageWidth = Math.round(widthMm * 10);
  const pageHeight = Math.round(heightMm * 10);

  // Verovio margins are in tenths of a millimeter when mmOutput is true.
  const marginTop = Math.round(pageSetup.marginsMm.top * 10);
  const marginBottom = Math.round(pageSetup.marginsMm.bottom * 10);
  const marginLeft = Math.round(
    (pageSetup.marginsMm.left + (pageSetup.marginsMm.mirrorGutterMm ?? 0)) * 10,
  );
  const marginRight = Math.round(pageSetup.marginsMm.right * 10);

  let mnumInterval: number | undefined;
  if (pageSetup.showMeasureNumbers === 'every_measure') {
    mnumInterval = 1;
  } else if (pageSetup.showMeasureNumbers === 'every_5') {
    mnumInterval = 5;
  } else if (pageSetup.showMeasureNumbers === 'none') {
    mnumInterval = 0;
  }

  return {
    pageWidth,
    pageHeight,
    pageMarginTop: marginTop,
    pageMarginBottom: marginBottom,
    pageMarginLeft: marginLeft,
    pageMarginRight: marginRight,
    unit: pageSetup.verovioUnit,
    scale: 100,
    staffLineWidth: 0.2,
    font: pageSetup.musicFont,
    smuflTextFont: 'embedded',
    mmOutput: true,
    svgViewBox: true,
    svgRemoveXlink: true,
    justifyVertically: true,
    header: 'encoded',
    footer: 'encoded',
    breaks: hasManualBreaks ? 'smart' : 'auto',
    ...(mnumInterval !== undefined ? { mnumInterval } : {}),
  };
}

export function mmToPdfPoints(mm: number): number {
  return (mm * 72) / 25.4;
}
