import React from 'react';
import { Keyboard, X } from 'lucide-react';

export interface ShortcutsModalProps {
  open: boolean;
  onClose: () => void;
}

interface ShortcutRow {
  keys: string[];
  label: string;
}

const SHORTCUT_GROUPS: Array<{ title: string; rows: ShortcutRow[] }> = [
  {
    title: 'Transport & Playback',
    rows: [
      { keys: ['Space'], label: 'Play / Pause synchronized Mic + Synth' },
      { keys: ['Alt', 'Click Note'], label: 'Play directly from clicked note' },
      { keys: ['B'], label: 'Instant A/B Flip (Original Mic ↔ Grand Piano Synth)' },
      { keys: ['['], label: 'Slow down practice tempo (−10%)' },
      { keys: [']'], label: 'Speed up practice tempo (+10%)' },
      { keys: ['Ctrl/Cmd', 'L'], label: 'Toggle loop region' },
    ],
  },
  {
    title: 'Score & Note Editing',
    rows: [
      { keys: ['↑', '↓'], label: 'Nudge selected note ±1 semitone (w/ piano audition)' },
      { keys: ['Ctrl/Cmd', '↑/↓'], label: 'Transpose selected note ±1 octave' },
      { keys: ['Alt', '↑/↓'], label: 'Move note across Grand Staff (RH ↔ LH)' },
      { keys: ['J'], label: 'Flip enharmonic spelling (♯ ↔ ♭)' },
      { keys: ['T'], label: 'Toggle tie on selected note' },
      { keys: ['S'], label: 'Toggle slur from selected note to next note' },
      { keys: ['L'], label: 'Pin / lock current measure during re-quantization' },
      { keys: ['N'], label: 'Toggle Note Input Mode (then A–G to insert notes)' },
      { keys: ['1–7', '.'], label: 'Select note duration (1/64 → whole) & augmentation dot' },
      { keys: ['Delete'], label: 'Delete selected note' },
      { keys: ['Ctrl/Cmd', 'Z'], label: 'Undo (Shift+Z to Redo)' },
    ],
  },
  {
    title: 'Navigation & Views',
    rows: [
      { keys: ['Tab'], label: 'Jump to next uncertain AMT note (Confidence Audit)' },
      { keys: ['Shift', 'Tab'], label: 'Jump to previous uncertain note' },
      { keys: ['P'], label: 'Toggle 88-Key Piano Roll drawer' },
      { keys: ['Shift', 'S'], label: 'Toggle CQT Spectrogram underlay' },
      { keys: ['W'], label: 'Toggle Beat-Warp barline dragging mode' },
      { keys: ['Esc'], label: 'Clear selection / close open modal' },
    ],
  },
  {
    title: 'Engraving & Help',
    rows: [
      { keys: ['?'], label: 'Open / close this Keyboard Shortcuts cheat sheet' },
      { keys: ['Ctrl/Cmd', 'S'], label: 'Save project immediately to .pscribe storage' },
    ],
  },
];

export const ShortcutsModal: React.FC<ShortcutsModalProps> = ({ open, onClose }) => {
  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-xs"
      data-testid="shortcuts-modal"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="w-full max-w-2xl rounded-xl border border-[#2A2F3D] bg-[#171A21] shadow-2xl overflow-hidden">
        <div className="flex items-center justify-between border-b border-[#2A2F3D] bg-[#14171E] px-5 py-3.5">
          <div className="flex items-center gap-2.5">
            <Keyboard className="h-4 w-4 text-[#E5A93C]" />
            <div>
              <h2 className="font-score-serif text-lg font-bold text-[#FCFBF7]">
                Rubato Keyboard Shortcuts
              </h2>
              <p className="text-[11px] text-[#8E96AA]">
                MuseScore / Dorico / DAW muscle memory across Score, Waveform &amp; Piano Roll
              </p>
            </div>
          </div>
          <button
            type="button"
            aria-label="Close Shortcuts"
            onClick={onClose}
            className="rounded p-1 text-[#8E96AA] hover:bg-[#212530] hover:text-[#FCFBF7] cursor-pointer"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="max-h-[72vh] overflow-y-auto p-5 grid grid-cols-1 gap-4 md:grid-cols-2">
          {SHORTCUT_GROUPS.map((group) => (
            <section
              key={group.title}
              className="rounded-lg border border-[#2A2F3D] bg-[#101217] p-3.5 space-y-2.5"
            >
              <h3 className="text-[10px] font-semibold uppercase tracking-wider text-[#E5A93C]">
                {group.title}
              </h3>
              <div className="space-y-2">
                {group.rows.map((row) => (
                  <div
                    key={row.label}
                    className="flex items-center justify-between gap-2 text-[11px]"
                  >
                    <span className="text-[#C8CDD9]">{row.label}</span>
                    <div className="flex shrink-0 items-center gap-1">
                      {row.keys.map((k) => (
                        <kbd
                          key={k}
                          className="rounded border border-[#32384A] bg-[#1C202B] px-1.5 py-0.5 font-mono-tabular text-[10px] font-semibold text-[#FCFBF7]"
                        >
                          {k}
                        </kbd>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            </section>
          ))}
        </div>
      </div>
    </div>
  );
};
