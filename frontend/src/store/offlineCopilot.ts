import type {
  CopilotSuggestion,
  DynamicMarking,
  KeySignature,
  ProjectBundle,
  ProjectCommand,
  TimeSignature,
} from '@rubato/schema';
import type { PedalStyleKind } from './commands';
import { clampBpm } from './musicalityPresets';

const VALID_DENOMINATORS = new Set<TimeSignature['denominator']>([1, 2, 4, 8, 16, 32]);

const MAJOR_KEY_FIFTHS: Record<string, number> = {
  C: 0,
  G: 1,
  D: 2,
  A: 3,
  E: 4,
  B: 5,
  'F#': 6,
  'C#': 7,
  F: -1,
  BB: -2,
  EB: -3,
  AB: -4,
  DB: -5,
  GB: -6,
  CB: -7,
};

const MINOR_KEY_FIFTHS: Record<string, number> = {
  A: 0,
  E: 1,
  B: 2,
  'F#': 3,
  'C#': 4,
  'G#': 5,
  'D#': 6,
  'A#': 7,
  D: -1,
  G: -2,
  C: -3,
  F: -4,
  BB: -5,
  EB: -6,
  AB: -7,
};

const KNOWN_DYNAMICS = new Set<DynamicMarking>([
  'ppp',
  'pp',
  'p',
  'mp',
  'mf',
  'f',
  'ff',
  'fff',
  'sfz',
  'fp',
  'rfz',
]);

const KNOWN_EXPRESSIONS: Array<{ pattern: RegExp; canonical: string }> = [
  { pattern: /\b(dolce)\b/i, canonical: 'dolce' },
  { pattern: /\b(espressivo|espr\.?)\b/i, canonical: 'espressivo' },
  { pattern: /\b(cantabile)\b/i, canonical: 'cantabile' },
  { pattern: /\b(ritardando|rit\.?)\b/i, canonical: 'rit.' },
  { pattern: /\b(rallentando|rall\.?)\b/i, canonical: 'rall.' },
  { pattern: /\b(accelerando|accel\.?)\b/i, canonical: 'accel.' },
  { pattern: /\b(a\s+tempo)\b/i, canonical: 'a tempo' },
  { pattern: /\b(legato)\b/i, canonical: 'legato' },
  { pattern: /\b(rubato)\b/i, canonical: 'con rubato' },
  { pattern: /\b(maestoso)\b/i, canonical: 'maestoso' },
  { pattern: /\b(leggiero)\b/i, canonical: 'leggiero' },
  { pattern: /\b(sotto\s+voce)\b/i, canonical: 'sotto voce' },
  { pattern: /\b(con\s+fuoco)\b/i, canonical: 'con fuoco' },
  { pattern: /\b(morendo)\b/i, canonical: 'morendo' },
];

function makeOfflineCommand(
  commandType: ProjectCommand['commandType'],
  description: string,
  payload: Record<string, unknown>,
): ProjectCommand {
  return {
    commandId: `off_cmd_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
    commandType,
    timestampIso: new Date().toISOString(),
    description,
    payload,
    inversePayload: {},
    source: 'copilot',
  };
}

function makeSuggestion(
  scope: CopilotSuggestion['scope'],
  title: string,
  rationale: string,
  startMeasure: number,
  endMeasure: number,
  commands: ProjectCommand[],
): CopilotSuggestion {
  return {
    suggestionId: `off_sug_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
    scope,
    title,
    rationale,
    startMeasure,
    endMeasure,
    commands,
    status: 'pending',
  };
}

interface MeasureRange {
  start: number;
  end: number;
  explicitLocation: boolean;
  explicitEnd: boolean;
}

function clampBar(n: number, maxMeasure: number): number {
  return Math.max(1, Math.min(maxMeasure, Math.round(n)));
}

function extractMeasureRange(prompt: string, maxMeasure: number): MeasureRange {
  // Range: "from bar 1 to bar 4", "bars 2-5", "measures 3 through 6", "bar 1 to 4"
  const rangeMatch = prompt.match(
    /\b(?:from\s+)?(?:bars?|measures?|m\.?)\s*(\d+)\s*(?:to|through|thru|-|–|—)\s*(?:bars?|measures?|m\.?)?\s*(\d+)\b/i,
  );
  if (rangeMatch) {
    const a = clampBar(Number(rangeMatch[1]), maxMeasure);
    const b = clampBar(Number(rangeMatch[2]), maxMeasure);
    return {
      start: Math.min(a, b),
      end: Math.max(a, b),
      explicitLocation: true,
      explicitEnd: true,
    };
  }

  // Single measure: "at bar 5", "bar 2", "measure 17", "m. 4", "m4"
  const singleMatch = prompt.match(/\b(?:bar|measure|m\.?)\s*(\d+)\b/i);
  if (singleMatch) {
    const bar = clampBar(Number(singleMatch[1]), maxMeasure);
    return { start: bar, end: bar, explicitLocation: true, explicitEnd: false };
  }

  // Beginning / start / opening / first bar
  if (/\b(beginning|start|opening|intro|first\s+(?:bar|measure)|top\s+of)\b/i.test(prompt)) {
    return { start: 1, end: 1, explicitLocation: true, explicitEnd: false };
  }

  // End / last bar / finale
  if (/\b(at\s+the\s+end|last\s+(?:bar|measure)|final\s+(?:bar|measure)|ending)\b/i.test(prompt)) {
    return { start: maxMeasure, end: maxMeasure, explicitLocation: true, explicitEnd: false };
  }

  return { start: 1, end: 1, explicitLocation: false, explicitEnd: false };
}

function detectPedalStyleFromPrompt(prompt: string): PedalStyleKind {
  const lower = prompt.toLowerCase();
  if (
    /\b(ped\s*line|pedline|altpedstar|ped\.?\s*\+?\s*bracket|ped\.?\s*\+?\s*line)\b/.test(lower)
  ) {
    return 'altpedstar';
  }
  if (
    /\b(bracket|brackets|line)\b/.test(lower) &&
    !/\b(ped\.?|pedstar|symbol|star|asterisk)\b/.test(lower)
  ) {
    return 'line';
  }
  return 'pedstar';
}

function pedalStyleDisplayName(style: PedalStyleKind): string {
  if (style === 'pedstar') return 'Ped. *';
  if (style === 'altpedstar') return 'Ped. Line';
  return 'Bracket';
}

function parseKeySignatureFromPrompt(prompt: string): KeySignature | null {
  // Match patterns like "G major", "C# minor", "E flat major", "Bb minor", "F sharp minor", "Eb", "Am"
  const m = prompt.match(
    /\b([A-G])\s*(#|♯|b|♭|\s+sharp|\s+flat)?\s*(major|maj|minor|min|m(?=\b|\s|$))/i,
  );
  if (!m) return null;
  const letter = m[1].toUpperCase();
  const rawAcc = (m[2] ?? '').trim().toLowerCase();
  let acc = '';
  if (rawAcc === '#' || rawAcc === '♯' || rawAcc === 'sharp') acc = '#';
  else if (rawAcc === 'b' || rawAcc === '♭' || rawAcc === 'flat') acc = 'B';
  const rawMode = m[3].toLowerCase();
  const mode: KeySignature['mode'] =
    rawMode.startsWith('min') || rawMode === 'm' ? 'minor' : 'major';
  const keyStr = `${letter}${acc}`;
  const table = mode === 'minor' ? MINOR_KEY_FIFTHS : MAJOR_KEY_FIFTHS;
  if (!(keyStr in table)) return null;
  return { fifths: table[keyStr], mode };
}

function formatKeyDisplay(ks: KeySignature): string {
  const majorNames: Record<number, string> = {
    '-7': 'Cb',
    '-6': 'Gb',
    '-5': 'Db',
    '-4': 'Ab',
    '-3': 'Eb',
    '-2': 'Bb',
    '-1': 'F',
    0: 'C',
    1: 'G',
    2: 'D',
    3: 'A',
    4: 'E',
    5: 'B',
    6: 'F#',
    7: 'C#',
  };
  const minorNames: Record<number, string> = {
    '-7': 'Ab',
    '-6': 'Eb',
    '-5': 'Bb',
    '-4': 'F',
    '-3': 'C',
    '-2': 'G',
    '-1': 'D',
    0: 'A',
    1: 'E',
    2: 'B',
    3: 'F#',
    4: 'C#',
    5: 'G#',
    6: 'D#',
    7: 'A#',
  };
  const tonic = (ks.mode === 'minor' ? minorNames : majorNames)[ks.fifths] ?? 'C';
  return `${tonic} ${ks.mode === 'minor' ? 'Minor' : 'Major'}`;
}

/**
 * Built-in 100% offline, deterministic natural-language command parser.
 * Converts pianist editing requests directly into reviewable, Undo/Redo-backed
 * `CopilotSuggestion[]` with 0 ms latency and zero external LLM calls.
 */
export function parseOfflineCopilotCommand(
  rawPrompt: string,
  project: ProjectBundle,
): CopilotSuggestion[] {
  const prompt = rawPrompt.trim();
  if (!prompt || project.score.measures.length === 0) return [];

  const maxMeasure = project.score.measures.length;
  const range = extractMeasureRange(prompt, maxMeasure);

  // 1. PEDAL COMMANDS ("add pedal pause marks", "add a pedal symbol at the beginning", "use Ped. symbol for all pedals", "remove pedal at bar 1")
  if (/\b(pedal|pedals|ped\.?|pedstar|pedline|altpedstar|sustain)\b/i.test(prompt)) {
    const isRemove = /\b(remove|delete|clear|hide|strip|no\s+pedal)\b/i.test(prompt);
    const mentionsAll = /\b(all|every|entire|whole\s+(?:song|piece|score))\b/i.test(prompt);
    const isPauseOrSplit =
      /\b(pause|pauses|lift|lifts|retake|retakes|release|releases|split|break|breaks|breath|breaths|gap|gaps|chord\s+changes?|every\s+(?:\d+\s+)?(?:bar|bars|measure|measures))\b/i.test(
        prompt,
      );

    if (isPauseOrSplit && !isRemove) {
      const style = detectPedalStyleFromPrompt(prompt);
      const everyMatch = prompt.match(/\bevery\s+(\d+)\s*(?:bars?|measures?)\b/i);
      const splitEveryBars = everyMatch ? Math.max(1, Math.min(8, Number(everyMatch[1]))) : 1;
      const splitMode: 'every_measure' | 'chord_changes' = /\b(chord|chords|harmony|harmonic)\b/i.test(
        prompt,
      )
        ? 'chord_changes'
        : 'every_measure';
      const startMeasure = range.explicitLocation ? range.start : 1;
      const endMeasure = range.explicitEnd
        ? range.end
        : range.explicitLocation
          ? range.start
          : maxMeasure;

      const payload: Record<string, unknown> = {
        op: 'split_pedal_pauses',
        pedalStyle: style,
        splitEveryBars,
        splitMode,
      };
      if (range.explicitLocation) {
        payload.startMeasure = startMeasure;
        payload.endMeasure = endMeasure;
      }

      const scopeLabel = range.explicitLocation
        ? startMeasure === endMeasure
          ? `Bar ${startMeasure}`
          : `Bars ${startMeasure}–${endMeasure}`
        : `all bars (1–${maxMeasure})`;
      const cadenceLabel =
        splitMode === 'chord_changes'
          ? 'at chord changes'
          : splitEveryBars === 1
            ? 'every measure'
            : `every ${splitEveryBars} bars`;

      return [
        makeSuggestion(
          'expression',
          `Add pedal pause/lift marks (${pedalStyleDisplayName(style)} · ${cadenceLabel}) across ${scopeLabel}`,
          splitMode === 'chord_changes'
            ? `Splits sustain pedal spans at chord-change boundaries into crisp ${pedalStyleDisplayName(style)} retakes with audible damper lifts.`
            : `Places crisp, regular ${pedalStyleDisplayName(style)} markings ${cadenceLabel} across ${scopeLabel} (Ped. on beat 1, * lift before the barline).`,
          startMeasure,
          endMeasure,
          [
            makeOfflineCommand(
              'apply_copilot_patch',
              `Split pedals with pause/lift marks (${cadenceLabel}, ${scopeLabel})`,
              payload,
            ),
          ],
        ),
      ];
    }

    if (isRemove) {
      if (mentionsAll) {
        return [
          makeSuggestion(
            'expression',
            'Remove all sustain pedal markings',
            'Clears all sustain pedal spanners across the score (reversible via Undo).',
            1,
            maxMeasure,
            [
              makeOfflineCommand('apply_copilot_patch', 'Remove all pedal markings', {
                op: 'remove_pedal',
                applyToAll: true,
              }),
            ],
          ),
        ];
      }
      return [
        makeSuggestion(
          'expression',
          `Remove pedal marking at Bar ${range.start}`,
          `Removes sustain pedal starting at Bar ${range.start} (reversible via Undo).`,
          range.start,
          range.start,
          [
            makeOfflineCommand('apply_copilot_patch', `Remove pedal at bar ${range.start}`, {
              op: 'remove_pedal',
              measureNumber: range.start,
            }),
          ],
        ),
      ];
    }

    const style = detectPedalStyleFromPrompt(prompt);
    const styleName = pedalStyleDisplayName(style);
    const isStyleSwitch =
      mentionsAll ||
      (!range.explicitLocation &&
        /\b(switch|change|convert|use|style|set\s+pedal\s+style)\b/i.test(prompt));

    if (isStyleSwitch) {
      return [
        makeSuggestion(
          'expression',
          `Use ${styleName} style for all pedals`,
          `Updates all sustain pedal markings across the score to ${styleName} notation.`,
          1,
          maxMeasure,
          [
            makeOfflineCommand('apply_copilot_patch', `Set all pedals to ${style}`, {
              op: 'set_pedal_style',
              pedalStyle: style,
              applyToAll: true,
            }),
          ],
        ),
      ];
    }

    const existingAtStart = project.score.spanners.find(
      (sp) => sp.kind === 'pedal' && sp.startMeasure === range.start,
    );
    const spanLabel =
      range.explicitEnd && range.end > range.start
        ? `Bars ${range.start}–${range.end}`
        : `Bar ${range.start}`;

    const payload: Record<string, unknown> = {
      op: 'add_pedal',
      startMeasure: range.start,
      pedalStyle: style,
    };
    if (range.explicitEnd) {
      payload.endMeasure = range.end;
    }

    return [
      makeSuggestion(
        'expression',
        existingAtStart
          ? `Set ${styleName} pedal symbol at ${spanLabel}`
          : `Add ${styleName} pedal at ${spanLabel}`,
        existingAtStart
          ? `Updates the existing sustain pedal at Bar ${range.start} to ${styleName} notation so Verovio engraves a crisp ${styleName} glyph without duplicating.`
          : `Inserts a sustain pedal (${styleName}) on the bass staff at ${spanLabel}.`,
        range.start,
        existingAtStart && !range.explicitEnd ? existingAtStart.endMeasure : range.end,
        [makeOfflineCommand('apply_copilot_patch', `Add/update ${styleName} pedal at ${spanLabel}`, payload)],
      ),
    ];
  }

  // 2. TIME SIGNATURE COMMANDS ("change time signature to 7/8 at bar 3")
  const meterMatch = prompt.match(
    /(?:time\s+signature|meter|time)\s*(?:to|as|=|:)?\s*(\d{1,2})\s*\/\s*(\d{1,2})|\b(\d{1,2})\s*\/\s*(\d{1,2})\s*(?:time|meter)/i,
  );
  if (meterMatch) {
    const num = Number(meterMatch[1] ?? meterMatch[3]);
    const den = Number(meterMatch[2] ?? meterMatch[4]) as TimeSignature['denominator'];
    if (num >= 1 && num <= 32 && VALID_DENOMINATORS.has(den)) {
      return [
        makeSuggestion(
          'meter_key',
          `Change time signature to ${num}/${den} at Bar ${range.start}`,
          `Applies ${num}/${den} meter starting at Bar ${range.start} and adjusts subsequent measure durations until the next meter change.`,
          range.start,
          range.start,
          [
            makeOfflineCommand(
              'set_measure_time_signature',
              `Set time signature to ${num}/${den} at bar ${range.start}`,
              { measureNumber: range.start, numerator: num, denominator: den },
            ),
          ],
        ),
      ];
    }
  }

  // 3. KEY SIGNATURE COMMANDS ("change key to G major at bar 5")
  if (/\b(key\s+signature|key\s+to|change\s+key|set\s+key|modulate\s+to)\b/i.test(prompt)) {
    const ks = parseKeySignatureFromPrompt(prompt);
    if (ks) {
      const label = formatKeyDisplay(ks);
      return [
        makeSuggestion(
          'meter_key',
          `Change key to ${label} at Bar ${range.start}`,
          `Engraves ${label} starting at Bar ${range.start} and losslessly re-spells accidentals forward while preserving every played MIDI pitch.`,
          range.start,
          range.start,
          [
            makeOfflineCommand(
              'set_measure_key_signature',
              `Set key to ${label} at bar ${range.start}`,
              { measureNumber: range.start, fifths: ks.fifths, mode: ks.mode },
            ),
          ],
        ),
      ];
    }
  }

  // 4. HAIRPINS ("add cresc from bar 1 to bar 4", "add dim at bar 2")
  if (/\b(crescendo|cresc\.?|decrescendo|decresc\.?|diminuendo|dim\.?|hairpin)\b/i.test(prompt)) {
    const isDim = /\b(decrescendo|decresc\.?|diminuendo|dim\.?)\b/i.test(prompt);
    const form = isDim ? 'dim' : 'cres';
    const label = isDim ? 'decrescendo (dim.)' : 'crescendo (cresc.)';
    return [
      makeSuggestion(
        'expression',
        `Add ${label} hairpin (${range.start === range.end ? `Bar ${range.start}` : `Bars ${range.start}–${range.end}`})`,
        `Inserts a ${label} hairpin between the grand-staff staves.`,
        range.start,
        range.end,
        [
          makeOfflineCommand('add_spanner', `Add ${form} hairpin`, {
            kind: 'hairpin',
            hairpinForm: form,
            startMeasure: range.start,
            endMeasure: range.end,
            staff: 1,
          }),
        ],
      ),
    ];
  }

  // 5. TEMPO & TEMPO TEXT COMMANDS ("set tempo to 84 bpm", "set tempo text Andante espressivo")
  const bpmMatch = prompt.match(/\b(?:tempo(?:\s+to)?|bpm)\s*(?:to|=|:)?\s*(\d{2,3})\b|\b(\d{2,3})\s*bpm\b/i);
  if (bpmMatch) {
    const bpm = clampBpm(Number(bpmMatch[1] ?? bpmMatch[2]));
    const text = `♩ = ${bpm}`;
    return [
      makeSuggestion(
        'tempo_text',
        range.start === 1 ? `Set tempo to ${bpm} BPM` : `Set tempo at Bar ${range.start} to ${bpm} BPM`,
        `Updates the engraved tempo marking at Bar ${range.start} to ${text} (preserving Layer 0 recorded audio sync).`,
        range.start,
        range.start,
        [
          makeOfflineCommand('apply_copilot_patch', `Set tempo to ${bpm} BPM at bar ${range.start}`, {
            op: 'set_tempo_text',
            measureNumber: range.start,
            text,
            bpm,
          }),
        ],
      ),
    ];
  }

  const tempoTextMatch = prompt.match(/\bset\s+tempo\s+text\s+(?:to\s+)?["']?([^"']+?)["']?(?:\s+at\s+(?:bar|measure)\s+\d+|\s+at\s+the\s+beginning)?$/i);
  if (tempoTextMatch && tempoTextMatch[1].trim()) {
    const txt = tempoTextMatch[1].trim();
    return [
      makeSuggestion(
        'tempo_text',
        `Set tempo text "${txt}"`,
        `Sets the engraved tempo direction at Bar ${range.start} to "${txt}".`,
        range.start,
        range.start,
        [
          makeOfflineCommand('apply_copilot_patch', `Set tempo text "${txt}"`, {
            op: 'set_tempo_text',
            measureNumber: range.start,
            text: txt,
          }),
        ],
      ),
    ];
  }

  // 6. CHORD SYMBOL COMMANDS ("add chord Cm9 at bar 1", "set chord symbol Fmaj7/C at bar 4")
  const chordMatch = prompt.match(
    /\b(?:chord(?:\s+symbol)?)\s+(?:to\s+)?["']?([A-G][#b♯♭]?(?:maj|min|dim|aug|sus|add|m|M|°|\+)?\d*(?:[#b+-]\d+)*(?:\/[A-G][#b♯♭]?)?)["']?/i,
  );
  if (chordMatch && chordMatch[1]) {
    const symbol = chordMatch[1].trim();
    return [
      makeSuggestion(
        'chords',
        `Add chord ${symbol} at Bar ${range.start}`,
        `Engraves chord symbol "${symbol}" above the treble staff at Bar ${range.start}.`,
        range.start,
        range.start,
        [
          makeOfflineCommand('apply_copilot_patch', `Set chord ${symbol} at bar ${range.start}`, {
            op: 'set_chord_symbol',
            measureNumber: range.start,
            onsetTick: 0,
            symbol,
          }),
        ],
      ),
    ];
  }

  // 7. DYNAMICS ("add mf at bar 2", "add pp at the beginning", "dynamic sfz at bar 4")
  const dynMatch = prompt.match(
    /\b(?:add|set|put|place|insert|mark|dynamic)\s+(?:a\s+)?(?:dynamic\s+)?["']?(ppp|pp|mp|mf|fff|ff|sfz|rfz|fp|p|f)["']?(?=\s|$|[.,!?])/i,
  );
  if (dynMatch) {
    const marking = dynMatch[1].toLowerCase() as DynamicMarking;
    if (KNOWN_DYNAMICS.has(marking)) {
      return [
        makeSuggestion(
          'expression',
          `Add dynamic "${marking}" at Bar ${range.start}`,
          `Places engraved dynamic marking ${marking} between the staves at Bar ${range.start}.`,
          range.start,
          range.start,
          [
            makeOfflineCommand('apply_copilot_patch', `Add dynamic ${marking} at bar ${range.start}`, {
              op: 'add_dynamic',
              measureNumber: range.start,
              onsetTick: 0,
              marking,
              placement: 'between',
            }),
          ],
        ),
      ];
    }
  }

  // 8. CHARACTER / EXPRESSION MARKINGS ("add dolce at bar 2", "add espressivo at beginning")
  for (const expr of KNOWN_EXPRESSIONS) {
    if (expr.pattern.test(prompt)) {
      return [
        makeSuggestion(
          'expression',
          `Add "${expr.canonical}" at Bar ${range.start}`,
          `Engraves italic expression marking "${expr.canonical}" above Bar ${range.start}.`,
          range.start,
          range.start,
          [
            makeOfflineCommand(
              'apply_copilot_patch',
              `Add "${expr.canonical}" expression at bar ${range.start}`,
              {
                op: 'set_character_direction',
                measureNumber: range.start,
                onsetTick: 0,
                text: expr.canonical,
                staff: 1,
                placement: 'above',
              },
            ),
          ],
        ),
      ];
    }
  }

  return [];
}
