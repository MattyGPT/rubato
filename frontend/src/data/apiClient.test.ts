import { afterEach, describe, expect, it } from 'vitest';
import {
  buildApiUrl,
  buildAuthHeaders,
  buildWebSocketUrl,
  formatApiErrorDetail,
  getAuthToken,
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
});
