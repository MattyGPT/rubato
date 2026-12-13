import { describe, expect, it } from 'vitest';
import { getBundledNocturneBundle } from '@/data/nocturneFixture';
import { compileScoreToMei } from './meiCompiler';
import { buildVerovioOptions, PAPER_PRESETS, RASTRAL_PRESETS } from './presets';

describe('MEI 5.1 Compiler (ScoreDocument -> MEI 5.1 XML)', () => {
  it('deterministically compiles the 44-measure Nocturne grand-staff fixture with all canonical xml:ids', () => {
    const bundle = getBundledNocturneBundle();
    const first = compileScoreToMei(bundle.score);
    const second = compileScoreToMei(bundle.score);

    expect(first.meiXml).toBe(second.meiXml);
    expect(first.measureCount).toBe(bundle.score.measures.length);
    expect(first.measureCount).toBeGreaterThanOrEqual(40);
    expect(first.noteCount).toBeGreaterThanOrEqual(500);
    expect(first.compileMs).toBeLessThan(100);

    // Core MEI 5.1 envelope & piano grand-staff brace
    expect(first.meiXml).toContain('meiversion="5.1"');
    expect(first.meiXml).toContain('<staffGrp symbol="brace" bar.thru="true">');
    expect(first.meiXml).toContain('<staffDef n="1" lines="5" clef.shape="G" clef.line="2"/>');
    expect(first.meiXml).toContain('<staffDef n="2" lines="5" clef.shape="F" clef.line="4"/>');
    expect(first.meiXml).toContain('key.sig="3f" key.mode="minor"');

    // Rich piano engraving constructs
    expect(first.meiXml).toContain('<pgHead func="first">');
    expect(first.meiXml).toContain('Nocturne in C Minor');
    expect(first.meiXml).toContain('<layer n="2">');
    expect(first.meiXml).toContain('<chord ');
    expect(first.meiXml).toContain('<tuplet ');
    expect(first.meiXml).toContain('<beam>');
    expect(first.meiXml).toContain('<dynam ');
    expect(first.meiXml).toContain('<hairpin ');
    expect(first.meiXml).toContain('<slur ');
    expect(first.meiXml).toContain('<pedal ');
    expect(first.meiXml).toContain('<harm ');
    expect(first.meiXml).toContain('<tie ');

    // Every single ScoreNote preserves exact xml:id for O(1) SVG <-> Performance linkage
    for (const measure of bundle.score.measures) {
      expect(first.meiXml).toContain(`xml:id="${measure.measureId}"`);
      for (const note of measure.notes) {
        expect(first.meiXml).toContain(`xml:id="${note.noteId}"`);
      }
    }
  });

  it('emits manual <sb/> and <pb/> breaks and switches Verovio breaks mode to smart', () => {
    const bundle = getBundledNocturneBundle();
    const unpinned = compileScoreToMei(bundle.score);
    const unpinnedOpts = buildVerovioOptions(bundle.score.pageSetup, unpinned.hasManualBreaks);

    expect(unpinnedOpts.mmOutput).toBe(true);
    expect(unpinnedOpts.scale).toBe(100);
    expect(unpinnedOpts.staffLineWidth).toBe(0.2);
    expect(unpinnedOpts.unit).toBe(9.0);
    expect(unpinnedOpts.pageWidth).toBe(PAPER_PRESETS.letter.verovioWidth);
    expect(unpinnedOpts.pageHeight).toBe(PAPER_PRESETS.letter.verovioHeight);

    // Inject manual system & page breaks
    const modified = structuredClone(bundle.score);
    modified.measures[4].systemBreakBefore = true;
    modified.measures[12].pageBreakBefore = true;
    const pinned = compileScoreToMei(modified);

    expect(pinned.hasManualBreaks).toBe(true);
    expect(pinned.meiXml).toContain('<sb/>');
    expect(pinned.meiXml).toContain('<pb/>');

    const smartOpts = buildVerovioOptions(modified.pageSetup, pinned.hasManualBreaks);
    expect(smartOpts.breaks).toBe('smart');

    // Verify all rastral presets compute exact physical sizes (8 * unit / 10 mm)
    for (const preset of RASTRAL_PRESETS) {
      expect(Math.round(((8 * preset.verovioUnit) / 10) * 10) / 10).toBe(preset.staffHeightMm);
    }
  });
});
