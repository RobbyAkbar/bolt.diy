import JSZip from 'jszip';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loader } from './api.github-template';
import { STARTER_TEMPLATES } from '~/utils/constants';

describe('GitHub template loader', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('uses the default branch archive when GitHub has no available release', async () => {
    const zip = new JSZip();
    zip.file('bolt-astro-basic-template-main/package.json', '{"scripts":{"dev":"astro dev"}}');

    const archive = await zip.generateAsync({ type: 'arraybuffer' });

    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 403 }))
      .mockResolvedValueOnce(new Response(archive));
    vi.stubGlobal('fetch', fetchMock);

    const response = await loader({
      request: new Request('http://localhost/api/github-template?repo=blueberry-llm/bolt-astro-basic-template'),
      context: { cloudflare: { ctx: { waitUntil: () => undefined } } },
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual([
      {
        name: 'package.json',
        path: 'package.json',
        content: '{"scripts":{"dev":"astro dev"}}',
      },
    ]);
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      'https://codeload.github.com/blueberry-llm/bolt-astro-basic-template/zip/refs/heads/main',
    );
  });

  it('rejects repos outside STARTER_TEMPLATES with 403 and makes no outbound fetch', async () => {
    const fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal('fetch', fetchMock);

    const res = await loader({
      request: new Request('http://localhost/api/github-template?repo=acme/private-repo'),
      context: {},
    });

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Unknown template repository' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('still processes repos from STARTER_TEMPLATES', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 404 }));
    vi.stubGlobal('fetch', fetchMock);

    const repo = STARTER_TEMPLATES[0].githubRepo;

    const res = await loader({
      request: new Request(`http://localhost/api/github-template?repo=${encodeURIComponent(repo)}`),
      context: {},
    });

    expect(res.status).not.toBe(403);
    expect(fetchMock).toHaveBeenCalled();
  });
});
