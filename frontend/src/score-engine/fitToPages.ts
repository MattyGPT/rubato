import type { PageSetup } from '@rubato/schema';

export interface FitToPagesRecommendation {
  verovioUnit: number;
  marginsMm: {
    top: number;
    bottom: number;
    left: number;
    right: number;
  };
  estimatedPages: number;
}

/**
 * Computes a legible physical rastral unit (`6.8..11.0`, mm = 8 * unit / 10) and margin
 * adjustment to gently fit a score onto a user-specified target page count.
 */
export function solveFitToPages(
  currentPageSetup: PageSetup,
  currentPageCount: number,
  targetPages: number,
): FitToPagesRecommendation {
  const safeCurrentPages = Math.max(1, currentPageCount);
  const safeTarget = Math.max(1, Math.min(12, Math.round(targetPages)));

  // Total engraved area scales roughly quadratically with rastral unit (width * height)
  const scaleFactor = Math.sqrt(safeTarget / safeCurrentPages);
  const rawUnit = currentPageSetup.verovioUnit * scaleFactor;
  const clampedUnit = Math.round(Math.max(6.8, Math.min(11.0, rawUnit)) * 20) / 20;

  let marginAdjust = 0;
  if (safeTarget < safeCurrentPages && clampedUnit <= 7.4) {
    marginAdjust = -3;
  } else if (safeTarget > safeCurrentPages && clampedUnit >= 10.2) {
    marginAdjust = 3;
  }

  const clampMargin = (v: number) => Math.max(9, Math.min(24, Math.round(v + marginAdjust)));

  return {
    verovioUnit: clampedUnit,
    marginsMm: {
      top: clampMargin(currentPageSetup.marginsMm.top),
      bottom: clampMargin(currentPageSetup.marginsMm.bottom),
      left: clampMargin(currentPageSetup.marginsMm.left),
      right: clampMargin(currentPageSetup.marginsMm.right),
    },
    estimatedPages: safeTarget,
  };
}
