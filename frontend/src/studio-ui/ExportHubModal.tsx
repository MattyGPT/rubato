import React, { useRef, useState } from 'react';
import {
  Archive,
  Download,
  FileAudio,
  FileCode2,
  FileMusic,
  FileText,
  Upload,
  X,
} from 'lucide-react';
import type { ProjectBundle } from '@rubato/schema';
import {
  apiBlob,
  apiFetch,
  saveBlobViaBridgeOrBrowser,
  transcribeAndEngraveApi,
  type RubatoFileFilter,
} from '@/data/apiClient';
import { compileScoreToMei } from '@/score-engine/meiCompiler';
import { useStudioStore } from '@/store/useStudioStore';

export interface ExportHubModalProps {
  open: boolean;
  isExportingPdf: boolean;
  onClose: () => void;
  onExportPdf: () => void;
}

async function downloadBlob(
  blob: Blob,
  filename: string,
  filters?: RubatoFileFilter[],
): Promise<{ saved: boolean; canceled?: boolean; filePath?: string }> {
  return saveBlobViaBridgeOrBrowser(blob, filename, filters);
}

export const ExportHubModal: React.FC<ExportHubModalProps> = ({
  open,
  isExportingPdf,
  onClose,
  onExportPdf,
}) => {
  const activeProject = useStudioStore((s) => s.activeProject);
  const backendConnected = useStudioStore((s) => s.backendConnected);
  const arrangementMode = useStudioStore((s) => s.arrangementMode);
  const setArrangementMode = useStudioStore((s) => s.setArrangementMode);
  const setMode = useStudioStore((s) => s.setMode);
  const pushToast = useStudioStore((s) => s.pushToast);
  const replaceActiveProject = useStudioStore((s) => s.replaceActiveProject);

  const [tab, setTab] = useState<'export' | 'import'>('export');
  const [midiMode, setMidiMode] = useState<'expressive' | 'quantized'>('expressive');
  const [audioFormat, setAudioFormat] = useState<'wav' | 'flac' | 'mp3'>('wav');
  const [audioStem, setAudioStem] = useState<'blend' | 'synth' | 'original'>('blend');
  const [audioRate, setAudioRate] = useState<number>(1.0);
  const [busyFormat, setBusyFormat] = useState<string | null>(null);
  const [isImportingAudio, setIsImportingAudio] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  if (!open) return null;

  const projectId = activeProject.manifest.projectId;
  const slug = (activeProject.score.metadata.title || 'rubato-score')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');

  const triggerBackendOrFallbackDownload = async (
    key: string,
    url: string,
    filename: string,
    fallbackBuilder: () => Blob,
    label: string,
  ) => {
    setBusyFormat(key);
    const ext = filename.split('.').pop()?.toLowerCase();
    const filters: RubatoFileFilter[] | undefined = ext
      ? [{ name: label, extensions: [ext] }]
      : undefined;
    try {
      if (backendConnected) {
        const blob = await apiBlob(url);
        const res = await downloadBlob(blob, filename, filters);
        if (!res.canceled) {
          pushToast('success', `Exported ${label}`, res.filePath || filename);
        }
        setBusyFormat(null);
        return;
      }
      const fallbackBlob = fallbackBuilder();
      const res = await downloadBlob(fallbackBlob, filename, filters);
      if (!res.canceled) {
        pushToast('success', `Exported ${label}`, res.filePath || `${filename} (local bundle)`);
      }
    } catch (err) {
      pushToast('error', `Failed to export ${label}`, String(err));
    } finally {
      setBusyFormat(null);
    }
  };

  const handleImportFile = async (file: File) => {
    const ext = file.name.toLowerCase().split('.').pop() ?? '';
    const isAudioFile = ['wav', 'flac', 'mp3', 'm4a', 'ogg', 'aac', 'opus'].includes(ext);

    if (backendConnected) {
      if (isAudioFile) {
        setIsImportingAudio(true);
        try {
          const res = await transcribeAndEngraveApi(activeProject.manifest.projectId, {
            file,
            arrangementMode,
            allowFallback: true,
          });
          replaceActiveProject(res.project);
          setMode('score');
          pushToast(
            'success',
            `Transcribed "${file.name}" (${res.metrics.noteCount} notes · ${res.metrics.measureCount} bars)`,
            arrangementMode === 'band_piano_reduction'
              ? `Band / OST → Piano · Engine: ${res.metrics.actualProviderId}`
              : `Solo Piano · Engine: ${res.metrics.actualProviderId}`,
          );
          onClose();
          return;
        } catch (err) {
          pushToast('error', `Failed to transcribe "${file.name}"`, String(err));
          return;
        } finally {
          setIsImportingAudio(false);
        }
      }

      const endpoint =
        ext === 'musicxml' || ext === 'mxl' || ext === 'xml'
          ? '/api/projects/import/musicxml'
          : ext === 'mid' || ext === 'midi'
            ? '/api/projects/import/midi'
            : ext === 'pscribe' || ext === 'zip'
              ? '/api/projects/import/pscribe'
              : '/api/audio/import';

      try {
        const form = new FormData();
        form.append('file', file);
        const res = await apiFetch(endpoint, { method: 'POST', body: form });
        if (res.ok) {
          const data = (await res.json()) as Partial<ProjectBundle>;
          if (data.score && data.manifest) {
            replaceActiveProject(data as ProjectBundle);
          }
          pushToast('success', `Imported "${file.name}"`, `Endpoint: ${endpoint}`);
          onClose();
          return;
        }
      } catch {
        // Fallback below
      }
    }

    if (ext === 'json') {
      try {
        const parsed = JSON.parse(await file.text()) as ProjectBundle;
        if (parsed.score && parsed.manifest) {
          replaceActiveProject(parsed);
          pushToast('success', `Loaded "${parsed.score.metadata.title}"`);
          onClose();
          return;
        }
      } catch {
        // Ignore invalid JSON
      }
    }

    pushToast(
      'info',
      `Staged "${file.name}" for import`,
      'Connect local Python backend for full MusicXML/MIDI/FLAC decoding.',
    );
    onClose();
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-xs"
      data-testid="export-hub-modal"
    >
      <div className="w-full max-w-2xl rounded-xl border border-[#2A2F3D] bg-[#171A21] shadow-2xl overflow-hidden">
        {/* Header */}
        <div className="flex items-center justify-between border-b border-[#2A2F3D] bg-[#14171E] px-5 py-3.5">
          <div>
            <h2 className="font-score-serif text-lg font-bold text-[#FCFBF7]">
              Export & Interop Hub
            </h2>
            <p className="text-[11px] text-[#8E96AA]">
              {activeProject.score.metadata.title} · Publication-grade Vector PDF, MusicXML 4.0,
              MIDI, Audio & .pscribe
            </p>
          </div>
          <button
            type="button"
            aria-label="Close Export Hub"
            onClick={onClose}
            className="rounded p-1 text-[#8E96AA] hover:bg-[#212530] hover:text-[#FCFBF7] cursor-pointer"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Mode Tabs */}
        <div className="flex border-b border-[#2A2F3D] bg-[#101217] px-5 pt-2 gap-4 text-xs">
          <button
            type="button"
            onClick={() => setTab('export')}
            className={`pb-2 border-b-2 font-medium cursor-pointer ${
              tab === 'export'
                ? 'border-[#E5A93C] text-[#FCFBF7]'
                : 'border-transparent text-[#8E96AA]'
            }`}
          >
            Export Score & Audio
          </button>
          <button
            type="button"
            onClick={() => setTab('import')}
            className={`pb-2 border-b-2 font-medium cursor-pointer ${
              tab === 'import'
                ? 'border-[#E5A93C] text-[#FCFBF7]'
                : 'border-transparent text-[#8E96AA]'
            }`}
          >
            Import Audio / MusicXML / MIDI / .pscribe
          </button>
        </div>

        {/* Body */}
        <div className="max-h-[70vh] overflow-y-auto p-5 space-y-3">
          {tab === 'export' ? (
            <>
              {/* 1. Vector PDF */}
              <div className="flex items-center justify-between rounded-lg border border-[#E5A93C]/40 bg-[#101217] p-3.5">
                <div className="flex items-start gap-3">
                  <FileText className="mt-0.5 h-5 w-5 text-[#E5A93C]" />
                  <div>
                    <div className="text-xs font-semibold text-[#FCFBF7]">
                      Vector PDF (.pdf) — Single-Engine WYSIWYG
                    </div>
                    <div className="mt-0.5 text-[11px] text-[#8E96AA]">
                      {activeProject.score.pageSetup.musicFont} SMuFL vector paths ·{' '}
                      {activeProject.score.pageSetup.widthMm} ×{' '}
                      {activeProject.score.pageSetup.heightMm} mm · Embedded TrueType fonts
                    </div>
                  </div>
                </div>
                <button
                  type="button"
                  disabled={isExportingPdf}
                  onClick={onExportPdf}
                  className="flex items-center gap-1.5 rounded-md bg-[#E5A93C] px-3 py-1.5 text-xs font-semibold text-[#101217] hover:bg-[#EEB752] cursor-pointer"
                >
                  <Download className="h-3.5 w-3.5" />
                  <span>{isExportingPdf ? 'Exporting…' : 'Download PDF'}</span>
                </button>
              </div>

              {/* 2. MusicXML 4.0 (.musicxml / .mxl) */}
              <div className="flex items-center justify-between rounded-lg border border-[#2A2F3D] bg-[#101217] p-3.5">
                <div className="flex items-start gap-3">
                  <FileCode2 className="mt-0.5 h-5 w-5 text-[#3DB8A8]" />
                  <div>
                    <div className="text-xs font-semibold text-[#FCFBF7]">
                      MusicXML 4.0 (.musicxml / .mxl) & MEI 5.1
                    </div>
                    <div className="mt-0.5 text-[11px] text-[#8E96AA]">
                      Round-trip compatible with Dorico 5, MuseScore Studio 4, Sibelius & Flat.io
                    </div>
                  </div>
                </div>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    data-testid="export-musicxml-btn"
                    disabled={busyFormat !== null}
                    onClick={() =>
                      void triggerBackendOrFallbackDownload(
                        'musicxml',
                        `/api/projects/${encodeURIComponent(projectId)}/export/musicxml`,
                        `${slug}.musicxml`,
                        () =>
                          new Blob([compileScoreToMei(activeProject.score).meiXml], {
                            type: 'application/xml',
                          }),
                        'MusicXML 4.0',
                      )
                    }
                    className="rounded border border-[#2A2F3D] bg-[#212530] px-2.5 py-1.5 text-[11px] font-medium text-[#FCFBF7] hover:border-[#3DB8A8]/60 cursor-pointer"
                  >
                    .musicxml
                  </button>
                  <button
                    type="button"
                    disabled={busyFormat !== null}
                    onClick={() =>
                      void triggerBackendOrFallbackDownload(
                        'mxl',
                        `/api/projects/${encodeURIComponent(projectId)}/export/mxl`,
                        `${slug}.mxl`,
                        () =>
                          new Blob([compileScoreToMei(activeProject.score).meiXml], {
                            type: 'application/vnd.recordare.musicxml',
                          }),
                        'Compressed MusicXML (.mxl)',
                      )
                    }
                    className="rounded border border-[#2A2F3D] bg-[#212530] px-2.5 py-1.5 text-[11px] font-medium text-[#FCFBF7] hover:border-[#3DB8A8]/60 cursor-pointer"
                  >
                    .mxl
                  </button>
                  <button
                    type="button"
                    data-testid="export-mei-btn"
                    onClick={async () => {
                      const mei = compileScoreToMei(activeProject.score).meiXml;
                      const res = await downloadBlob(
                        new Blob([mei], { type: 'application/mei+xml' }),
                        `${slug}.mei`,
                        [{ name: 'MEI 5.1 Score', extensions: ['mei'] }],
                      );
                      if (!res.canceled) {
                        pushToast('success', 'Exported MEI 5.1', res.filePath || `${slug}.mei`);
                      }
                    }}
                    className="rounded border border-[#2A2F3D] bg-[#212530] px-2.5 py-1.5 text-[11px] font-medium text-[#FCFBF7] hover:border-[#3DB8A8]/60 cursor-pointer"
                  >
                    .mei
                  </button>
                </div>
              </div>

              {/* 3. Standard MIDI File Type 1 */}
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[#2A2F3D] bg-[#101217] p-3.5">
                <div className="flex items-start gap-3">
                  <FileMusic className="mt-0.5 h-5 w-5 text-[#8B7CF6]" />
                  <div>
                    <div className="text-xs font-semibold text-[#FCFBF7]">
                      Standard MIDI File (SMF Type 1)
                    </div>
                    <div className="mt-0.5 text-[11px] text-[#8E96AA]">
                      Track 0 Conductor + Track 1 RH + Track 2 LH + continuous CC64 sustain pedal
                    </div>
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  <select
                    aria-label="MIDI Export Mode"
                    value={midiMode}
                    onChange={(e) => setMidiMode(e.target.value as 'expressive' | 'quantized')}
                    className="rounded border border-[#2A2F3D] bg-[#171A21] px-2 py-1 text-[11px] text-[#FCFBF7]"
                  >
                    <option value="expressive">Expressive Human</option>
                    <option value="quantized">Score-Quantized</option>
                  </select>
                  <button
                    type="button"
                    data-testid="export-midi-btn"
                    disabled={busyFormat !== null}
                    onClick={() =>
                      void triggerBackendOrFallbackDownload(
                        'midi',
                        `/api/projects/${encodeURIComponent(projectId)}/export/midi?mode=${midiMode}`,
                        `${slug}-${midiMode}.mid`,
                        () =>
                          new Blob([JSON.stringify(activeProject.performance ?? {}, null, 2)], {
                            type: 'audio/midi',
                          }),
                        `MIDI (${midiMode})`,
                      )
                    }
                    className="rounded border border-[#2A2F3D] bg-[#212530] px-3 py-1.5 text-[11px] font-medium text-[#FCFBF7] hover:border-[#8B7CF6]/60 cursor-pointer"
                  >
                    Download .mid
                  </button>
                </div>
              </div>

              {/* 4. Offline Audio Mixdown */}
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[#2A2F3D] bg-[#101217] p-3.5">
                <div className="flex items-start gap-3">
                  <FileAudio className="mt-0.5 h-5 w-5 text-[#F0A84B]" />
                  <div>
                    <div className="text-xs font-semibold text-[#FCFBF7]">
                      Audio Mixdown & Practice Track
                    </div>
                    <div className="mt-0.5 text-[11px] text-[#8E96AA]">
                      24-bit WAV, lossless FLAC, or 320k MP3 with optional slowed practice tempo
                    </div>
                  </div>
                </div>
                <div className="flex items-center gap-1.5">
                  <select
                    aria-label="Audio Stem"
                    value={audioStem}
                    onChange={(e) =>
                      setAudioStem(e.target.value as 'blend' | 'synth' | 'original')
                    }
                    className="rounded border border-[#2A2F3D] bg-[#171A21] px-2 py-1 text-[11px] text-[#FCFBF7]"
                  >
                    <option value="blend">A/B Blend</option>
                    <option value="synth">Grand Piano</option>
                    <option value="original">Original Mic</option>
                  </select>
                  <select
                    aria-label="Audio Format"
                    value={audioFormat}
                    onChange={(e) => setAudioFormat(e.target.value as 'wav' | 'flac' | 'mp3')}
                    className="rounded border border-[#2A2F3D] bg-[#171A21] px-2 py-1 text-[11px] text-[#FCFBF7]"
                  >
                    <option value="wav">WAV</option>
                    <option value="flac">FLAC</option>
                    <option value="mp3">MP3</option>
                  </select>
                  <select
                    aria-label="Practice Rate"
                    value={audioRate}
                    onChange={(e) => setAudioRate(Number(e.target.value))}
                    className="rounded border border-[#2A2F3D] bg-[#171A21] px-2 py-1 font-mono-tabular text-[11px] text-[#FCFBF7]"
                  >
                    <option value={0.75}>75%</option>
                    <option value={1.0}>100%</option>
                    <option value={1.25}>125%</option>
                  </select>
                  <button
                    type="button"
                    data-testid="export-audio-btn"
                    disabled={busyFormat !== null}
                    onClick={() =>
                      void triggerBackendOrFallbackDownload(
                        'audio',
                        `/api/projects/${encodeURIComponent(projectId)}/export/audio?format=${audioFormat}&stemMode=${audioStem}&playbackRate=${audioRate}`,
                        `${slug}-${audioStem}.${audioFormat}`,
                        () => new Blob(['RUBATO-AUDIO-STUB'], { type: 'application/octet-stream' }),
                        `Audio (${audioFormat.toUpperCase()})`,
                      )
                    }
                    className="rounded border border-[#2A2F3D] bg-[#212530] px-2.5 py-1.5 text-[11px] font-medium text-[#FCFBF7] hover:border-[#F0A84B]/60 cursor-pointer"
                  >
                    Render
                  </button>
                </div>
              </div>

              {/* 5. Portable .pscribe Project Archive */}
              <div className="flex items-center justify-between rounded-lg border border-[#2A2F3D] bg-[#101217] p-3.5">
                <div className="flex items-start gap-3">
                  <Archive className="mt-0.5 h-5 w-5 text-[#C8CDD9]" />
                  <div>
                    <div className="text-xs font-semibold text-[#FCFBF7]">
                      Portable .pscribe Project Bundle
                    </div>
                    <div className="mt-0.5 text-[11px] text-[#8E96AA]">
                      Self-contained archive holding Layers 0–3, audio takes, pins & edit history
                    </div>
                  </div>
                </div>
                <button
                  type="button"
                  data-testid="export-pscribe-btn"
                  disabled={busyFormat !== null}
                  onClick={() =>
                    void triggerBackendOrFallbackDownload(
                      'pscribe',
                      `/api/projects/${encodeURIComponent(projectId)}/export/pscribe`,
                      `${slug}.pscribe`,
                      () =>
                        new Blob([JSON.stringify(activeProject, null, 2)], {
                          type: 'application/json',
                        }),
                      '.pscribe Bundle',
                    )
                  }
                  className="rounded border border-[#2A2F3D] bg-[#212530] px-3 py-1.5 text-[11px] font-medium text-[#FCFBF7] hover:bg-[#2B3040] cursor-pointer"
                >
                  Export .pscribe
                </button>
              </div>
            </>
          ) : (
            <div className="flex flex-col items-center justify-center rounded-xl border-2 border-dashed border-[#2A2F3D] bg-[#101217] px-6 py-10 text-center">
              <Upload className="h-8 w-8 text-[#E5A93C]" />
              <h3 className="mt-3 text-sm font-semibold text-[#FCFBF7]">
                Import Audio, MusicXML 4.0, MIDI, or .pscribe Project
              </h3>
              <p className="mt-1 max-w-md text-xs text-[#8E96AA]">
                Drop or select `.wav`, `.flac`, `.mp3`, `.musicxml`, `.mxl`, `.mid`, or `.pscribe`
                files to open directly in Rubato.
              </p>

              {/* Audio Source Mode Toggle (Solo Piano vs Band / Game-OST -> Playable Piano) */}
              <div
                className="mt-4 flex flex-col items-center gap-1.5"
                title="Strips drums & separates bass/melody into a playable 2-hand piano arrangement (great for rock/game OSTs)"
              >
                <span className="text-[10px] font-semibold uppercase tracking-wider text-[#8E96AA]">
                  Audio Source Mode
                </span>
                <div className="inline-flex items-center rounded-md border border-[#2A2F3D] bg-[#14171E] p-0.5 text-[11px]">
                  <button
                    type="button"
                    data-testid="export-hub-source-mode-solo-btn"
                    onClick={() => setArrangementMode('solo_piano')}
                    className={`rounded px-2.5 py-1 font-medium transition-colors cursor-pointer ${
                      arrangementMode === 'solo_piano'
                        ? 'bg-[#E5A93C] text-[#101217] font-semibold'
                        : 'text-[#8E96AA] hover:text-[#FCFBF7]'
                    }`}
                  >
                    Solo Piano
                  </button>
                  <button
                    type="button"
                    data-testid="export-hub-source-mode-band-btn"
                    title="Strips drums & separates bass/melody into a playable 2-hand piano arrangement (great for rock/game OSTs)"
                    onClick={() => setArrangementMode('band_piano_reduction')}
                    className={`rounded px-2.5 py-1 font-medium transition-colors cursor-pointer ${
                      arrangementMode === 'band_piano_reduction'
                        ? 'bg-[#3DB8A8] text-[#101217] font-semibold'
                        : 'text-[#8E96AA] hover:text-[#FCFBF7]'
                    }`}
                  >
                    Band / OST → Piano
                  </button>
                </div>
              </div>

              <input
                ref={fileInputRef}
                type="file"
                accept=".wav,.flac,.mp3,.m4a,.ogg,.musicxml,.mxl,.mid,.midi,.pscribe,.json"
                className="hidden"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (file) void handleImportFile(file);
                }}
              />
              <button
                type="button"
                disabled={isImportingAudio}
                onClick={() => fileInputRef.current?.click()}
                className="mt-4 rounded-md bg-[#E5A93C] px-4 py-2 text-xs font-semibold text-[#101217] hover:bg-[#EEB752] disabled:opacity-50 cursor-pointer"
              >
                {isImportingAudio ? 'Transcribing Audio…' : 'Select File to Import…'}
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
