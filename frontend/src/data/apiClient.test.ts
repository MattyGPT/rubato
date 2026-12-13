import { afterEach, describe, expect, it } from 'vitest';
import { buildApiUrl, buildAuthHeaders, buildWebSocketUrl, getAuthToken } from './apiClient';

describe('apiClient PlatformBridge & Bearer Auth', () => {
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
});
