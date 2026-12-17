import JSZip from 'jszip';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loader } from './api.github-template';
import { asRole, createOrgTestEnv, seedOrgLlm } from '~/lib/.server/org/llm-test-kit';
import { POLICY_MESSAGES } from '~/lib/.server/org/model-policy';
import { setOrgSetting } from '~/lib/.server/org/settings';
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

  describe('org mode public starters switch', () => {
    const repo = STARTER_TEMPLATES[0].githubRepo;

    const req = () =>
      new Request(`http://localhost/api/github-template?repo=${encodeURIComponent(repo)}`, {
        headers: asRole('developer'),
      });

    it('org mode without the switch: a catalog starter is refused with 403 and no outbound fetch', async () => {
      const fetchMock = vi.fn<typeof fetch>();
      vi.stubGlobal('fetch', fetchMock);

      const kit = createOrgTestEnv();
      await seedOrgLlm(kit.db);

      const res = await loader({ request: req(), context: kit.context });

      expect(res.status).toBe(403);
      expect(((await res.json()) as any).error).toBe(POLICY_MESSAGES.startersHidden);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('org mode with the switch on: the starter is served', async () => {
      const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 404 }));
      vi.stubGlobal('fetch', fetchMock);

      const kit = createOrgTestEnv();
      await seedOrgLlm(kit.db);
      await setOrgSetting(kit.db, 'templates', { publicStarters: true }, 'root');

      const res = await loader({ request: req(), context: kit.context });

      expect(((await res.json()) as any).error).not.toBe(POLICY_MESSAGES.startersHidden);
      expect(fetchMock).toHaveBeenCalled();
    });

    it('without server mode the starter is still served', async () => {
      const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 404 }));
      vi.stubGlobal('fetch', fetchMock);

      const res = await loader({ request: req(), context: {} });

      expect(((await res.json()) as any).error).not.toBe(POLICY_MESSAGES.startersHidden);
      expect(fetchMock).toHaveBeenCalled();
    });
  });
});
