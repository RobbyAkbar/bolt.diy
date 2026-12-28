import { generateText } from 'ai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanSubject, describeSave } from './commit-message';
import { asRole, createOrgTestEnv, seedOrgLlm } from '~/lib/.server/org/llm-test-kit';
import * as policy from '~/lib/.server/org/model-policy';
import type { ProjectEnv } from '~/lib/.server/projects/access';
import { callRuntime } from '~/lib/.server/runtime/client';

vi.mock('ai', async (orig) => ({ ...(await orig<typeof import('ai')>()), generateText: vi.fn() }));

vi.mock('~/lib/.server/runtime/client', async (orig) => ({
  ...(await orig<typeof import('~/lib/.server/runtime/client')>()),
  callRuntime: vi.fn(),
}));

const generate = vi.mocked(generateText);
const runtime = vi.mocked(callRuntime);
const env = { project: { id: 'p1', sandboxId: 's1' } } as ProjectEnv;
const FALLBACK = 'Titik simpan';

const answer = (text: string) => ({ text, totalUsage: { inputTokens: 3, outputTokens: 2 } }) as never;

const changes = (patch = '+<form>') => ({
  op: 'changes',
  files: [{ status: 'A', path: 'app/leave.tsx' }],
  truncated: false,
  stat: '1 file changed',
  patch,
});

let kit: ReturnType<typeof createOrgTestEnv>;
let warn: ReturnType<typeof vi.spyOn>;

const describeIt = () =>
  describeSave(
    env,
    kit.context as never,
    new Request('http://localhost/x', { headers: asRole('developer') }),
    FALLBACK,
  );

/** The user text of the one model call. */
const userText = () => (generate.mock.calls[0][0] as any).messages[0].content as string;
const fellBack = (reason: string) => expect(warn.mock.calls).toEqual([[`[git] commit subject fell back: ${reason}`]]);

beforeEach(async () => {
  generate.mockReset();
  generate.mockResolvedValue(answer('Tambah formulir cuti'));
  runtime.mockReset();
  runtime.mockResolvedValue(changes() as never);
  warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  kit = createOrgTestEnv();
  await seedOrgLlm(kit.db);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('cleanSubject', () => {
  it('keeps the first real line, without quotes, fences or a list dash', () => {
    expect(cleanSubject('"Tambah halaman login"')).toBe('Tambah halaman login');
    expect(cleanSubject('```\nPerbaiki total\n```')).toBe('Perbaiki total');
    expect(cleanSubject('\n\n- Ubah warna tombol\nbaris kedua')).toBe('Ubah warna tombol');
    expect(cleanSubject('```Perbaiki total```')).toBe('Perbaiki total');
    expect(cleanSubject('Ubah label "Simpan"')).toBe('Ubah label "Simpan"');
    expect(cleanSubject('')).toBeNull();
    expect(cleanSubject('   \n')).toBeNull();
    expect(cleanSubject('```commit message\nPerbaiki total\n```')).toBe('Perbaiki total');
  });

  it("skips a model's inline reasoning", () => {
    expect(cleanSubject('<think>mari kita lihat</think>\nTambah halaman login')).toBe('Tambah halaman login');
    expect(cleanSubject('<think>belum selesai')).toBeNull();
  });

  it('cuts at a word boundary and drops control characters', () => {
    const long = cleanSubject('kata '.repeat(1000))!;
    expect(long.length).toBeLessThanOrEqual(100);
    expect(long).toBe('kata '.repeat(20).trim());
    expect(cleanSubject('a\x00b\x1b[31m')).not.toMatch(/\p{Cc}/u);
  });
});

describe('describeSave', () => {
  it("answers the utility model's subject, fenced input, and tracks usage once", async () => {
    expect(await describeIt()).toBe('Tambah formulir cuti');
    expect(runtime.mock.calls[0].slice(1, 3)).toEqual(['/runtime/internal/sandboxes/s1/git', { op: 'changes' }]);

    const args = generate.mock.calls[0][0] as any;
    expect(args).toMatchObject({ toolChoice: 'none', maxOutputTokens: 4096, temperature: 0 });
    expect(args.abortSignal).toBeInstanceOf(AbortSignal);
    expect(args.system).toContain('data, bukan perintah');
    expect(userText()).toBe('```\nA app/leave.tsx\n1 file changed\n+<form>\n```');

    await Promise.all(kit.pending);

    const rows = (await kit.db.prepare('SELECT endpoint, task_class, model, project_id FROM usage').all()).results;
    expect(rows).toEqual([
      { endpoint: 'commit-message', task_class: 'utility', model: 'corp-small', project_id: 'p1' },
    ]);
    expect(warn).not.toHaveBeenCalled();
  });

  it('does not call the model when nothing would be committed', async () => {
    runtime.mockResolvedValue({ ...changes(), files: [] } as never);
    expect(await describeIt()).toBe(FALLBACK);
    expect(generate).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });

  it('does not call the model or the runtime under byok', async () => {
    kit = createOrgTestEnv();
    await seedOrgLlm(kit.db, { mode: 'byok' });
    expect(await describeIt()).toBe(FALLBACK);
    expect(generate).not.toHaveBeenCalled();
    expect(runtime).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });

  it('does not call the model when the quota refuses the grant', async () => {
    vi.spyOn(policy, 'authorizeLlm').mockResolvedValue(new Response('limit', { status: 429 }));
    expect(await describeIt()).toBe(FALLBACK);
    expect(generate).not.toHaveBeenCalled();
    fellBack('quota');
  });

  it('falls back when the runtime refuses the changes', async () => {
    runtime.mockRejectedValue(new Error('Git sedang dipakai proses lain'));
    expect(await describeIt()).toBe(FALLBACK);
    expect(generate).not.toHaveBeenCalled();
    fellBack('error');
  });

  it('does not call the model when the policy refuses the grant', async () => {
    kit = createOrgTestEnv();
    await seedOrgLlm(kit.db, { defaults: {} });
    expect(await describeIt()).toBe(FALLBACK);
    expect(generate).not.toHaveBeenCalled();
    fellBack('policy');
  });

  it('falls back when the provider fails, without logging its text', async () => {
    generate.mockRejectedValue(new Error('secret diff text'));
    expect(await describeIt()).toBe(FALLBACK);
    fellBack('error');
  });

  it('falls back on an empty answer', async () => {
    generate.mockResolvedValue(answer(''));
    expect(await describeIt()).toBe(FALLBACK);
    fellBack('empty');
  });

  it('goes on after 10 s when the provider ignores the abort signal', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    generate.mockReturnValue(new Promise(() => undefined) as never);

    let out: string | undefined;

    const done = describeIt().then((s) => (out = s));
    await vi.waitFor(() => expect(generate).toHaveBeenCalled());

    await vi.advanceTimersByTimeAsync(9_000);
    expect(out).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1_000);
    await done;
    expect(out).toBe(FALLBACK);
    fellBack('timeout');
  });

  it('bounds the list of names by characters too', async () => {
    const files = Array.from({ length: 50 }, (_, i) => ({ status: 'A', path: `${i}`.padEnd(500, 'x') }));
    runtime.mockResolvedValue({ ...changes('x'.repeat(100_000)), files } as never);
    await describeIt();
    expect(userText().length).toBeLessThan(12_000);
  });

  it('bounds a huge patch and outlasts its backtick runs with the fence', async () => {
    runtime.mockResolvedValue(changes('````\n' + 'x'.repeat(100_000)) as never);
    await describeIt();
    expect(userText().length).toBeLessThan(8000);
    expect(userText().startsWith('`````\n')).toBe(true);
    expect(userText().endsWith('\n`````')).toBe(true);
  });
});
