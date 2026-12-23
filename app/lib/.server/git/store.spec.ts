import { beforeEach, describe, expect, it } from 'vitest';
import { createGitHost, deleteGitHost, listGitHosts, readServiceToken, updateGitHost } from './store';
import { loadMasterKey } from '~/lib/.server/settings/crypto';
import { createTestD1 } from '~/lib/.server/usage/test-d1';

const key = (byte: number) =>
  loadMasterKey({ cloudflare: { env: { SECRETS_ENCRYPTION_KEY: Buffer.alloc(32, byte).toString('base64') } } });

const TOKEN = 'glpat-abcdefgh1234';

const input = {
  kind: 'gitlab' as const,
  name: 'GL',
  baseUrl: 'https://git.corp',
  allowUserTokens: true,
  defaultNamespace: null,
  token: TOKEN,
};

describe('git host store', () => {
  let db: D1Database;

  beforeEach(() => {
    db = createTestD1();
  });

  it('shows last4 without ciphertext and returns the token to the server', async () => {
    const mk = (await key(1))!;
    const host = await createGitHost(db, mk, input);
    const [listed] = await listGitHosts(db, mk);

    expect(listed.tokenLast4).toBe('1234');
    expect(listed.tokenUnreadable).toBe(false);
    expect(JSON.stringify(listed)).not.toMatch(/ciphertext|svc_|glpat/);
    expect(await readServiceToken(db, mk, host.id)).toBe(TOKEN);
  });

  it('another master key: unreadable and null', async () => {
    const host = await createGitHost(db, (await key(1))!, input);
    const other = (await key(2))!;

    expect((await listGitHosts(db, other))[0].tokenUnreadable).toBe(true);
    expect((await listGitHosts(db, null))[0].tokenUnreadable).toBe(true);
    expect(await readServiceToken(db, other, host.id)).toBeNull();
  });

  it('update without a token keeps the old one', async () => {
    const mk = (await key(1))!;
    const host = await createGitHost(db, mk, input);
    const updated = await updateGitHost(db, mk, host.id, { name: 'Renamed', defaultNamespace: 'grp' });

    expect(updated).toMatchObject({ name: 'Renamed', defaultNamespace: 'grp', tokenLast4: '1234' });
    expect(await readServiceToken(db, mk, host.id)).toBe(TOKEN);
    expect(await updateGitHost(db, mk, 'nope', { name: 'x' })).toBeNull();
  });

  it('delete: in-use with a registered repo, missing, deleted', async () => {
    const mk = (await key(1))!;
    const host = await createGitHost(db, mk, input);

    await db
      .prepare(
        "INSERT INTO registered_repos (id, git_host_id, repo_path, base_branch, audience, status) VALUES ('r1', ?, 'a/b', 'main', 'all', 'active')",
      )
      .bind(host.id)
      .run();
    expect(await deleteGitHost(db, host.id)).toBe('in-use');
    await db.prepare('DELETE FROM registered_repos').run();
    expect(await deleteGitHost(db, host.id)).toBe('deleted');
    expect(await deleteGitHost(db, host.id)).toBe('missing');
  });
});
