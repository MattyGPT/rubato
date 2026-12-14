import type {
  ClefType,
  KeySignature,
  NotatedDuration,
  PitchAlter,
  PitchStep,
  ScoreDocument,
  ScoreMeasure,
  ScoreNote,
  ScoreRest,
  ScoreSpanner,
  ScoreTuplet,
  StaffNumber,
  TimeSignature,
  VoiceNumber,
} from '@rubato/schema';

export interface MeiCompileResult {
  meiXml: string;
  hasManualBreaks: boolean;
  noteCount: number;
  measureCount: number;
  compileMs: number;
}

const SHARP_ORDER: PitchStep[] = ['F', 'C', 'G', 'D', 'A', 'E', 'B'];
const FLAT_ORDER: PitchStep[] = ['B', 'E', 'A', 'D', 'G', 'C', 'F'];

const DURATION_TO_MEI: Record<NotatedDuration, string> = {
  whole: '1',
  half: '2',
  quarter: '4',
  eighth: '8',
  '16th': '16',
  '32nd': '32',
  '64th': '64',
};

const BEAMABLE_DURATIONS = new Set<NotatedDuration>(['eighth', '16th', '32nd', '64th']);

const ARTICULATION_TO_MEI: Record<string, string> = {
  staccato: 'stacc',
  tenuto: 'ten',
  accent: 'acc',
  marcato: 'marc',
  staccatissimo: 'stacciss',
};

const CLEF_MEI_MAP: Record<ClefType, { shape: string; line: number; dis?: number; disPlace?: string }> = {
  treble: { shape: 'G', line: 2 },
  bass: { shape: 'F', line: 4 },
  treble_8va: { shape: 'G', line: 2, dis: 8, disPlace: 'above' },
  treble_8vb: { shape: 'G', line: 2, dis: 8, disPlace: 'below' },
  bass_8vb: { shape: 'F', line: 4, dis: 8, disPlace: 'below' },
  alto: { shape: 'C', line: 3 },
};

const BARLINE_TO_MEI: Record<ScoreMeasure['barlineRight'], string | null> = {
  single: null,
  double: 'dbl',
  final: 'end',
  repeat_end: 'rptend',
  dashed: 'dashed',
};

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function keySigToMei(ks: KeySignature): string {
  if (ks.fifths === 0) return '0';
  return ks.fifths > 0 ? `${ks.fifths}s` : `${Math.abs(ks.fifths)}f`;
}

function getKeySignatureAlterMap(fifths: number): Record<PitchStep, PitchAlter> {
  const map: Record<PitchStep, PitchAlter> = {
    A: 0,
    B: 0,
    C: 0,
    D: 0,
    E: 0,
    F: 0,
    G: 0,
  };
  if (fifths > 0) {
    for (let i = 0; i < Math.min(fifths, 7); i++) {
      map[SHARP_ORDER[i]] = 1;
    }
  } else if (fifths < 0) {
    for (let i = 0; i < Math.min(Math.abs(fifths), 7); i++) {
      map[FLAT_ORDER[i]] = -1;
    }
  }
  return map;
}

function alterToMeiAccid(alter: PitchAlter): string {
  switch (alter) {
    case -2:
      return 'ff';
    case -1:
      return 'f';
    case 0:
      return 'n';
    case 1:
      return 's';
    case 2:
      return 'x';
  }
}

function formatTstamp(onsetTick: number, ppq: number, timeSig: TimeSignature): string {
  const ticksPerBeat = (ppq * 4) / timeSig.denominator;
  const beat = 1 + onsetTick / ticksPerBeat;
  const rounded = Math.round(beat * 1000) / 1000;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(3).replace(/0+$/, '').replace(/\.$/, '');
}

function getBeatGroupTicks(ppq: number, timeSig: TimeSignature): number {
  const { numerator, denominator } = timeSig;
  if (denominator === 1) {
    return ppq * 2;
  }
  if (denominator === 2) {
    return ppq * 2;
  }
  if (denominator === 8) {
    // Compound meters (6/8, 9/8, 12/8, etc.) group in dotted-quarter (3 eighths = 1.5 * ppq)
    if (numerator % 3 === 0 && numerator >= 6) {
      return Math.round(ppq * 1.5);
    }
    return ppq;
  }
  if (denominator === 16) {
    // Compound 16th meters (6/16, 9/16, 12/16) group in 3 sixteenths; odd meters (e.g. 11/16) in 2 sixteenths
    if (numerator % 3 === 0 && numerator >= 6) {
      return Math.round(ppq * 0.75);
    }
    return Math.round(ppq * 0.5);
  }
  if (denominator === 32) {
    if (numerator % 3 === 0 && numerator >= 6) {
      return Math.round(ppq * 0.375);
    }
    return Math.round(ppq * 0.25);
  }
  return ppq;
}

interface LayerEvent {
  kind: 'chord' | 'note' | 'rest';
  onsetTick: number;
  durationTicks: number;
  notatedDuration: NotatedDuration | 'measure';
  dots: 0 | 1 | 2;
  tupletId: string | null;
  grace: 'acciaccatura' | 'appoggiatura' | null;
  notes?: ScoreNote[];
  rest?: ScoreRest;
}

function buildLayerEvents(notes: ScoreNote[], rests: ScoreRest[]): LayerEvent[] {
  const events: LayerEvent[] = [];

  // Group notes into chords when they share a non-empty chordGroupId OR identical onset+duration+grace+tupletId
  const sortedNotes = [...notes].sort((a, b) => {
    if (a.onsetTick !== b.onsetTick) return a.onsetTick - b.onsetTick;
    // Grace notes precede principal notes at the same tick
    const aGrace = a.grace ? 0 : 1;
    const bGrace = b.grace ? 0 : 1;
    if (aGrace !== bGrace) return aGrace - bGrace;
    if (a.pitch.octave !== b.pitch.octave) return a.pitch.octave - b.pitch.octave;
    return a.pitch.step.localeCompare(b.pitch.step);
  });

  const grouped = new Map<string, ScoreNote[]>();
  const groupOrder: string[] = [];

  for (const note of sortedNotes) {
    const key = note.chordGroupId
      ? `cg:${note.chordGroupId}`
      : `t:${note.onsetTick}:d:${note.durationTicks}:g:${note.grace ?? ''}:tp:${note.tupletId ?? ''}`;
    let bucket = grouped.get(key);
    if (!bucket) {
      bucket = [];
      grouped.set(key, bucket);
      groupOrder.push(key);
    }
    bucket.push(note);
  }

  for (const key of groupOrder) {
    const bucket = grouped.get(key)!;
    const first = bucket[0];
    if (bucket.length > 1) {
      events.push({
        kind: 'chord',
        onsetTick: first.onsetTick,
        durationTicks: first.durationTicks,
        notatedDuration: first.notatedDuration,
        dots: first.dots,
        tupletId: first.tupletId ?? null,
        grace: first.grace ?? null,
        notes: bucket,
      });
    } else {
      events.push({
        kind: 'note',
        onsetTick: first.onsetTick,
        durationTicks: first.durationTicks,
        notatedDuration: first.notatedDuration,
        dots: first.dots,
        tupletId: first.tupletId ?? null,
        grace: first.grace ?? null,
        notes: bucket,
      });
    }
  }

  for (const rest of rests) {
    events.push({
      kind: 'rest',
      onsetTick: rest.onsetTick,
      durationTicks: rest.durationTicks,
      notatedDuration: rest.notatedDuration,
      dots: rest.dots,
      tupletId: rest.tupletId ?? null,
      grace: null,
      rest,
    });
  }

  events.sort((a, b) => {
    if (a.onsetTick !== b.onsetTick) return a.onsetTick - b.onsetTick;
    const aGrace = a.grace ? 0 : 1;
    const bGrace = b.grace ? 0 : 1;
    if (aGrace !== bGrace) return aGrace - bGrace;
    // Notes before rests at exact same tick
    if (a.kind === 'rest' && b.kind !== 'rest') return 1;
    if (a.kind !== 'rest' && b.kind === 'rest') return -1;
    return 0;
  });

  return events;
}

function renderSingleNoteXml(
  note: ScoreNote,
  insideChord: boolean,
  activeAccidState: Map<string, PitchAlter>,
  keyAlterMap: Record<PitchStep, PitchAlter>,
  controlEvents: string[],
): string {
  const attrs: string[] = [
    `xml:id="${escapeXml(note.noteId)}"`,
    `pname="${note.pitch.step.toLowerCase()}"`,
    `oct="${note.pitch.octave}"`,
  ];

  if (!insideChord) {
    attrs.push(`dur="${DURATION_TO_MEI[note.notatedDuration]}"`);
    if (note.dots > 0) attrs.push(`dots="${note.dots}"`);
    if (note.stemDirection && note.stemDirection !== 'auto') {
      attrs.push(`stem.dir="${note.stemDirection}"`);
    }
    if (note.grace) {
      attrs.push(`grace="${note.grace === 'acciaccatura' ? 'acc' : 'unacc'}"`);
    }
  }

  // Resolve written vs sounding accidental for this pitch within the measure
  const pitchStateKey = `${note.pitch.step}${note.pitch.octave}`;
  const currentAlter = activeAccidState.has(pitchStateKey)
    ? activeAccidState.get(pitchStateKey)!
    : keyAlterMap[note.pitch.step];

  let childAccid = '';
  if (note.accidentalDisplay === 'force') {
    childAccid = `<accid accid="${alterToMeiAccid(note.pitch.alter)}"/>`;
    activeAccidState.set(pitchStateKey, note.pitch.alter);
  } else if (note.accidentalDisplay === 'cautionary') {
    childAccid = `<accid accid="${alterToMeiAccid(note.pitch.alter)}" func="caution"/>`;
    activeAccidState.set(pitchStateKey, note.pitch.alter);
  } else if (note.accidentalDisplay === 'hidden') {
    if (note.pitch.alter !== 0) {
      attrs.push(`accid.ges="${alterToMeiAccid(note.pitch.alter)}"`);
    }
  } else {
    // 'auto'
    if (note.pitch.alter !== currentAlter) {
      childAccid = `<accid accid="${alterToMeiAccid(note.pitch.alter)}"/>`;
      activeAccidState.set(pitchStateKey, note.pitch.alter);
    } else if (note.pitch.alter !== 0) {
      attrs.push(`accid.ges="${alterToMeiAccid(note.pitch.alter)}"`);
    }
  }

  // Child articulations vs control-event ornaments
  const childParts: string[] = [];
  if (childAccid) childParts.push(childAccid);

  if (!insideChord) {
    for (const art of note.articulations) {
      const meiArt = ARTICULATION_TO_MEI[art];
      if (meiArt) {
        childParts.push(`<artic artic="${meiArt}"/>`);
      } else if (art === 'fermata') {
        controlEvents.push(`<fermata staff="${note.staff}" startid="#${escapeXml(note.noteId)}"/>`);
      } else if (art === 'trill') {
        controlEvents.push(`<trill staff="${note.staff}" startid="#${escapeXml(note.noteId)}"/>`);
      } else if (art === 'mordent') {
        controlEvents.push(`<mordent staff="${note.staff}" startid="#${escapeXml(note.noteId)}"/>`);
      } else if (art === 'turn') {
        controlEvents.push(`<turn staff="${note.staff}" startid="#${escapeXml(note.noteId)}"/>`);
      }
    }
  }

  if (note.fingering) {
    controlEvents.push(
      `<fing staff="${note.staff}" startid="#${escapeXml(note.noteId)}">${note.fingering}</fing>`,
    );
  }

  if (childParts.length === 0) {
    return `<note ${attrs.join(' ')}/>`;
  }
  return `<note ${attrs.join(' ')}>${childParts.join('')}</note>`;
}

function renderEventXml(
  ev: LayerEvent,
  activeAccidState: Map<string, PitchAlter>,
  keyAlterMap: Record<PitchStep, PitchAlter>,
  controlEvents: string[],
): string {
  if (ev.kind === 'rest' && ev.rest) {
    if (ev.rest.notatedDuration === 'measure') {
      return `<mRest xml:id="${escapeXml(ev.rest.restId)}"/>`;
    }
    const attrs = [
      `xml:id="${escapeXml(ev.rest.restId)}"`,
      `dur="${DURATION_TO_MEI[ev.rest.notatedDuration]}"`,
    ];
    if (ev.rest.dots > 0) attrs.push(`dots="${ev.rest.dots}"`);
    return `<rest ${attrs.join(' ')}/>`;
  }

  if (ev.kind === 'note' && ev.notes && ev.notes.length === 1) {
    return renderSingleNoteXml(ev.notes[0], false, activeAccidState, keyAlterMap, controlEvents);
  }

  // Chord
  const chordNotes = ev.notes ?? [];
  const first = chordNotes[0];
  const chordId = first.chordGroupId
    ? `chord_${first.chordGroupId}`
    : `chord_${first.noteId}`;
  const attrs: string[] = [
    `xml:id="${escapeXml(chordId)}"`,
    `dur="${DURATION_TO_MEI[first.notatedDuration]}"`,
  ];
  if (first.dots > 0) attrs.push(`dots="${first.dots}"`);
  if (first.stemDirection && first.stemDirection !== 'auto') {
    attrs.push(`stem.dir="${first.stemDirection}"`);
  }
  if (first.grace) {
    attrs.push(`grace="${first.grace === 'acciaccatura' ? 'acc' : 'unacc'}"`);
  }

  // Collect shared chord articulations
  const artSet = new Set<string>();
  let hasArpeggiate = false;
  let hasFermata = false;
  for (const n of chordNotes) {
    for (const a of n.articulations) {
      if (a === 'arpeggiate') hasArpeggiate = true;
      else if (a === 'fermata') hasFermata = true;
      else if (ARTICULATION_TO_MEI[a]) artSet.add(ARTICULATION_TO_MEI[a]);
    }
  }

  const innerNotes = chordNotes.map((n) =>
    renderSingleNoteXml(n, true, activeAccidState, keyAlterMap, controlEvents),
  );
  for (const meiArt of artSet) {
    innerNotes.push(`<artic artic="${meiArt}"/>`);
  }

  if (hasArpeggiate) {
    controlEvents.push(`<arpeg staff="${first.staff}" plist="#${escapeXml(chordId)}"/>`);
  }
  if (hasFermata) {
    controlEvents.push(`<fermata staff="${first.staff}" startid="#${escapeXml(chordId)}"/>`);
  }

  return `<chord ${attrs.join(' ')}>${innerNotes.join('')}</chord>`;
}

function isBeamableEvent(ev: LayerEvent): boolean {
  if (ev.kind === 'rest' || ev.grace) return false;
  if (ev.notatedDuration === 'measure') return false;
  return BEAMABLE_DURATIONS.has(ev.notatedDuration);
}

/**
 * Renders a sequence of events with beat-grouped <beam> wrappers where appropriate.
 */
function renderBeamedRun(
  events: LayerEvent[],
  ppq: number,
  timeSig: TimeSignature,
  forceSingleBeam: boolean,
  activeAccidState: Map<string, PitchAlter>,
  keyAlterMap: Record<PitchStep, PitchAlter>,
  controlEvents: string[],
  clefChangesAtTick: Map<number, string>,
): string[] {
  const out: string[] = [];
  const beatGroupTicks = getBeatGroupTicks(ppq, timeSig);

  let i = 0;
  while (i < events.length) {
    const ev = events[i];

    // Emit any mid-measure clef change before this tick
    if (clefChangesAtTick.has(ev.onsetTick)) {
      out.push(clefChangesAtTick.get(ev.onsetTick)!);
      clefChangesAtTick.delete(ev.onsetTick);
    }

    if (!isBeamableEvent(ev)) {
      out.push(renderEventXml(ev, activeAccidState, keyAlterMap, controlEvents));
      i++;
      continue;
    }

    const startGroup = Math.floor(ev.onsetTick / beatGroupTicks);
    const run: LayerEvent[] = [ev];
    let j = i + 1;
    while (j < events.length) {
      const next = events[j];
      if (!isBeamableEvent(next)) break;
      if (clefChangesAtTick.has(next.onsetTick)) break;
      if (!forceSingleBeam) {
        const nextGroup = Math.floor(next.onsetTick / beatGroupTicks);
        if (nextGroup !== startGroup) break;
      }
      run.push(next);
      j++;
    }

    if (run.length >= 2) {
      const inner = run
        .map((e) => renderEventXml(e, activeAccidState, keyAlterMap, controlEvents))
        .join('');
      out.push(`<beam>${inner}</beam>`);
    } else {
      out.push(renderEventXml(ev, activeAccidState, keyAlterMap, controlEvents));
    }
    i = j;
  }

  return out;
}

function buildHeaderXml(score: ScoreDocument): { pgHead: string; pgFoot: string } {
  const m = score.metadata;
  const headParts: string[] = [];

  headParts.push(
    `<rend halign="center" valign="top" fontsize="220%" fontweight="bold">${escapeXml(m.title)}</rend>`,
  );
  if (m.subtitle) {
    headParts.push(
      `<rend halign="center" valign="top" fontsize="115%" fontstyle="italic">${escapeXml(m.subtitle)}</rend>`,
    );
  }
  if (m.dedication) {
    headParts.push(
      `<rend halign="center" valign="top" fontsize="95%" fontstyle="italic">${escapeXml(m.dedication)}</rend>`,
    );
  }
  const rightCredits: string[] = [];
  if (m.composer) rightCredits.push(m.composer);
  if (m.opus) rightCredits.push(m.opus);
  if (rightCredits.length > 0) {
    headParts.push(
      `<rend halign="right" valign="bottom" fontsize="110%">${escapeXml(rightCredits.join(' · '))}</rend>`,
    );
  }
  if (m.arranger) {
    headParts.push(
      `<rend halign="right" valign="bottom" fontsize="92%" fontstyle="italic">Arr. ${escapeXml(m.arranger)}</rend>`,
    );
  }
  const firstMeasureHasTempoDir = Boolean(
    score.measures[0]?.directions.some((d) => d.kind === 'tempo'),
  );
  if (m.tempoText && !firstMeasureHasTempoDir) {
    headParts.push(
      `<rend halign="left" valign="bottom" fontsize="105%" fontweight="bold">${escapeXml(m.tempoText)}</rend>`,
    );
  }

  const pgHead = `<pgHead func="first">${headParts.join('')}</pgHead>`;

  const footParts: string[] = [];
  const copyrightLine = m.copyright ? m.copyright : 'Engraved with Rubato';
  const provenanceSuffix =
    m.showRecordingProvenance && m.recordedDateIso
      ? ` · Recorded ${m.recordedDateIso.slice(0, 10)}`
      : '';
  footParts.push(
    `<rend halign="center" valign="bottom" fontsize="85%">${escapeXml(copyrightLine + provenanceSuffix)}</rend>`,
  );
  footParts.push(`<rend halign="right" valign="bottom" fontsize="90%">Page <rend type="page-num"/></rend>`);

  const pgFoot = `<pgFoot func="all">${footParts.join('')}</pgFoot>`;
  return { pgHead, pgFoot };
}

/**
 * Resolves note-level tieStart/tieStop flags across the score into MEI <tie> links
 * indexed by the starting measure number.
 */
function resolveImplicitTies(
  score: ScoreDocument,
  explicitTieStarts: Set<string>,
): Map<number, Array<{ startNoteId: string; endNoteId: string; staff: StaffNumber }>> {
  const result = new Map<
    number,
    Array<{ startNoteId: string; endNoteId: string; staff: StaffNumber }>
  >();

  // Collect all notes in chronological order per (staff, voice, pitchKey)
  interface IndexedNote {
    measureNumber: number;
    absTick: number;
    note: ScoreNote;
  }

  const buckets = new Map<string, IndexedNote[]>();
  let runningTick = 0;
  for (const measure of score.measures) {
    for (const note of measure.notes) {
      const pKey = `${note.staff}:${note.voice}:${note.pitch.step}:${note.pitch.alter}:${note.pitch.octave}`;
      let list = buckets.get(pKey);
      if (!list) {
        list = [];
        buckets.set(pKey, list);
      }
      list.push({
        measureNumber: measure.measureNumber,
        absTick: runningTick + note.onsetTick,
        note,
      });
    }
    runningTick += measure.durationTicks;
  }

  for (const list of buckets.values()) {
    list.sort((a, b) => a.absTick - b.absTick);
    for (let i = 0; i < list.length - 1; i++) {
      const curr = list[i];
      if (!curr.note.tieStart) continue;
      if (explicitTieStarts.has(curr.note.noteId)) continue;
      const next = list[i + 1];
      if (next.note.tieStop || next.absTick === curr.absTick + curr.note.durationTicks) {
        let arr = result.get(curr.measureNumber);
        if (!arr) {
          arr = [];
          result.set(curr.measureNumber, arr);
        }
        arr.push({
          startNoteId: curr.note.noteId,
          endNoteId: next.note.noteId,
          staff: curr.note.staff,
        });
      }
    }
  }

  return result;
}

function renderSpannerXml(
  sp: ScoreSpanner,
  ppq: number,
  measureTimeSigs: Map<number, TimeSignature>,
): string | null {
  const startTimeSig = measureTimeSigs.get(sp.startMeasure) ?? { numerator: 4, denominator: 4 };
  const endTimeSig = measureTimeSigs.get(sp.endMeasure) ?? startTimeSig;
  const startTstamp = formatTstamp(sp.startTick, ppq, startTimeSig);
  const endTstamp = formatTstamp(sp.endTick, ppq, endTimeSig);
  const measureDiff = Math.max(0, sp.endMeasure - sp.startMeasure);
  const tstamp2 = `${measureDiff}m+${endTstamp}`;

  const idAttr = `xml:id="${escapeXml(sp.spannerId)}"`;

  switch (sp.kind) {
    case 'slur': {
      const attrs = [idAttr, `staff="${sp.staff}"`];
      if (sp.startNoteId && sp.endNoteId) {
        attrs.push(`startid="#${escapeXml(sp.startNoteId)}"`, `endid="#${escapeXml(sp.endNoteId)}"`);
      } else {
        attrs.push(`tstamp="${startTstamp}"`, `tstamp2="${tstamp2}"`);
      }
      if (sp.curvedir && sp.curvedir !== 'auto') {
        attrs.push(`curvedir="${sp.curvedir}"`);
      }
      return `<slur ${attrs.join(' ')}/>`;
    }
    case 'tie': {
      if (!sp.startNoteId || !sp.endNoteId) return null;
      return `<tie ${idAttr} staff="${sp.staff}" startid="#${escapeXml(sp.startNoteId)}" endid="#${escapeXml(sp.endNoteId)}"/>`;
    }
    case 'hairpin': {
      const form = sp.hairpinForm ?? 'cres';
      const attrs = [
        idAttr,
        `staff="${sp.staff}"`,
        `form="${form}"`,
        `place="between"`,
      ];
      if (sp.startNoteId && sp.endNoteId) {
        attrs.push(`startid="#${escapeXml(sp.startNoteId)}"`, `endid="#${escapeXml(sp.endNoteId)}"`);
      } else {
        attrs.push(`tstamp="${startTstamp}"`, `tstamp2="${tstamp2}"`);
      }
      return `<hairpin ${attrs.join(' ')}/>`;
    }
    case 'pedal': {
      const style = sp.pedalStyle ?? 'line';
      if (style === 'pedstar') {
        // Classic Ped. / * notation: emit Ped. down glyph in startMeasure (release * is emitted in endMeasure)
        return `<pedal ${idAttr} staff="2" dir="down" form="pedstar" tstamp="${startTstamp}"/>`;
      }
      // Verovio 6.4.1 renders MEI form="pedline" as crisp Ped. + non-overlapping bracket line;
      // form="line" renders a modern bracket without text.
      const meiForm = style === 'altpedstar' ? 'pedline' : 'line';
      const attrs = [
        idAttr,
        `staff="2"`,
        `dir="down"`,
        `form="${meiForm}"`,
        `tstamp="${startTstamp}"`,
        `tstamp2="${tstamp2}"`,
      ];
      return `<pedal ${attrs.join(' ')}/>`;
    }
    case 'octave_shift': {
      const dis = sp.octaveDis ?? 8;
      const disPlace = sp.octaveDisPlace ?? 'above';
      const attrs = [
        idAttr,
        `staff="${sp.staff}"`,
        `dis="${dis}"`,
        `dis.place="${disPlace}"`,
        `tstamp="${startTstamp}"`,
        `tstamp2="${tstamp2}"`,
      ];
      return `<octave ${attrs.join(' ')}/>`;
    }
  }
}

/**
 * Compiles a canonical Layer 3 ScoreDocument (`ppq = 960`) into deterministic MEI 5.1 XML.
 * Every ScoreNote emits its exact `noteId` as `xml:id`, enabling O(1) bi-directional
 * SVG DOM <-> PerformanceNote linkage.
 */
export function compileScoreToMei(score: ScoreDocument): MeiCompileResult {
  const t0 = performance.now();

  const firstMeasure = score.measures[0];
  const initialTimeSig: TimeSignature = firstMeasure?.timeSignature ?? {
    numerator: 4,
    denominator: 4,
  };
  const initialKeySig: KeySignature = firstMeasure?.keySignature ?? {
    fifths: 0,
    mode: 'major',
  };

  // Precompute active time signature per measure for accurate MEI tstamp2 calculations
  const measureTimeSigs = new Map<number, TimeSignature>();
  let runningTs = initialTimeSig;
  for (const m of score.measures) {
    if (m.timeSignature) runningTs = m.timeSignature;
    measureTimeSigs.set(m.measureNumber, runningTs);
  }

  // Index explicit spanners by starting measure (and pedstar '*' releases by ending measure)
  const spannersByMeasure = new Map<number, ScoreSpanner[]>();
  const pedalReleasesByMeasure = new Map<number, ScoreSpanner[]>();
  const explicitTieStarts = new Set<string>();
  for (const sp of score.spanners) {
    if (sp.kind === 'tie' && sp.startNoteId) {
      explicitTieStarts.add(sp.startNoteId);
    }
    let arr = spannersByMeasure.get(sp.startMeasure);
    if (!arr) {
      arr = [];
      spannersByMeasure.set(sp.startMeasure, arr);
    }
    arr.push(sp);

    if (sp.kind === 'pedal' && sp.pedalStyle === 'pedstar') {
      let relArr = pedalReleasesByMeasure.get(sp.endMeasure);
      if (!relArr) {
        relArr = [];
        pedalReleasesByMeasure.set(sp.endMeasure, relArr);
      }
      relArr.push(sp);
    }
  }

  const implicitTiesByMeasure = resolveImplicitTies(score, explicitTieStarts);

  const { pgHead, pgFoot } = buildHeaderXml(score);

  const sectionParts: string[] = [];
  let hasManualBreaks = false;
  let totalNotes = 0;

  let activeKeySig: KeySignature = initialKeySig;
  let activeTimeSig: TimeSignature = initialTimeSig;

  for (let idx = 0; idx < score.measures.length; idx++) {
    const measure = score.measures[idx];

    if (idx > 0) {
      if (measure.pageBreakBefore) {
        sectionParts.push('<pb/>');
        hasManualBreaks = true;
      } else if (measure.systemBreakBefore) {
        sectionParts.push('<sb/>');
        hasManualBreaks = true;
      }

      // Mid-piece key or time signature changes
      const scoreDefAttrs: string[] = [];
      if (
        measure.keySignature &&
        (measure.keySignature.fifths !== activeKeySig.fifths ||
          measure.keySignature.mode !== activeKeySig.mode)
      ) {
        activeKeySig = measure.keySignature;
        scoreDefAttrs.push(
          `key.sig="${keySigToMei(activeKeySig)}"`,
          `key.mode="${activeKeySig.mode}"`,
        );
      }
      if (
        measure.timeSignature &&
        (measure.timeSignature.numerator !== activeTimeSig.numerator ||
          measure.timeSignature.denominator !== activeTimeSig.denominator)
      ) {
        activeTimeSig = measure.timeSignature;
        scoreDefAttrs.push(
          `meter.count="${activeTimeSig.numerator}"`,
          `meter.unit="${activeTimeSig.denominator}"`,
        );
      }
      if (scoreDefAttrs.length > 0) {
        sectionParts.push(`<scoreDef ${scoreDefAttrs.join(' ')}/>`);
      }
    }

    const keyAlterMap = getKeySignatureAlterMap(activeKeySig.fifths);
    const tupletById = new Map<string, ScoreTuplet>();
    for (const tup of measure.tuplets) {
      tupletById.set(tup.tupletId, tup);
    }

    const controlEvents: string[] = [];
    const staffXmls: string[] = [];

    for (const staffNum of [1, 2] as StaffNumber[]) {
      const staffNotes = measure.notes.filter((n) => n.staff === staffNum);
      const staffRests = measure.rests.filter((r) => r.staff === staffNum);
      totalNotes += staffNotes.length;

      // Measure-local accidental state per staff
      const activeAccidState = new Map<string, PitchAlter>();

      // Mid-measure clef changes for this staff
      const clefChangesAtTick = new Map<number, string>();
      for (const cc of measure.clefChanges) {
        if (cc.staff === staffNum) {
          const def = CLEF_MEI_MAP[cc.clef];
          const cAttrs = [`shape="${def.shape}"`, `line="${def.line}"`];
          if (def.dis) cAttrs.push(`dis="${def.dis}"`, `dis.place="${def.disPlace}"`);
          clefChangesAtTick.set(cc.onsetTick, `<clef ${cAttrs.join(' ')}/>`);
        }
      }

      const voiceSet = new Set<VoiceNumber>();
      for (const n of staffNotes) voiceSet.add(n.voice);
      for (const r of staffRests) voiceSet.add(r.voice);

      const voices = [...voiceSet].sort((a, b) => a - b);
      if (voices.length === 0) {
        staffXmls.push(`<staff n="${staffNum}"><layer n="1"><mRest/></layer></staff>`);
        continue;
      }

      const layerXmls: string[] = [];
      for (const voiceNum of voices) {
        const vNotes = staffNotes.filter((n) => n.voice === voiceNum);
        const vRests = staffRests.filter((r) => r.voice === voiceNum);
        const events = buildLayerEvents(vNotes, vRests);

        // Segment events into tuplet runs vs normal runs
        const layerChildren: string[] = [];
        let cursor = 0;
        while (cursor < events.length) {
          const ev = events[cursor];
          if (ev.tupletId && tupletById.has(ev.tupletId)) {
            const tupId = ev.tupletId;
            const tup = tupletById.get(tupId)!;
            const tupEvents: LayerEvent[] = [];
            while (cursor < events.length && events[cursor].tupletId === tupId) {
              tupEvents.push(events[cursor]);
              cursor++;
            }
            const tupInner = renderBeamedRun(
              tupEvents,
              score.ppq,
              activeTimeSig,
              true,
              activeAccidState,
              keyAlterMap,
              controlEvents,
              clefChangesAtTick,
            ).join('');
            layerChildren.push(
              `<tuplet xml:id="${escapeXml(tup.tupletId)}" num="${tup.actual}" numbase="${tup.normal}" bracket.visible="${tup.bracketVisible}" num.visible="${tup.numberVisible}">${tupInner}</tuplet>`,
            );
          } else {
            const normalRun: LayerEvent[] = [];
            while (
              cursor < events.length &&
              !(events[cursor].tupletId && tupletById.has(events[cursor].tupletId!))
            ) {
              normalRun.push(events[cursor]);
              cursor++;
            }
            layerChildren.push(
              ...renderBeamedRun(
                normalRun,
                score.ppq,
                activeTimeSig,
                false,
                activeAccidState,
                keyAlterMap,
                controlEvents,
                clefChangesAtTick,
              ),
            );
          }
        }

        layerXmls.push(`<layer n="${voiceNum}">${layerChildren.join('')}</layer>`);
      }

      staffXmls.push(`<staff n="${staffNum}">${layerXmls.join('')}</staff>`);
    }

    // Dynamics
    for (const dyn of measure.dynamics) {
      const tstamp = formatTstamp(dyn.onsetTick, score.ppq, activeTimeSig);
      const place = dyn.placement === 'between' ? 'between' : dyn.placement;
      controlEvents.push(
        `<dynam xml:id="${escapeXml(dyn.id)}" staff="${dyn.staff}" tstamp="${tstamp}" place="${place}">${escapeXml(dyn.marking)}</dynam>`,
      );
    }

    // Chord symbols (<harm>)
    for (const harm of measure.chordSymbols) {
      const tstamp = formatTstamp(harm.onsetTick, score.ppq, activeTimeSig);
      controlEvents.push(
        `<harm xml:id="${escapeXml(harm.id)}" staff="${harm.staff}" tstamp="${tstamp}">${escapeXml(harm.text)}</harm>`,
      );
    }

    // Directions & tempo markings
    for (const dir of measure.directions) {
      const tstamp = formatTstamp(dir.onsetTick, score.ppq, activeTimeSig);
      if (dir.kind === 'tempo') {
        controlEvents.push(
          `<tempo xml:id="${escapeXml(dir.id)}" staff="${dir.staff}" tstamp="${tstamp}" place="${dir.placement}">${escapeXml(dir.text)}</tempo>`,
        );
      } else {
        controlEvents.push(
          `<dir xml:id="${escapeXml(dir.id)}" staff="${dir.staff}" tstamp="${tstamp}" place="${dir.placement}" fontstyle="italic">${escapeXml(dir.text)}</dir>`,
        );
      }
    }

    // Explicit spanners starting in this measure
    const measureSpanners = spannersByMeasure.get(measure.measureNumber) ?? [];
    for (const sp of measureSpanners) {
      const xml = renderSpannerXml(sp, score.ppq, measureTimeSigs);
      if (xml) controlEvents.push(xml);
    }

    // Classic pedstar '*' release glyphs ending in this measure
    const pedalReleases = pedalReleasesByMeasure.get(measure.measureNumber) ?? [];
    for (const sp of pedalReleases) {
      const endTstamp = formatTstamp(sp.endTick, score.ppq, activeTimeSig);
      controlEvents.push(
        `<pedal xml:id="${escapeXml(sp.spannerId)}_up" staff="2" dir="up" form="pedstar" tstamp="${endTstamp}"/>`,
      );
    }

    // Implicit note-level ties starting in this measure
    const implicitTies = implicitTiesByMeasure.get(measure.measureNumber) ?? [];
    for (const t of implicitTies) {
      controlEvents.push(
        `<tie staff="${t.staff}" startid="#${escapeXml(t.startNoteId)}" endid="#${escapeXml(t.endNoteId)}"/>`,
      );
    }

    const barlineMei = BARLINE_TO_MEI[measure.barlineRight];
    const measureAttrs = [
      `xml:id="${escapeXml(measure.measureId)}"`,
      `n="${measure.measureNumber}"`,
    ];
    if (barlineMei) measureAttrs.push(`right="${barlineMei}"`);

    sectionParts.push(
      `<measure ${measureAttrs.join(' ')}>${staffXmls.join('')}${controlEvents.join('')}</measure>`,
    );
  }

  const meiXml = [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<mei xmlns="http://www.music-encoding.org/ns/mei" meiversion="5.1">`,
    `<meiHead>`,
    `<fileDesc>`,
    `<titleStmt>`,
    `<title>${escapeXml(score.metadata.title)}</title>`,
    score.metadata.composer ? `<composer>${escapeXml(score.metadata.composer)}</composer>` : '',
    `</titleStmt>`,
    `<pubStmt/>`,
    `</fileDesc>`,
    `</meiHead>`,
    `<music>`,
    `<body>`,
    `<mdiv>`,
    `<score>`,
    `<scoreDef meter.count="${initialTimeSig.numerator}" meter.unit="${initialTimeSig.denominator}" key.sig="${keySigToMei(initialKeySig)}" key.mode="${initialKeySig.mode}">`,
    pgHead,
    pgFoot,
    `<staffGrp symbol="brace" bar.thru="true">`,
    `<staffDef n="1" lines="5" clef.shape="G" clef.line="2"/>`,
    `<staffDef n="2" lines="5" clef.shape="F" clef.line="4"/>`,
    `</staffGrp>`,
    `</scoreDef>`,
    `<section>`,
    ...sectionParts,
    `</section>`,
    `</score>`,
    `</mdiv>`,
    `</body>`,
    `</music>`,
    `</mei>`,
  ]
    .filter(Boolean)
    .join('\n');

  const compileMs = Math.round((performance.now() - t0) * 100) / 100;

  return {
    meiXml,
    hasManualBreaks,
    noteCount: totalNotes,
    measureCount: score.measures.length,
    compileMs,
  };
}
