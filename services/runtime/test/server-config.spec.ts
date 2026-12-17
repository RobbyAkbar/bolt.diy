import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { serverConfig } from '../src/server.js';

describe('serverConfig', () => {
  it('requires the preview domain', () => {
    expect(() => serverConfig({})).toThrow(new Error('RUNTIME_PREVIEW_DOMAIN is required'));
    expect(() => serverConfig({ RUNTIME_PREVIEW_DOMAIN: '  ' })).toThrow(
      new Error('RUNTIME_PREVIEW_DOMAIN is required'),
    );
  });

  it('requires the apps domain only when a deploy daemon is configured', () => {
    expect(serverConfig({ RUNTIME_PREVIEW_DOMAIN: 'rakit.example.com' })).toEqual({
      previewDomain: 'rakit.example.com',
    });
    expect(() =>
      serverConfig({
        RUNTIME_PREVIEW_DOMAIN: 'rakit.example.com',
        RUNTIME_DEPLOY_DOCKER_SOCKET: '/deploy/docker.sock',
      }),
    ).toThrow(new Error('RUNTIME_APPS_DOMAIN is required'));
    expect(
      serverConfig({
        RUNTIME_PREVIEW_DOMAIN: ' rakit.example.com ',
        RUNTIME_DEPLOY_DOCKER_SOCKET: '/deploy/docker.sock',
        RUNTIME_APPS_DOMAIN: 'apps.rakit.example.com',
      }),
    ).toEqual({ previewDomain: 'rakit.example.com', appsDomain: 'apps.rakit.example.com' });
  });

  it('never falls back to a built-in domain', () => {
    expect(readFileSync(new URL('../src/server.ts', import.meta.url), 'utf8')).not.toMatch(/microo/);
  });
});
