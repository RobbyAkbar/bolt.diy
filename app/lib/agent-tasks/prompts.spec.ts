import { describe, expect, it } from 'vitest';
import { ciFixPrompt, DATA_NOTE, fenced } from './prompts';

describe('fenced', () => {
  it('uses a fence longer than the longest backtick run', () => {
    expect(fenced('a ``` b')).toBe('````\na ``` b\n````');
  });

  it('uses at least three backticks', () => {
    expect(fenced('x')).toBe('```\nx\n```');
  });
});

describe('ciFixPrompt', () => {
  const job = (tail: string) => ({ jobs: [{ name: 'test', stage: 'test', tail }], error: null });

  it('names the job and fences its log after the data note', () => {
    const text = ciFixPrompt(job('boom'));
    expect(text).toContain(DATA_NOTE);
    expect(text).toContain('Job "test" (tahap test)');
    expect(text).toContain('```\nboom\n```');
    expect(text.indexOf(DATA_NOTE)).toBeLessThan(text.indexOf('boom'));
  });

  it('outgrows the backticks in a log', () => {
    expect(ciFixPrompt(job('a ``` b'))).toContain('````\na ``` b\n````');
  });

  it("carries the host's error when there is no job", () => {
    const text = ciFixPrompt({ jobs: [], error: 'bad yaml' });
    expect(text).toContain('Pesan dari host Git');
    expect(text).toContain('```\nbad yaml\n```');
  });
});
