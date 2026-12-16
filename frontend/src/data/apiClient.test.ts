import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildApiUrl,
  buildAuthHeaders,
  buildWebSocketUrl,
  formatApiErrorDetail,
  getAuthToken,
  transcribeAndEngraveProjectApi,
} from './apiClient';

describe('apiClient PlatformBridge, Bearer Auth & FastAPI Error Formatting', () => {
  afterEach(() => {
    if (typeof globalThis.window !== 'undefined') {
      delete (globalThis.window as unknown as { __RUBATO_BRIDGE__?: unknown }).__RUBATO_BRIDGE__;
    }
  });

  it('resolves auth token and base URL from Electron PlatformBridge when present', () => {
    const fakeWindow = {
      location: { protocol: 'http:', host: '127.0.0.1:5173' },
      __RUBATO_BRIDGE__: {
        isDesktop: true,
        getApiBaseUrl: () => 'http://127.0.0.1:9123/',
        getAuthToken: () => 'bridge_secret_token',
      },
    };
    (globalThis as unknown as { window: unknown }).window = fakeWindow;

    expect(getAuthToken()).toBe('bridge_secret_token');
    expect(buildApiUrl('/api/projects')).toBe('http://127.0.0.1:9123/api/projects');

    const headers = buildAuthHeaders();
    expect(headers.get('Authorization')).toBe('Bearer bridge_secret_token');

    expect(buildWebSocketUrl('/ws/proj_1')).toBe(
      'ws://127.0.0.1:9123/ws/proj_1?token=bridge_secret_token',
    );

    delete (globalThis as unknown as { window?: unknown }).window;
  });

  it('formats FastAPI 422 validation arrays cleanly instead of "[object Object]"', () => {
    const detail = [
      { type: 'missing', loc: ['body', 'prompt'], msg: 'Field required' },
      {
        type: 'greater_than_equal',
        loc: ['body', 'startMeasure'],
        msg: 'Input should be greater than or equal to 1',
      },
    ];
    const formatted = formatApiErrorDetail(detail);
    expect(formatted).toBe(
      'prompt: Field required; startMeasure: Input should be greater than or equal to 1',
    );
    expect(formatted).not.toContain('[object Object]');
    expect(formatApiErrorDetail('Simple error string')).toBe('Simple error string');
    expect(formatApiErrorDetail({ message: 'Structured object error' })).toBe(
      'Structured object error',
    );
  });

  it('sends arrangement_mode in FormData uploads and arrangementMode in JSON take transcription calls', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), init });
      return new Response(JSON.stringify({ project: {}, metrics: {} }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;

    try {
      // 1. Multipart FormData file upload path
      const fakeFile = new File([new Uint8Array([1, 2, 3])], 'ost.wav', { type: 'audio/wav' });
      await transcribeAndEngraveProjectApi('proj_ost', {
        file: fakeFile,
        arrangementMode: 'band_piano_reduction',
      });
      expect(calls).toHaveLength(1);
      expect(calls[0].init?.body).toBeInstanceOf(FormData);
      const fd = calls[0].init?.body as FormData;
      expect(fd.get('arrangement_mode')).toBe('band_piano_reduction');

      // 2. JSON takeId transcription path
      await transcribeAndEngraveProjectApi('proj_ost', {
        takeId: 'take_01',
        arrangementMode: 'band_piano_reduction',
      });
      expect(calls).toHaveLength(2);
      const parsedBody = JSON.parse(String(calls[1].init?.body)) as Record<string, unknown>;
      expect(parsedBody.takeId).toBe('take_01');
      expect(parsedBody.arrangementMode).toBe('band_piano_reduction');
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
