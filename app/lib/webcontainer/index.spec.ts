import { expect, it, vi } from 'vitest';

const boot = vi.hoisted(() => vi.fn(() => new Promise(() => undefined)));
vi.mock('@webcontainer/api', () => ({ WebContainer: { boot } }));

it('boots WebContainer only when asked, and only once', async () => {
  vi.stubEnv('SSR', false);

  const { bootWebContainer } = await import('./index');
  expect(boot).not.toHaveBeenCalled();

  void bootWebContainer();
  void bootWebContainer();
  await vi.waitFor(() => expect(boot).toHaveBeenCalledTimes(1));
});
