import { describe, expect, it } from 'vitest';
import { getBundledNocturneBundle } from '@/data/nocturneFixture';
import {
  createSetMeasureKeySignatureCommand,
  createSetMeasureTimeSignatureCommand,
} from '@/store/commands';
import { compileScoreToMei } from './meiCompiler';
import { buildVerovioOptions, PAPER_PRESETS } from './presets';
import { engraveMei, getVerovioToolkit } from './verovioCore';
import { exportSvgsToVectorPdf } from './vectorPdfExport';

describe('Verovio 6.x WASM Engraving & Single-Engine Vector PDF Pipeline', () => {
  it('engraves the multi-page Nocturne fixture in < 100 ms warm and switches SMuFL fonts cleanly', async () => {
    // One-time WASM warmup (excluded from per-edit engraving benchmark)
    await getVerovioToolkit();

    const bundle = getBundledNocturneBundle();
    const compiled = compileScoreToMei(bundle.score);
    const letterOpts = buildVerovioOptions(bundle.score.pageSetup, compiled.hasManualBreaks);

    // Prime caches, then take median of 3 warm re-engravings for stable benchmark reporting
    await engraveMei(compiled.meiXml, letterOpts);
    const runs = [
      await engraveMei(compiled.meiXml, letterOpts),
      await engraveMei(compiled.meiXml, letterOpts),
      await engraveMei(compiled.meiXml, letterOpts),
    ];
    runs.sort((a, b) => a.renderTimeMs - b.renderTimeMs);
    const result = runs[1];

    console.info(
      `[Verovio Benchmark] v${result.verovioVersion} | ${result.pageCount} pages | ` +
        `median=${result.renderTimeMs}ms (load=${result.loadTimeMs}ms, svg=${result.svgRenderTimeMs}ms)`,
    );

    expect(result.verovioVersion.startsWith('6.')).toBe(true);
    expect(result.pageCount).toBeGreaterThanOrEqual(2);
    expect(result.renderTimeMs).toBeLessThan(100);

    // Confirm real SMuFL vector glyphs, canonical note IDs, and real Page 1/N..N/N footers exist across engraved SVG pages
    const combinedSvg = result.pages.join('\n');
    expect(combinedSvg).toContain('<defs>');
    expect(combinedSvg).toContain('<path ');
    expect(combinedSvg).toContain('class="note"');
    expect(combinedSvg).toContain('id="n_0001"');
    expect(combinedSvg).toContain('Nocturne in C Minor');
    expect(combinedSvg).not.toContain('__P__');
    expect(combinedSvg).not.toContain('__N__');
    for (let p = 1; p <= result.pageCount; p++) {
      expect(result.pages[p - 1]).toContain(`Page ${p} / ${result.pageCount}`);
    }

    // Verify SMuFL font switching (Bravura & Petaluma) produces valid distinct SVG glyphs
    const bravuraResult = await engraveMei(compiled.meiXml, {
      ...letterOpts,
      font: 'Bravura',
    });
    const petalumaResult = await engraveMei(compiled.meiXml, {
      ...letterOpts,
      font: 'Petaluma',
    });

    expect(bravuraResult.pageCount).toBeGreaterThanOrEqual(2);
    expect(petalumaResult.pageCount).toBeGreaterThanOrEqual(2);
    expect(bravuraResult.pages[0]).not.toBe(result.pages[0]);
    expect(petalumaResult.pages[0]).not.toBe(result.pages[0]);
  });

  it('exports crisp multi-page Vector PDFs with exact Letter and A4 physical dimensions and embedded fonts', async () => {
    const bundle = getBundledNocturneBundle();
    const compiled = compileScoreToMei(bundle.score);

    // 1. US Letter Vector PDF (215.9 x 279.4 mm -> 612 x 792 pt)
    const letterOpts = buildVerovioOptions(bundle.score.pageSetup, compiled.hasManualBreaks);
    const letterEngraving = await engraveMei(compiled.meiXml, letterOpts);
    const letterPdf = await exportSvgsToVectorPdf({
      svgPages: letterEngraving.pages,
      pageSetup: bundle.score.pageSetup,
      metadata: bundle.score.metadata,
    });

    const headerAscii = new TextDecoder('latin1').decode(letterPdf.bytes.subarray(0, 8));
    expect(headerAscii).toMatch(/^%PDF-1\./);
    expect(letterPdf.pageCount).toBe(letterEngraving.pageCount);
    expect(letterPdf.pageCount).toBeGreaterThanOrEqual(2);
    expect(letterPdf.bytes.byteLength).toBeGreaterThan(25_000);
    expect(letterPdf.widthPt).toBeCloseTo(612, 0);
    expect(letterPdf.heightPt).toBeCloseTo(792, 0);

    // Confirm embedded TrueType font descriptors, exact multi-page /Type /Page count & MediaBox exist inside PDF binary
    const pdfLatin = new TextDecoder('latin1').decode(letterPdf.bytes);
    const pdfPageMatches = pdfLatin.match(/\/Type \/Page\b(?!s)/g) ?? [];
    expect(pdfPageMatches.length).toBe(letterPdf.pageCount);
    expect(pdfLatin).toContain('/FontDescriptor');
    expect(pdfLatin).toContain('/MediaBox [0 0 612 792]');

    console.info(
      `[Vector PDF Letter] ${letterPdf.pageCount} pages | ` +
        `${Math.round(letterPdf.bytes.byteLength / 1024)} KB | ` +
        `${letterPdf.widthPt}x${letterPdf.heightPt} pt | ${letterPdf.exportTimeMs}ms`,
    );

    // 2. ISO A4 Vector PDF (210 x 297 mm -> 595.28 x 841.89 pt)
    const a4Setup = {
      ...bundle.score.pageSetup,
      paperSize: 'a4' as const,
      widthMm: PAPER_PRESETS.a4.widthMm,
      heightMm: PAPER_PRESETS.a4.heightMm,
    };
    const a4Opts = buildVerovioOptions(a4Setup, compiled.hasManualBreaks);
    const a4Engraving = await engraveMei(compiled.meiXml, a4Opts);
    const a4Pdf = await exportSvgsToVectorPdf({
      svgPages: a4Engraving.pages,
      pageSetup: a4Setup,
      metadata: bundle.score.metadata,
    });

    expect(a4Pdf.pageCount).toBe(a4Engraving.pageCount);
    expect(a4Pdf.widthPt).toBeCloseTo(595.28, 1);
    expect(a4Pdf.heightPt).toBeCloseTo(841.89, 1);
    expect(a4Pdf.bytes.byteLength).toBeGreaterThan(25_000);
  });

  it('compiles and engraves custom odd time signatures (7/8 and 11/16) in Verovio with zero errors', async () => {
    const bundle = getBundledNocturneBundle();

    for (const meter of [
      { numerator: 7, denominator: 8 as const, expectedTicks: 3360 },
      { numerator: 11, denominator: 16 as const, expectedTicks: 2640 },
    ]) {
      const score = structuredClone(bundle.score);
      score.measures = score.measures.slice(0, 4);
      score.measures[0].timeSignature = {
        numerator: meter.numerator,
        denominator: meter.denominator,
      };
      score.measures[0].keySignature = { fifths: 1, mode: 'major' };
      for (const m of score.measures) {
        m.durationTicks = meter.expectedTicks;
        m.notes = m.notes.filter((n) => n.onsetTick + n.durationTicks <= meter.expectedTicks);
        m.rests = m.rests.filter((r) => r.onsetTick + r.durationTicks <= meter.expectedTicks);
      }

      const compiled = compileScoreToMei(score);
      expect(compiled.meiXml).toContain(
        `meter.count="${meter.numerator}" meter.unit="${meter.denominator}"`,
      );
      expect(compiled.meiXml).toContain('key.sig="1s" key.mode="major"');

      const opts = buildVerovioOptions(score.pageSetup, compiled.hasManualBreaks);
      const engraved = await engraveMei(compiled.meiXml, opts);
      expect(engraved.pageCount).toBeGreaterThanOrEqual(1);
      expect(engraved.pages[0]).toContain('class="meterSig"');
      expect(engraved.pages[0]).toContain('class="keySig"');
    }
  });

  it('engraves mid-song Key Signature (Bar 2 -> G Major) and custom Time Signature (Bar 3 -> 7/8) <scoreDef> changes cleanly in Verovio', async () => {
    const bundle = getBundledNocturneBundle();
    bundle.score.measures = bundle.score.measures.slice(0, 6);
    bundle.score.spanners = [];

    const keyCmd = createSetMeasureKeySignatureCommand(bundle, 2, { fifths: 1, mode: 'major' })!;
    keyCmd.apply(bundle);
    const meterCmd = createSetMeasureTimeSignatureCommand(bundle, 3, {
      numerator: 7,
      denominator: 8,
    })!;
    meterCmd.apply(bundle);

    const compiled = compileScoreToMei(bundle.score);
    expect(compiled.meiXml).toContain('<scoreDef key.sig="1s" key.mode="major"/>');
    expect(compiled.meiXml).toContain('<scoreDef meter.count="7" meter.unit="8"/>');

    const opts = buildVerovioOptions(bundle.score.pageSetup, compiled.hasManualBreaks);
    const engraved = await engraveMei(compiled.meiXml, opts);
    expect(engraved.pageCount).toBeGreaterThanOrEqual(1);
    const svg = engraved.pages.join('\n');
    expect((svg.match(/class="keySig"/g) ?? []).length).toBeGreaterThanOrEqual(4);
    expect((svg.match(/class="meterSig"/g) ?? []).length).toBeGreaterThanOrEqual(4);
  });

  it('renders crisp SMuFL Ped. (#E650), release * (#E655), bracket line, and Ped. Line (altpedstar) glyphs in Verovio 6.4.1', async () => {
    const bundle = getBundledNocturneBundle();
    bundle.score.measures = bundle.score.measures.slice(0, 4);

    // 1. Classic Ped. * (pedstar) -> emits dir="down" + dir="up" rendering #E650 & #E655 with zero stray bar
    bundle.score.spanners = [
      {
        spannerId: 'ped_classic_1',
        kind: 'pedal',
        staff: 2,
        voice: null,
        startMeasure: 1,
        startTick: 0,
        endMeasure: 2,
        endTick: 2880,
        startNoteId: null,
        endNoteId: null,
        pedalStyle: 'pedstar',
      },
    ];
    const pedstarMei = compileScoreToMei(bundle.score);
    expect(pedstarMei.meiXml).toContain('dir="down" form="pedstar"');
    expect(pedstarMei.meiXml).toContain('dir="up" form="pedstar"');
    const pedstarSvg = (
      await engraveMei(
        pedstarMei.meiXml,
        buildVerovioOptions(bundle.score.pageSetup, pedstarMei.hasManualBreaks),
      )
    ).pages.join('\n');
    expect(pedstarSvg).toContain('class="pedal"');
    expect(pedstarSvg).toContain('#E650-');
    expect(pedstarSvg).toContain('#E655-');

    // 2. Ped. Line (altpedstar -> MEI form="pedline") -> renders #E650 Ped. + clean non-overlapping line
    bundle.score.spanners[0].pedalStyle = 'altpedstar';
    const pedlineMei = compileScoreToMei(bundle.score);
    expect(pedlineMei.meiXml).toContain('form="pedline"');
    const pedlineSvg = (
      await engraveMei(
        pedlineMei.meiXml,
        buildVerovioOptions(bundle.score.pageSetup, pedlineMei.hasManualBreaks),
      )
    ).pages.join('\n');
    expect(pedlineSvg).toContain('class="pedal"');
    expect(pedlineSvg).toContain('#E650-');

    // 3. Modern Bracket (line) -> renders bracket rects without E650 text
    bundle.score.spanners[0].pedalStyle = 'line';
    const lineMei = compileScoreToMei(bundle.score);
    expect(lineMei.meiXml).toContain('form="line"');
    const lineSvg = (
      await engraveMei(
        lineMei.meiXml,
        buildVerovioOptions(bundle.score.pageSetup, lineMei.hasManualBreaks),
      )
    ).pages.join('\n');
    expect(lineSvg).toContain('class="pedal"');
    expect(lineSvg).not.toContain('#E650-');
  });
});
