import type {
  AudioMetadata,
  MusicalityInterpretation,
  PerformanceTranscription,
  PinnedOverrides,
  ProjectBundle,
  ProjectManifest,
  ProjectSummary,
  ScoreDocument,
} from '@rubato/schema';

import manifestJson from '../../../tests/fixtures/nocturne_sample.pscribe/manifest.json';
import audioMetaJson from '../../../tests/fixtures/nocturne_sample.pscribe/audio/audio_meta.json';
import performanceJson from '../../../tests/fixtures/nocturne_sample.pscribe/transcriptions/run_01_transkun.json';
import musicalityJson from '../../../tests/fixtures/nocturne_sample.pscribe/musicality.json';
import scoreJson from '../../../tests/fixtures/nocturne_sample.pscribe/score.json';
import pinnedOverridesJson from '../../../tests/fixtures/nocturne_sample.pscribe/history/pinned_overrides.json';

export function getBundledNocturneBundle(): ProjectBundle {
  return structuredClone({
    manifest: manifestJson as unknown as ProjectManifest,
    audioMeta: audioMetaJson as unknown as AudioMetadata,
    performance: performanceJson as unknown as PerformanceTranscription,
    musicality: musicalityJson as unknown as MusicalityInterpretation,
    score: scoreJson as unknown as ScoreDocument,
    pinnedOverrides: pinnedOverridesJson as unknown as PinnedOverrides,
  });
}

export function buildSummaryFromBundle(bundle: ProjectBundle): ProjectSummary {
  const firstMeasure = bundle.score.measures[0];
  const take = bundle.audioMeta.takes[0];
  return {
    projectId: bundle.manifest.projectId,
    name: bundle.manifest.name,
    title: bundle.score.metadata.title,
    composer: bundle.score.metadata.composer ?? null,
    keySignature: firstMeasure?.keySignature ?? null,
    timeSignature: firstMeasure?.timeSignature ?? null,
    measureCount: bundle.score.measures.length,
    durationMs: take?.durationMs ?? 0,
    createdAtIso: bundle.manifest.createdAtIso,
    updatedAtIso: bundle.manifest.updatedAtIso,
    tags: bundle.score.metadata.tags,
    hasAudio: bundle.audioMeta.takes.length > 0,
    hasTranscription: Boolean(bundle.performance),
  };
}
