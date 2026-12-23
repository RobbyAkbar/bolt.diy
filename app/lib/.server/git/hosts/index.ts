import { gitlabClient } from './gitlab';
import { GitHostError, type GitHostClient } from './types';

export const REPO_PATH = /^[A-Za-z0-9_][A-Za-z0-9_.-]*(\/[A-Za-z0-9_][A-Za-z0-9_.-]*){1,7}$/;

export function hostClient(
  host: { kind: string; baseUrl: string },
  token: string,
  doFetch: typeof fetch = fetch,
): GitHostClient {
  if (host.kind !== 'gitlab') {
    throw new GitHostError('Host kind is not supported yet', 'failed');
  }

  return gitlabClient(host.baseUrl, token, doFetch);
}
