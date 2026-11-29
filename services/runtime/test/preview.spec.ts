import { expect, it } from 'vitest';
import { parsePreviewHost, signToken, verifyToken } from '../src/preview.js';

it('parses preview hosts for the configured domain only', () => {
  const d = 'bolt.microo.dev';

  expect(parsePreviewHost('p-0123456789abcdef-5173.bolt.microo.dev', d)).toEqual({
    id: '0123456789abcdef',
    port: 5173,
  });
  expect(parsePreviewHost('p-0123456789abcdef-5173.bolt.microo.dev:443', d)).toEqual({
    id: '0123456789abcdef',
    port: 5173,
  });
  expect(parsePreviewHost('P-0123456789ABCDEF-5173.BOLT.MICROO.DEV', d)).toEqual({
    id: '0123456789abcdef',
    port: 5173,
  });
  expect(parsePreviewHost('p-0123456789abcdef-70000.bolt.microo.dev', d)).toBeUndefined();
  expect(parsePreviewHost('p-0123456789abcdef-0.bolt.microo.dev', d)).toBeUndefined();
  expect(parsePreviewHost('p-xyz-5173.bolt.microo.dev', d)).toBeUndefined();
  expect(parsePreviewHost('p-0123456789abcdef-5173.evil.dev', d)).toBeUndefined();
  expect(parsePreviewHost('p-0123456789abcdef-5173.x.bolt.microo.dev', d)).toBeUndefined();
  expect(parsePreviewHost('bolt.microo.dev', d)).toBeUndefined();
  expect(parsePreviewHost(undefined, d)).toBeUndefined();
});

it('verifies tokens and rejects tampering or expiry', () => {
  const t = signToken('s', { id: 'a', owner: 'robby', port: 5173, exp: 1000 });

  expect(verifyToken('s', t, 999)).toEqual({ id: 'a', owner: 'robby', port: 5173, exp: 1000 });
  expect(verifyToken('s', t, 1001)).toBeUndefined();
  expect(verifyToken('other', t, 999)).toBeUndefined();
  expect(verifyToken('s', 'x' + t.slice(1), 999)).toBeUndefined();
  expect(verifyToken('s', 'garbage', 999)).toBeUndefined();
  expect(verifyToken('s', '', 999)).toBeUndefined();
});
