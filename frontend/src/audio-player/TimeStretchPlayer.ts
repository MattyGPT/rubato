export const MIN_PLAYBACK_RATE = 0.25;
export const MAX_PLAYBACK_RATE = 2.0;
export const WSOLA_WINDOW_SIZE = 2048;
export const WSOLA_SYNTHESIS_HOP = 512;

/**
 * Compute explicit algorithmic group delay (ms) for WSOLA overlap-add processing.
 * Used by PlaybackEngine to delay synth lookahead events so A/B streams align within < 5 ms.
 */
export function computeWsolaLatencyMs(
  sampleRateHz: number,
  windowSize: number = WSOLA_WINDOW_SIZE,
): number {
  if (!Number.isFinite(sampleRateHz) || sampleRateHz <= 0) {
    return 0;
  }
  return ((windowSize / 2) / sampleRateHz) * 1000;
}

/**
 * Inline AudioWorkletProcessor implementing pitch-preserving WSOLA (Waveform Similarity
 * Overlap-Add) with Hann-windowed 75% overlap and cross-correlation phase alignment.
 */
const WSOLA_WORKLET_SOURCE = `
class RubatoWsolaProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.windowSize = ${WSOLA_WINDOW_SIZE};
    this.synHop = ${WSOLA_SYNTHESIS_HOP};
    this.searchRadius = 128;
    this.channels = [];
    this.totalSamples = 0;
    this.playing = false;
    this.playbackRate = 1.0;
    this.loopEnabled = false;
    this.loopStartSample = 0;
    this.loopEndSample = 0;

    // Precompute Hann window normalized for 75% overlap-add (sum of 4 overlapping windows = 2.0)
    this.hann = new Float32Array(this.windowSize);
    for (let i = 0; i < this.windowSize; i++) {
      this.hann[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / this.windowSize)) * 0.5;
    }

    // Ring buffer for overlap-add synthesis output (2 channels)
    this.ringSize = this.windowSize * 4;
    this.ringL = new Float32Array(this.ringSize);
    this.ringR = new Float32Array(this.ringSize);
    this.ringRead = 0;
    this.ringWrite = 0;
    this.bufferedSamples = 0;

    this.analysisPos = 0;
    this.lastGrainEndSample = 0;
    this.prevTailL = new Float32Array(this.synHop);

    this.port.onmessage = (event) => {
      const msg = event.data;
      if (!msg || typeof msg !== 'object') return;
      switch (msg.type) {
        case 'load': {
          this.channels = msg.channels || [];
          this.totalSamples = this.channels[0] ? this.channels[0].length : 0;
          this.resetBuffers(0);
          break;
        }
        case 'rate': {
          this.playbackRate = Math.max(${MIN_PLAYBACK_RATE}, Math.min(${MAX_PLAYBACK_RATE}, msg.rate));
          break;
        }
        case 'loop': {
          this.loopEnabled = Boolean(msg.enabled);
          this.loopStartSample = Math.max(0, Math.floor(msg.startSample || 0));
          this.loopEndSample = Math.max(this.loopStartSample, Math.floor(msg.endSample || 0));
          break;
        }
        case 'start': {
          const sample = Math.max(0, Math.floor(msg.sample || 0));
          this.resetBuffers(sample);
          this.playing = true;
          break;
        }
        case 'seek': {
          const sample = Math.max(0, Math.floor(msg.sample || 0));
          this.resetBuffers(sample);
          break;
        }
        case 'stop': {
          this.playing = false;
          this.clearRing();
          break;
        }
      }
    };
  }

  clearRing() {
    this.ringL.fill(0);
    this.ringR.fill(0);
    this.ringRead = 0;
    this.ringWrite = 0;
    this.bufferedSamples = 0;
    this.prevTailL.fill(0);
  }

  resetBuffers(startSample) {
    this.clearRing();
    this.analysisPos = Math.max(0, Math.min(this.totalSamples, startSample));
    this.lastGrainEndSample = this.analysisPos;
  }

  findBestOffset(ch0, nominalStart) {
    // At unity speed, zero-drift exact sample cadence needs no search
    if (Math.abs(this.playbackRate - 1.0) < 0.0005) {
      return Math.round(nominalStart);
    }
    const maxStart = this.totalSamples - this.windowSize;
    if (maxStart <= 0) return 0;

    const center = Math.max(0, Math.min(maxStart, Math.round(nominalStart)));
    const minSearch = Math.max(0, center - this.searchRadius);
    const maxSearch = Math.min(maxStart, center + this.searchRadius);

    // Subsampled normalized cross-correlation against previous grain's natural continuation
    let bestPos = center;
    let bestScore = -1e30;
    const compareLen = 192;
    const stride = 4;

    for (let cand = minSearch; cand <= maxSearch; cand += 2) {
      let corr = 0;
      let energy = 1e-6;
      for (let i = 0; i < compareLen; i += stride) {
        const s = ch0[cand + i];
        const ref = this.prevTailL[i];
        corr += s * ref;
        energy += s * s;
      }
      const score = corr / Math.sqrt(energy);
      if (score > bestScore) {
        bestScore = score;
        bestPos = cand;
      }
    }
    return bestPos;
  }

  synthesizeGrain() {
    if (this.totalSamples === 0) return false;
    const ch0 = this.channels[0];
    const ch1 = this.channels.length > 1 ? this.channels[1] : ch0;

    if (
      this.loopEnabled &&
      this.loopEndSample > this.loopStartSample + this.windowSize &&
      this.analysisPos >= this.loopEndSample
    ) {
      this.analysisPos = this.loopStartSample + (this.analysisPos - this.loopEndSample);
    }

    if (this.analysisPos >= this.totalSamples) {
      this.playing = false;
      return false;
    }

    const grainStart = this.findBestOffset(ch0, this.analysisPos);
    const w = this.windowSize;
    const rSize = this.ringSize;

    for (let i = 0; i < w; i++) {
      const srcIdx = grainStart + i;
      const win = this.hann[i];
      const sL = srcIdx < this.totalSamples ? ch0[srcIdx] * win : 0;
      const sR = srcIdx < this.totalSamples ? ch1[srcIdx] * win : 0;
      const dst = (this.ringWrite + i) % rSize;
      this.ringL[dst] += sL;
      this.ringR[dst] += sR;
    }

    // Store natural continuation template for next WSOLA similarity search
    const tailStart = grainStart + this.synHop;
    for (let i = 0; i < this.synHop; i++) {
      const idx = tailStart + i;
      this.prevTailL[i] = idx < this.totalSamples ? ch0[idx] : 0;
    }

    this.ringWrite = (this.ringWrite + this.synHop) % rSize;
    this.bufferedSamples += this.synHop;
    this.analysisPos += this.synHop * this.playbackRate;
    return true;
  }

  process(_inputs, outputs) {
    const output = outputs[0];
    if (!output || output.length === 0) return true;
    const outL = output[0];
    const outR = output.length > 1 ? output[1] : null;
    const blockLen = outL.length;

    if (!this.playing || this.totalSamples === 0) {
      outL.fill(0);
      if (outR) outR.fill(0);
      return true;
    }

    while (this.bufferedSamples < blockLen + this.windowSize) {
      if (!this.synthesizeGrain()) {
        break;
      }
    }

    const rSize = this.ringSize;
    for (let i = 0; i < blockLen; i++) {
      if (this.bufferedSamples > 0) {
        const idx = this.ringRead;
        outL[i] = this.ringL[idx];
        if (outR) outR[i] = this.ringR[idx];
        this.ringL[idx] = 0;
        this.ringR[idx] = 0;
        this.ringRead = (idx + 1) % rSize;
        this.bufferedSamples--;
      } else {
        outL[i] = 0;
        if (outR) outR[i] = 0;
      }
    }

    return true;
  }
}

registerProcessor('rubato-wsola-processor', RubatoWsolaProcessor);
`;

const registeredContexts = new WeakSet<AudioContext>();

/**
 * Pitch-preserving Web Audio time-stretcher (0.25x-2.0x) using an inline WSOLA AudioWorklet
 * with explicit algorithmic latency reporting and clean fallback for non-Worklet / Node environments.
 */
export class TimeStretchPlayer {
  private ctx: AudioContext | null;
  private outputNode: GainNode | null = null;
  private workletNode: AudioWorkletNode | null = null;
  private fallbackSource: AudioBufferSourceNode | null = null;
  private workletReady = false;
  private workletInitPromise: Promise<boolean> | null = null;

  private audioBuffer: AudioBuffer | null = null;
  private sampleRateHz = 48000;
  private durationMs = 0;
  private latencyMs = 0;
  private playbackRate = 1.0;

  private isPlaying = false;
  private loopEnabled = false;
  private loopStartMs = 0;
  private loopEndMs = 0;
  private anchorTimeSec = 0;
  private anchorPosMs = 0;
  private disposed = false;

  constructor(audioContext?: AudioContext | null) {
    this.ctx = audioContext ?? null;
    if (this.ctx) {
      this.sampleRateHz = this.ctx.sampleRate;
      this.outputNode = this.ctx.createGain();
      this.outputNode.gain.value = 1.0;
    }
  }

  public getOutputNode(): GainNode | null {
    return this.outputNode;
  }

  public hasAudio(): boolean {
    return this.audioBuffer !== null && this.durationMs > 0;
  }

  public getDurationMs(): number {
    return this.durationMs;
  }

  /**
   * Explicit algorithmic latency in milliseconds (e.g., ~21.33 ms for 2048-sample WSOLA @ 48 kHz;
   * 0 ms in direct fallback or when no audio buffer is loaded).
   */
  public getLatencyMs(): number {
    if (!this.hasAudio() || !this.shouldUseWorklet()) return 0;
    return this.latencyMs;
  }

  public getPlaybackRate(): number {
    return this.playbackRate;
  }

  public isUsingWorklet(): boolean {
    return this.shouldUseWorklet();
  }

  private shouldUseWorklet(): boolean {
    // At unity playback rate (1.0x), direct AudioBufferSourceNode provides bit-exact,
    // zero-latency playback without WSOLA overlap-add overhead or Blob worklet latency.
    return (
      Math.abs(this.playbackRate - 1.0) >= 1e-4 &&
      this.workletReady &&
      this.workletNode !== null
    );
  }

  /**
   * Clear the currently loaded Layer 0 audio buffer (e.g., when switching projects or takes).
   */
  public clearAudio(): void {
    this.stop();
    this.audioBuffer = null;
    this.durationMs = 0;
    this.latencyMs = 0;
    this.anchorPosMs = 0;
    if (this.workletNode) {
      try {
        this.workletNode.port.postMessage({ type: 'load', channels: [] });
      } catch {
        // Ignore worklet port error during teardown
      }
    }
  }

  /**
   * Initialize the inline WSOLA AudioWorklet module if supported by the current AudioContext.
   */
  public async ensureWorkletReady(): Promise<boolean> {
    if (this.disposed || !this.ctx || !this.outputNode) return false;
    if (this.workletReady && this.workletNode) return true;
    if (this.workletInitPromise) return this.workletInitPromise;

    const ctx = this.ctx;
    if (
      typeof AudioWorkletNode === 'undefined' ||
      !ctx.audioWorklet ||
      typeof Blob === 'undefined' ||
      typeof URL === 'undefined' ||
      typeof URL.createObjectURL !== 'function'
    ) {
      return false;
    }

    this.workletInitPromise = (async () => {
      try {
        if (!registeredContexts.has(ctx)) {
          const blob = new Blob([WSOLA_WORKLET_SOURCE], {
            type: 'application/javascript',
          });
          const url = URL.createObjectURL(blob);
          try {
            await ctx.audioWorklet.addModule(url);
            registeredContexts.add(ctx);
          } finally {
            URL.revokeObjectURL(url);
          }
        }
        if (this.disposed || !this.outputNode) return false;
        const node = new AudioWorkletNode(ctx, 'rubato-wsola-processor', {
          numberOfInputs: 0,
          numberOfOutputs: 1,
          outputChannelCount: [2],
        });
        node.connect(this.outputNode);
        this.workletNode = node;
        this.workletReady = true;
        this.latencyMs = computeWsolaLatencyMs(ctx.sampleRate, WSOLA_WINDOW_SIZE);
        if (this.audioBuffer) {
          this.pushBufferToWorklet(this.audioBuffer);
        }
        return true;
      } catch {
        this.workletReady = false;
        this.workletNode = null;
        this.latencyMs = 0;
        return false;
      }
    })();

    return this.workletInitPromise;
  }

  /**
   * Load a decoded AudioBuffer for Layer 0 playback.
   */
  public async loadAudioBuffer(buffer: AudioBuffer): Promise<void> {
    if (this.disposed) return;
    this.stop();
    this.audioBuffer = buffer;
    this.sampleRateHz = buffer.sampleRate;
    this.durationMs = (buffer.length / buffer.sampleRate) * 1000;
    this.latencyMs = 0;

    const ready = await this.ensureWorkletReady();
    if (this.disposed || this.audioBuffer !== buffer) return;

    if (ready && this.workletNode) {
      this.latencyMs = computeWsolaLatencyMs(buffer.sampleRate, WSOLA_WINDOW_SIZE);
      this.pushBufferToWorklet(buffer);
    } else {
      // Fallback node has zero lookahead window latency
      this.latencyMs = 0;
    }
  }

  /**
   * Decode an ArrayBuffer (WAV/FLAC/MP3/OGG) using the shared AudioContext.
   */
  public async loadFromArrayBuffer(data: ArrayBuffer): Promise<void> {
    if (this.disposed || !this.ctx || this.ctx.state === 'closed') {
      throw new Error('Cannot decode ArrayBuffer without an active AudioContext');
    }
    const decoded = await this.ctx.decodeAudioData(data.slice(0));
    if (this.disposed) return;
    await this.loadAudioBuffer(decoded);
  }

  /**
   * Fetch and decode an audio file URL (e.g., `/api/projects/{id}/audio/{takeId}`).
   */
  public async loadFromUrl(url: string, headers?: Record<string, string>): Promise<void> {
    const res = await fetch(url, headers ? { headers } : undefined);
    if (!res.ok) {
      throw new Error(`Failed to fetch audio (${res.status}): ${url}`);
    }
    const arrayBuffer = await res.arrayBuffer();
    await this.loadFromArrayBuffer(arrayBuffer);
  }

  private pushBufferToWorklet(buffer: AudioBuffer): void {
    if (!this.workletNode) return;
    const ch0 = new Float32Array(buffer.getChannelData(0));
    const ch1 =
      buffer.numberOfChannels > 1
        ? new Float32Array(buffer.getChannelData(1))
        : new Float32Array(ch0);
    this.workletNode.port.postMessage(
      {
        type: 'load',
        channels: [ch0, ch1],
      },
      [ch0.buffer, ch1.buffer],
    );
    this.workletNode.port.postMessage({ type: 'rate', rate: this.playbackRate });
    this.postLoopToWorklet();
  }

  private postLoopToWorklet(): void {
    if (!this.workletNode) return;
    this.workletNode.port.postMessage({
      type: 'loop',
      enabled: this.loopEnabled,
      startSample: Math.floor((this.loopStartMs / 1000) * this.sampleRateHz),
      endSample: Math.floor((this.loopEndMs / 1000) * this.sampleRateHz),
    });
  }

  public setPlaybackRate(rate: number): void {
    const clamped = Math.max(MIN_PLAYBACK_RATE, Math.min(MAX_PLAYBACK_RATE, rate));
    if (Math.abs(clamped - this.playbackRate) < 1e-6) return;

    const currentPosMs = this.getCurrentPositionMs();
    const wasUsingWorklet = this.shouldUseWorklet();
    this.playbackRate = clamped;
    this.anchorPosMs = currentPosMs;
    this.anchorTimeSec = this.nowSec();
    const nowUsingWorklet = this.shouldUseWorklet();

    if (this.audioBuffer && this.workletReady && this.workletNode) {
      this.latencyMs = computeWsolaLatencyMs(this.audioBuffer.sampleRate, WSOLA_WINDOW_SIZE);
    } else {
      this.latencyMs = 0;
    }

    if (this.isPlaying && wasUsingWorklet !== nowUsingWorklet) {
      // Seamlessly hand off between direct 1.0x AudioBufferSourceNode and WSOLA AudioWorklet
      this.start(currentPosMs);
      return;
    }

    if (nowUsingWorklet && this.workletNode) {
      this.workletNode.port.postMessage({ type: 'rate', rate: clamped });
    } else if (this.fallbackSource && this.ctx) {
      this.fallbackSource.playbackRate.setValueAtTime(clamped, this.ctx.currentTime);
    }
  }

  public setLoop(enabled: boolean, startMs: number, endMs: number): void {
    this.loopEnabled = enabled;
    this.loopStartMs = Math.max(0, startMs);
    this.loopEndMs = Math.max(this.loopStartMs, endMs);

    if (this.workletNode) {
      this.postLoopToWorklet();
    }
    if (this.fallbackSource) {
      this.fallbackSource.loop = enabled && this.loopEndMs > this.loopStartMs + 50;
      this.fallbackSource.loopStart = this.loopStartMs / 1000;
      this.fallbackSource.loopEnd = Math.min(this.durationMs, this.loopEndMs) / 1000;
    }
  }

  public start(positionMs: number, atAudioTimeSec?: number): void {
    if (this.disposed) return;
    const safePosMs = Math.max(0, Math.min(this.durationMs || Number.MAX_SAFE_INTEGER, positionMs));
    this.anchorPosMs = safePosMs;
    this.anchorTimeSec = atAudioTimeSec ?? this.nowSec();
    this.isPlaying = true;

    // Ensure the inactive playback path is silenced before starting the chosen path
    this.stopFallbackSource();
    if (this.workletNode) {
      this.workletNode.port.postMessage({ type: 'stop' });
    }

    if (!this.audioBuffer || !this.ctx || !this.outputNode) {
      return;
    }

    if (this.shouldUseWorklet() && this.workletNode) {
      const startSample = Math.floor((safePosMs / 1000) * this.audioBuffer.sampleRate);
      this.workletNode.port.postMessage({ type: 'rate', rate: this.playbackRate });
      this.postLoopToWorklet();
      this.workletNode.port.postMessage({ type: 'start', sample: startSample });
      return;
    }

    // Direct AudioBufferSourceNode for unity speed (1.0x) or when AudioWorklet isn't ready/available
    const src = this.ctx.createBufferSource();
    src.buffer = this.audioBuffer;
    src.playbackRate.value = this.playbackRate;
    if (this.loopEnabled && this.loopEndMs > this.loopStartMs + 50) {
      src.loop = true;
      src.loopStart = this.loopStartMs / 1000;
      src.loopEnd = Math.min(this.durationMs, this.loopEndMs) / 1000;
    }
    src.connect(this.outputNode);
    const when = Math.max(this.ctx.currentTime, atAudioTimeSec ?? this.ctx.currentTime);
    const offsetSec = Math.max(0, Math.min(this.audioBuffer.duration, safePosMs / 1000));
    src.start(when, offsetSec);
    this.fallbackSource = src;
  }

  public seek(positionMs: number): void {
    const safePosMs = Math.max(0, Math.min(this.durationMs || Number.MAX_SAFE_INTEGER, positionMs));
    this.anchorPosMs = safePosMs;
    this.anchorTimeSec = this.nowSec();

    if (this.shouldUseWorklet() && this.workletNode && this.audioBuffer) {
      const sample = Math.floor((safePosMs / 1000) * this.audioBuffer.sampleRate);
      this.workletNode.port.postMessage({ type: 'seek', sample });
      return;
    }

    if (this.isPlaying) {
      this.start(safePosMs);
    }
  }

  public stop(): void {
    this.anchorPosMs = this.getCurrentPositionMs();
    this.anchorTimeSec = this.nowSec();
    this.isPlaying = false;

    if (this.workletNode) {
      this.workletNode.port.postMessage({ type: 'stop' });
    }
    this.stopFallbackSource();
  }

  public getCurrentPositionMs(): number {
    if (!this.isPlaying) {
      return this.anchorPosMs;
    }
    const elapsedSec = Math.max(0, this.nowSec() - this.anchorTimeSec);
    let pos = this.anchorPosMs + elapsedSec * 1000 * this.playbackRate;
    if (this.loopEnabled && this.loopEndMs > this.loopStartMs + 50 && pos >= this.loopEndMs) {
      const span = this.loopEndMs - this.loopStartMs;
      pos = this.loopStartMs + ((pos - this.loopStartMs) % span);
    }
    return this.durationMs > 0 ? Math.min(this.durationMs, pos) : pos;
  }

  private stopFallbackSource(): void {
    if (this.fallbackSource) {
      try {
        this.fallbackSource.stop();
        this.fallbackSource.disconnect();
      } catch {
        // Ignore already-stopped source
      }
      this.fallbackSource = null;
    }
  }

  private nowSec(): number {
    if (this.ctx) {
      return this.ctx.currentTime;
    }
    return typeof performance !== 'undefined' ? performance.now() / 1000 : Date.now() / 1000;
  }

  public dispose(): void {
    this.disposed = true;
    this.stop();
    try {
      this.workletNode?.disconnect();
      this.outputNode?.disconnect();
    } catch {
      // Safe cleanup
    }
    this.workletNode = null;
    this.outputNode = null;
    this.audioBuffer = null;
  }
}
