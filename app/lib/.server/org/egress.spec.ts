import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { describeEgress, parseEgress, type EgressConfig } from './egress';

type Case = {
  name: string;
  env: Record<string, string>;
  valid: boolean;
  check?: string[];
  error?: string;
  hasGetent?: boolean;
};

// The shared fixture locks this parser to host/egress-rules.sh and the runtime parser.
const cases: Case[] = JSON.parse(
  readFileSync(resolve(process.cwd(), 'services/runtime/host/egress-cases.json'), 'utf8'),
);

function toCheck(config: EgressConfig): string[] {
  const internet =
    typeof config.internet === 'string'
      ? `internet ${config.internet}`
      : `internet proxy ${config.internet.host} ${config.internet.port} ${config.internet.proxy}`;

  return [
    internet,
    ...(config.dns.length ? [`dns ${config.dns.join(' ')}`] : []),
    ...config.allow.map((e) => `allow ${e.cidr} ${e.port ?? '-'}`),
  ];
}

describe('parseEgress against the shared fixture', () => {
  it('has the fixture', () => expect(cases.length).toBeGreaterThanOrEqual(21));

  it.each(cases.filter((c) => !c.hasGetent))('$name', (c) => {
    const result = parseEgress(c.env);

    if (c.valid) {
      expect('config' in result && toCheck(result.config)).toEqual(c.check);
    } else {
      expect('error' in result && result.error).toContain(c.error);
    }
  });
});

describe('describeEgress', () => {
  const steps = (config: EgressConfig) => describeEgress(config).map((r) => r.step);

  it('lists steps 1 to 5 in order and opens the internet in mode on', () => {
    const result = parseEgress({ RAKIT_EGRESS_ALLOW: '10.20.5.7:5432' });
    const rules = describeEgress((result as { config: EgressConfig }).config);

    expect(rules.map((r) => r.step)).toEqual([1, 2, 3, 4, 5]);
    expect(rules[0].action).toBe('reject');
    expect(rules[2]).toMatchObject({ action: 'accept', what: '10.20.5.7/32:5432' });
    expect(rules[3].action).toBe('reject');
    expect(rules[4]).toMatchObject({ action: 'accept' });
  });

  it('closes the internet in mode off and in proxy mode', () => {
    expect(steps({ internet: 'off', dns: ['10.0.0.2'], allow: [] })).toEqual([1, 2, 3, 4, 5]);
    expect(describeEgress({ internet: 'off', dns: ['10.0.0.2'], allow: [] })[4].action).toBe('reject');

    const proxy = { proxy: 'http://10.0.0.9:3128', host: '10.0.0.9', port: 3128 };
    const rules = describeEgress({ internet: proxy, dns: ['10.0.0.2'], allow: [] });

    expect(rules[2].what).toContain('10.0.0.9:3128');
    expect(rules[4].action).toBe('reject');
  });
});
