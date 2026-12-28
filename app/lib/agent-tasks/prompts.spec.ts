import { describe, expect, it } from 'vitest';
import { fenced } from './prompts';

describe('fenced', () => {
  it('uses a fence longer than the longest backtick run', () => {
    expect(fenced('a ``` b')).toBe('````\na ``` b\n````');
  });

  it('uses at least three backticks', () => {
    expect(fenced('x')).toBe('```\nx\n```');
  });
});
