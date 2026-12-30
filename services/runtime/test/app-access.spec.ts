import type { IncomingMessage } from 'node:http';
import { describe, expect, it } from 'vitest';
import {
  decodeReturn,
  encodeReturn,
  identityHeaders,
  isNavigation,
  signApp,
  verifyApp,
  type AppClaims,
} from '../src/app-access.js';
import { signToken, verifyToken } from '../src/preview.js';

const SECRET = 'sec';
const session: AppClaims = { use: 'session', app: 'todo', subject: 'robby', exp: 2_000 };
const encode = (text: string) => Buffer.from(text).toString('base64url');

describe('app tokens', () => {
  it('round-trips a grant with its state', () => {
    const grant: AppClaims = { ...session, use: 'grant', state: 'a'.repeat(32) };

    expect(verifyApp(SECRET, signApp(SECRET, grant), 'grant', 'todo', 1_000)).toEqual(grant);
  });

  it('refuses another use, another app, an expired, foreign, broken or missing token', () => {
    const token = signApp(SECRET, session);

    expect(verifyApp(SECRET, token, 'session', 'todo', 1_999)).toEqual(session);
    expect(verifyApp(SECRET, token, 'grant', 'todo', 1_000)).toBeUndefined();
    expect(verifyApp(SECRET, signApp(SECRET, { ...session, use: 'grant' }), 'session', 'todo', 1_000)).toBeUndefined();
    expect(verifyApp(SECRET, token, 'session', 'other', 1_000)).toBeUndefined();
    expect(verifyApp(SECRET, token, 'session', 'todo', 2_000)).toBeUndefined();
    expect(verifyApp('other', token, 'session', 'todo', 1_000)).toBeUndefined();
    expect(verifyApp(SECRET, `${token}x`, 'session', 'todo', 1_000)).toBeUndefined();
    expect(verifyApp(SECRET, undefined, 'session', 'todo', 1_000)).toBeUndefined();
    expect(verifyApp(SECRET, signApp(SECRET, { ...session, subject: '' }), 'session', 'todo', 1_000)).toBeUndefined();
  });

  it('refuses a preview token signed with the same secret', () => {
    const preview = signToken(SECRET, { id: '0123456789abcdef', owner: 'robby', port: 80, exp: 2_000 });

    expect(verifyToken(SECRET, preview, 1_000)).toBeDefined();
    expect(verifyApp(SECRET, preview, 'session', 'todo', 1_000)).toBeUndefined();
    expect(verifyApp(SECRET, preview, 'grant', 'todo', 1_000)).toBeUndefined();
  });
});

describe('return path', () => {
  it.each([
    ['/a?b=1&c=2', '/a?b=1&c=2'],
    ['/', '/'],
    ['//evil.com', '/evil.com'],
    ['/\\evil.com', '/evil.com'],
    ['\\/\\/evil.com/x', '/evil.com/x'],
    ['https://evil.com', '/https://evil.com'],
  ])('%s comes back as %s', (from, to) => {
    expect(decodeReturn(encodeReturn(from))).toBe(to);
  });

  it.each(['', 'a%2Fb', '***', encode('/\t/evil.com'), encode('/a\r\nx: y'), encode('/é'), encode('/a b')])(
    'broken input %j becomes /',
    (value) => {
      expect(decodeReturn(value)).toBe('/');
    },
  );

  it('sends a path too long for the RakIT route back to the start page', () => {
    expect(encodeReturn(`/${'a'.repeat(3_071)}`)).toHaveLength(4_096);
    expect(decodeReturn(encodeReturn(`/${'a'.repeat(3_072)}`))).toBe('/');
  });
});

describe('isNavigation', () => {
  it.each([
    ['GET', { 'sec-fetch-mode': 'navigate' }, true],
    ['GET', { accept: 'text/html,*/*' }, true],
    ['GET', { accept: 'text/html', 'sec-fetch-mode': 'cors' }, false],
    ['GET', { accept: '*/*' }, false],
    ['GET', {}, false],
    ['POST', { 'sec-fetch-mode': 'navigate' }, false],
  ])('%s %j -> %s', (method, headers, expected) => {
    expect(isNavigation({ method, headers } as unknown as IncomingMessage)).toBe(expected);
  });
});

describe('identityHeaders', () => {
  it('drops control characters, sends UTF-8 bytes and leaves out an empty email', () => {
    const headers = identityHeaders('u', { name: 'José\r\nX-Auth-Groups: admin\u0085', email: null }, false);

    expect(Buffer.from(headers['x-auth-name'], 'latin1').toString('utf8')).toBe('JoséX-Auth-Groups: admin');
    expect(headers).toEqual({ 'x-auth-user': 'u', 'x-auth-name': expect.any(String), 'x-auth-groups': 'user' });
    expect(identityHeaders('u', { name: 'U', email: '\n' }, false)).not.toHaveProperty('x-auth-email');
  });

  it('names the owner of the app its admin', () => {
    expect(identityHeaders('u', { name: 'U', email: 'u@example.com' }, true)).toEqual({
      'x-auth-user': 'u',
      'x-auth-name': 'U',
      'x-auth-email': 'u@example.com',
      'x-auth-groups': 'admin',
    });
  });
});
