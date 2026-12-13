import React from 'react';
import { Activity, Mic, Radio, SlidersHorizontal, Waves } from 'lucide-react';
import { useStudioStore } from '@/store/useStudioStore';

export const StudioRecordView: React.FC = () => {
  const activeProject = useStudioStore((s) => s.activeProject);
  const setMode = useStudioStore((s) => s.setMode);
  const take = activeProject.audioMeta.takes[0];

  const keys = Array.from({ length: 52 }, (_, i) => i);

  return (
    <div className="mx-auto max-w-5xl px-8 py-10 space-y-6" data-testid="studio-record-view">
      <div className="flex items-end justify-between border-b border-[#2A2F3D] pb-5">
        <div>
          <p className="text-[11px] font-semibold tracking-[0.14em] text-[#E05263] uppercase">
            Stage 0 · Dual-Truth Acoustic Capture
          </p>
          <h1 className="mt-1 font-score-serif text-3xl font-bold text-[#FCFBF7]">
            Live Listening Studio
          </h1>
          <p className="mt-1 text-xs text-[#8E96AA]">
            48 kHz / 24-bit lossless PipeWire capture · Automatic A4 micro-tuning · Local polyphonic
            Transkun V2 AMT.
          </p>
        </div>

        <button
          type="button"
          onClick={() => setMode('score')}
          className="rounded-md bg-[#E5A93C] px-4 py-2 text-xs font-semibold text-[#101217] hover:bg-[#EEB752] cursor-pointer"
        >
          Inspect Transcribed Score →
        </button>
      </div>

      {/* Acoustic Telemetry Strip */}
      <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
        <div className="rounded-xl border border-[#2A2F3D] bg-[#171A21] p-4">
          <div className="flex items-center gap-2 text-xs text-[#8E96AA]">
            <Radio className="h-4 w-4 text-[#E5A93C]" />
            <span>A4 Piano Reference Tuning</span>
          </div>
          <div className="mt-2 font-mono-tabular text-2xl font-semibold text-[#FCFBF7]">
            {(take?.tuningAnalysis.detectedA4Hz ?? 440).toFixed(1)} Hz
          </div>
          <div className="mt-1 font-mono-tabular text-[11px] text-[#3DB8A8]">
            {(take?.tuningAnalysis.centsOffsetFrom440 ?? 0).toFixed(1)} cents vs A440 · Analytic
            soxr compensated
          </div>
        </div>

        <div className="rounded-xl border border-[#2A2F3D] bg-[#171A21] p-4">
          <div className="flex items-center gap-2 text-xs text-[#8E96AA]">
            <Waves className="h-4 w-4 text-[#3DB8A8]" />
            <span>Room Noise & Reverb Profile</span>
          </div>
          <div className="mt-2 font-mono-tabular text-2xl font-semibold text-[#FCFBF7]">
            {(take?.acousticProfile.noiseFloorDbfs ?? -62).toFixed(1)} dBFS
          </div>
          <div className="mt-1 font-mono-tabular text-[11px] text-[#8E96AA]">
            Estimated RT60: {take?.acousticProfile.estimatedRt60Sec?.toFixed(2) ?? '0.68'} s ·{' '}
            {take?.acousticProfile.clippingSampleCount ?? 0} clipped samples
          </div>
        </div>

        <div className="rounded-xl border border-[#2A2F3D] bg-[#171A21] p-4">
          <div className="flex items-center gap-2 text-xs text-[#8E96AA]">
            <SlidersHorizontal className="h-4 w-4 text-[#8B7CF6]" />
            <span>Capture Device & Mode</span>
          </div>
          <div className="mt-2 truncate text-sm font-semibold text-[#FCFBF7]">
            {take?.deviceName ?? 'PipeWire Stereo Condenser'}
          </div>
          <div className="mt-1 font-mono-tabular text-[11px] text-[#8E96AA]">
            Free-Time Rubato · 48 kHz / 24-bit FLAC
          </div>
        </div>
      </div>

      {/* Live 88-Key HUD Preview */}
      <div className="rounded-xl border border-[#2A2F3D] bg-[#14171E] p-6">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2 text-xs font-medium text-[#FCFBF7]">
            <Activity className="h-4 w-4 text-[#E5A93C]" />
            <span>88-Key Live Pitch Activity HUD</span>
          </div>
          <span className="flex items-center gap-1.5 rounded-full border border-[#2A2F3D] bg-[#101217] px-3 py-1 font-mono-tabular text-[11px] text-[#8E96AA]">
            <Mic className="h-3 w-3 text-[#E05263]" />
            Standby · Ready for M1 WebSocket Stream
          </span>
        </div>

        <div className="mt-5 flex h-24 items-end gap-[2px] rounded-lg border border-[#2A2F3D] bg-[#0B0D11] p-2">
          {keys.map((k) => {
            const highlighted = [18, 22, 25, 29, 32].includes(k);
            return (
              <div
                key={k}
                className="flex-1 rounded-b-[2px] transition-colors"
                style={{
                  height: '100%',
                  backgroundColor: highlighted ? '#E5A93C' : '#E7E4DC',
                  opacity: highlighted ? 0.95 : 0.82,
                }}
              />
            );
          })}
        </div>
      </div>
    </div>
  );
};
