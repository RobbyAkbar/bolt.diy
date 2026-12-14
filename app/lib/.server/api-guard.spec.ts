import { afterEach, describe, expect, it, vi } from 'vitest';
import { guardApiRequest, normalizeApiPath } from './api-guard';

const ON = { AUTH_USER_HEADER: 'X-Auth-User', ADMIN_USERS: 'robby' };

const req = (path: string, init: RequestInit & { user?: string; origin?: string } = {}) => {
  const headers = new Headers(init.headers);

  if (init.user !== undefined) {
    headers.set('X-Auth-User', init.user);
  }

  if (init.origin) {
    headers.set('Origin', init.origin);
  }

  return new Request(`http://app-prod:5173${path}`, { ...init, headers });
};

const status = (r: Response | null) => r?.status ?? null;

afterEach(() => vi.unstubAllEnvs());

describe('guardApiRequest', () => {
  it('feature off → always null', () => {
    expect(guardApiRequest(req('/api/mcp-update-config', { method: 'POST' }), {})).toBeNull();
  });
  it('not /api → null even without identity', () => {
    expect(guardApiRequest(req('/chat/1'), ON)).toBeNull();
    expect(guardApiRequest(req('/apix'), ON)).toBeNull();
  });
  it('/api/health → null without identity', () => {
    expect(guardApiRequest(req('/api/health'), ON)).toBeNull();
  });
  it.each([undefined, '', '   '])('without identity (%j) → 401', (user) => {
    expect(status(guardApiRequest(req('/api/models', { user }), ON))).toBe(401);
  });
  it('with identity → null', () => {
    expect(guardApiRequest(req('/api/models', { user: 'erik' }), ON)).toBeNull();
  });
  it('OPTIONS is subject to the identity and admin rules, exempt only from the Origin rule', () => {
    expect(status(guardApiRequest(req('/api/models', { method: 'OPTIONS' }), ON))).toBe(401);
    expect(status(guardApiRequest(req('/api/system/diagnostics', { method: 'OPTIONS', user: 'erik' }), ON))).toBe(403);
    expect(guardApiRequest(req('/api/system/diagnostics', { method: 'OPTIONS', user: 'robby' }), ON)).toBeNull();
    expect(
      guardApiRequest(req('/api/chat', { method: 'OPTIONS', user: 'erik', origin: 'https://evil.example' }), ON),
    ).toBeNull();
    expect(guardApiRequest(req('/api/health', { method: 'OPTIONS' }), ON)).toBeNull();
  });
  it('POST with Origin "null" → 403', () => {
    expect(status(guardApiRequest(req('/api/enhancer', { method: 'POST', user: 'erik', origin: 'null' }), ON))).toBe(
      403,
    );
  });
  it('POST with foreign Origin → 403; without Origin → null; GET with foreign Origin → null', () => {
    expect(
      status(
        guardApiRequest(req('/api/enhancer', { method: 'POST', user: 'erik', origin: 'https://evil.example' }), ON),
      ),
    ).toBe(403);
    expect(guardApiRequest(req('/api/enhancer', { method: 'POST', user: 'erik' }), ON)).toBeNull();
    expect(guardApiRequest(req('/api/models', { user: 'erik', origin: 'https://evil.example' }), ON)).toBeNull();
  });
  it('POST from the public origin (VITE_PUBLIC_APP_URL) behind the proxy → null', () => {
    vi.stubEnv('VITE_PUBLIC_APP_URL', 'https://rakit.example');
    expect(
      guardApiRequest(req('/api/enhancer', { method: 'POST', user: 'erik', origin: 'https://rakit.example' }), ON),
    ).toBeNull();
  });
  it.each([
    '/api/mcp-update-config',
    '/api/system/diagnostics',
    '/api/git-info',
    '/api/update',
    '/API/System/diagnostics',
    '/api/update/',
    '/api/%75pdate',
  ])('admin path %s: non-admin → 403, admin → null', (path) => {
    expect(status(guardApiRequest(req(path, { user: 'erik' }), ON))).toBe(403);
    expect(guardApiRequest(req(path, { user: 'robby' }), ON)).toBeNull();
  });
  it('/api/updates (not a prefix of an admin path) → null for non-admin', () => {
    expect(guardApiRequest(req('/api/updates', { user: 'erik' }), ON)).toBeNull();
  });
  it('malformed percent-encoding in path → 400', () => {
    expect(status(guardApiRequest(req('/api/%E0%A4%A', { user: 'erik' }), ON))).toBe(400);
  });

  it.each(['/api/update.data', '/api/mcp-update-config.data', '/api/system/_.data', '/api/system/diagnostics.data'])(
    'single-fetch admin path %s: non-admin → 403, admin → null',
    (path) => {
      expect(status(guardApiRequest(req(path, { method: 'POST', user: 'erik' }), ON))).toBe(403);
      expect(guardApiRequest(req(path, { method: 'POST', user: 'robby' }), ON)).toBeNull();
    },
  );
  it('/api/models.data without identity → 401; /api/health.data → null', () => {
    expect(status(guardApiRequest(req('/api/models.data'), ON))).toBe(401);
    expect(guardApiRequest(req('/api/health.data'), ON)).toBeNull();
  });
  it('/API/Update.DATA: the router only strips a lowercase .data, so it is not a single-fetch URL → null', () => {
    expect(guardApiRequest(req('/API/Update.DATA', { user: 'erik' }), ON)).toBeNull();
  });
});

describe('normalizeApiPath', () => {
  it.each([
    ['/api/models', '/api/models'],
    ['/api/update.data', '/api/update'],
    ['/api/system/_.data', '/api/system'],
    ['/api/update/', '/api/update'],
    ['/API/%75pdate', '/api/update'],
  ])('%s → %s', (input, expected) => {
    expect(normalizeApiPath(input)).toBe(expected);
  });
  it('malformed percent-encoding → null', () => {
    expect(normalizeApiPath('/api/%E0%A4%A')).toBeNull();
  });
});
