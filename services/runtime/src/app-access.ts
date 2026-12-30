import { createHash } from 'node:crypto';
import type http from 'node:http';
import { signToken, verifyToken } from './preview.js';

/**
 * `grant`: the one-minute link from RakIT to the app; `state` is the hash of the state it was asked with.
 * `session`: the cookie on the app host.
 */
export type AppClaims = { use: 'grant' | 'session'; app: string; subject: string; state?: string; exp: number };

export const signApp = (secret: string, claims: AppClaims) => signToken(secret, claims);

/** A token only counts with the right `use` and `app`. */
export function verifyApp(
  secret: string,
  token: string | undefined,
  use: AppClaims['use'],
  app: string,
  now: number,
): AppClaims | undefined {
  const claims = token ? verifyToken<AppClaims>(secret, token, now) : undefined;

  return claims?.use === use && claims.app === app && claims.subject ? claims : undefined;
}

export const hashState = (state: string) => createHash('sha256').update(state).digest('base64url');

// The RakIT route takes at most this much; a longer path starts at the front page instead of failing.
const MAX_RETURN = 4096;

export function encodeReturn(pathAndQuery: string): string {
  const encoded = Buffer.from(pathAndQuery).toString('base64url');

  return encoded.length > MAX_RETURN ? encodeReturn('/') : encoded;
}

/** Always a path on the same host: one leading slash, printable ASCII only. */
export function decodeReturn(value: string): string {
  const path = /^[\w-]+$/.test(value) ? Buffer.from(value, 'base64url').toString('utf8') : '';

  return /[^\x21-\x7e]/.test(path) ? '/' : `/${path.replace(/^[\\/]+/, '')}`;
}

export function isNavigation(req: http.IncomingMessage): boolean {
  const mode = req.headers['sec-fetch-mode'];

  return (
    req.method === 'GET' &&
    (mode === 'navigate' || (mode === undefined && Boolean(req.headers.accept?.includes('text/html'))))
  );
}

// Node writes header strings as latin1: one character per UTF-8 byte arrives as UTF-8.
const headerValue = (text: string) => Buffer.from(text.replace(/\p{Cc}/gu, ''), 'utf8').toString('latin1');

export function identityHeaders(
  subject: string,
  profile: { name: string; email: string | null },
  isOwner: boolean,
): Record<string, string> {
  const email = headerValue(profile.email ?? '');

  return {
    'x-auth-user': headerValue(subject),
    'x-auth-name': headerValue(profile.name),
    ...(email ? { 'x-auth-email': email } : {}),
    'x-auth-groups': isOwner ? 'admin' : 'user',
  };
}
