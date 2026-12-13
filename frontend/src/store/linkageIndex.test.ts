import { describe, expect, it } from 'vitest';
import { getBundledNocturneBundle } from '@/data/nocturneFixture';
import { buildLinkageIndex, formatSpelledPitch, inspectNote } from './linkageIndex';

describe('Bi-Directional LinkageIndex (Score DOM <-> Performance Events)', () => {
  it('links all canonical score notes to performance metadata and tied partners', () => {
    const bundle = getBundledNocturneBundle();
    const index = buildLinkageIndex(bundle);

    expect(index.totalScoreNotes).toBeGreaterThanOrEqual(500);
    expect(index.totalPerfNotes).toBeGreaterThanOrEqual(500);

    const detail = inspectNote(index, 'n_0001');
    expect(detail).not.toBeNull();
    expect(detail!.note.noteId).toBe('n_0001');
    expect(detail!.measure.measureNumber).toBe(1);
    expect(detail!.primaryPerfNote).not.toBeNull();
    expect(detail!.primaryPerfNote!.onsetMs).toBeGreaterThanOrEqual(0);
    expect(detail!.primaryPerfNote!.velocity).toBeGreaterThan(0);
    expect(detail!.formattedPitch).toBe(formatSpelledPitch(detail!.note.pitch));

    // Verify tied notes (1:N linkage) expose each other as partners
    const tiedPerfEntries = [...index.scoreNotesByPerfId.entries()].filter(
      ([, ids]) => ids.length > 1,
    );
    expect(tiedPerfEntries.length).toBeGreaterThan(0);
    const [, [firstTied, secondTied]] = tiedPerfEntries[0];
    const tiedDetail = inspectNote(index, firstTied);
    expect(tiedDetail!.tiedPartnerNoteIds).toContain(secondTied);
  });
});
