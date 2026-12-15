import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const HOST = fileURLToPath(new URL('../host/', import.meta.url));
const SCRIPT = join(HOST, 'egress-rules.sh');

type Case = { name: string; env: Record<string, string>; valid: boolean; check?: string[]; error?: string };

const cases = JSON.parse(readFileSync(join(HOST, 'egress-cases.json'), 'utf8')) as Case[];

const RESOLV = join(mkdtempSync(join(tmpdir(), 'egress-')), 'resolv.conf');
writeFileSync(RESOLV, '# upstream\nnameserver 168.63.129.16\nnameserver fe80::1\nsearch internal\n');

/*
 * Host bridges are always given (undefined only in the discovery tests, which fake /sys and `ip`), so results never
 * depend on this machine's interfaces.
 */
type Env = Record<string, string | undefined>;

const run = (cmd: string[], env: Env) => {
  const merged: Env = { PATH: process.env.PATH, RAKIT_EGRESS_RESOLV: RESOLV, RAKIT_EGRESS_HOST_BRIDGES: '', RAKIT_EGRESS_FILE: '', ...env };

  return spawnSync('sh', [SCRIPT, ...cmd], {
    env: Object.fromEntries(Object.entries(merged).filter(([, v]) => v !== undefined)),
    encoding: 'utf8',
  });
};

const lines = (cmd: string[], env: Env) => {
  const r = run(cmd, env);
  expect(r.stderr).toBe('');
  expect(r.status).toBe(0);

  return r.stdout.trim().split('\n');
};

const BLOCKED4 =
  '0.0.0.0/8, 10.0.0.0/8, 100.64.0.0/10, 127.0.0.0/8, 168.63.129.16, 169.254.0.0/16, 172.16.0.0/12, 192.168.0.0/16, 224.0.0.0/4, 240.0.0.0/4';

const SPACE = '10.210.0.0/15';
const FIREWALLD_REJECTS = BLOCKED4.split(', ').map((net) => `rule family="ipv4" destination address="${net}" reject`);

const probe = (script: string, input?: string) =>
  spawnSync('sh', ['-c', script], { input, encoding: 'utf8' }).status === 0;

const hasNft = probe('nft -c -f -', 'table inet egress_probe {}\n');
const hasGetent = probe('command -v getent');

describe('egress-rules.sh', () => {
  it.each(cases)('check: $name', ({ env, valid, check, error }) => {
    const r = run(['check'], env);

    if (valid) {
      expect(r.status).toBe(0);
      expect(r.stdout.trim().split('\n')).toEqual(check);
    } else {
      expect(r.status).toBe(2);
      expect(r.stdout).toBe('');
      expect(r.stderr).toContain(error);
      expect(r.stderr.trim().split('\n')).toHaveLength(1);
    }
  });

  it('nft-runc: order stub → host local → DNS → allowlist → reject list → mode', () => {
    expect(
      lines(['nft-runc', '990'], {
        RAKIT_EGRESS_ALLOW: '10.20.5.7:5432',
        RAKIT_EGRESS_DNS: '10.0.0.2',
        RAKIT_EGRESS_INTERNET: 'off',
      }),
    ).toEqual([
      'meta skuid 990 ip daddr 127.0.0.53 meta l4proto { tcp, udp } th dport 53 accept',
      'meta skuid 990 fib daddr type local reject',
      'meta skuid 990 ip daddr { 10.0.0.2, 168.63.129.16 } meta l4proto { tcp, udp } th dport 53 accept',
      'meta skuid 990 ip daddr 10.20.5.7/32 meta l4proto { tcp, udp } th dport 5432 accept',
      `meta skuid 990 ip daddr { ${BLOCKED4} } reject`,
      'meta skuid 990 ip6 daddr { ::1, fc00::/7, fe80::/10 } reject',
      'meta skuid 990 reject',
    ]);
  });

  it("nft-runc without configuration = today's rules (stub, upstream DNS from resolv, no mode line)", () => {
    expect(lines(['nft-runc', '990'], {})).toEqual([
      'meta skuid 990 ip daddr 127.0.0.53 meta l4proto { tcp, udp } th dport 53 accept',
      'meta skuid 990 fib daddr type local reject',
      'meta skuid 990 ip daddr { 168.63.129.16 } meta l4proto { tcp, udp } th dport 53 accept',
      `meta skuid 990 ip daddr { ${BLOCKED4} } reject`,
      'meta skuid 990 ip6 daddr { ::1, fc00::/7, fe80::/10 } reject',
    ]);
  });

  it('nft-runc: a missing resolv file means no upstream DNS line', () => {
    const out = lines(['nft-runc', '990'], { RAKIT_EGRESS_RESOLV: join(tmpdir(), 'no-such-resolv.conf') });
    expect(out).toHaveLength(4);
    expect(out.some((l) => l.includes('dport 53') && !l.includes('127.0.0.53'))).toBe(false);
  });

  it('nft-kata: no stub and no fib local; proxy only the proxy ip:port', () => {
    expect(
      lines(['nft-kata', SPACE], {
        RAKIT_EGRESS_ALLOW: '10.20.0.0/16',
        RAKIT_EGRESS_DNS: '10.0.0.2',
        RAKIT_EGRESS_INTERNET: 'proxy:http://10.0.0.9:3128',
      }),
    ).toEqual([
      `ip saddr ${SPACE} ip daddr { 10.0.0.2 } meta l4proto { tcp, udp } th dport 53 accept`,
      `ip saddr ${SPACE} ip daddr 10.20.0.0/16 accept`,
      `ip saddr ${SPACE} ip daddr 10.0.0.9 tcp dport 3128 accept`,
      `ip saddr ${SPACE} ip daddr { ${BLOCKED4} } reject with icmpx admin-prohibited`,
      `ip saddr ${SPACE} reject with icmpx admin-prohibited`,
    ]);

    // Without configuration: today's reject list only, no upstream DNS from resolv, no final reject.
    expect(lines(['nft-kata', SPACE], {})).toEqual([
      `ip saddr ${SPACE} ip daddr { ${BLOCKED4} } reject with icmpx admin-prohibited`,
    ]);
  });

  it('firewalld: allowlist and DNS priority -10 accept, reject list priority 0 reject, target REJECT when off', () => {
    expect(
      lines(['firewalld'], {
        RAKIT_EGRESS_ALLOW: '10.20.5.7:5432 10.20.0.0/16',
        RAKIT_EGRESS_DNS: '10.0.0.2',
        RAKIT_EGRESS_INTERNET: 'off',
      }),
    ).toEqual([
      'rule priority="-10" family="ipv4" destination address="10.0.0.2" port port="53" protocol="tcp" accept',
      'rule priority="-10" family="ipv4" destination address="10.0.0.2" port port="53" protocol="udp" accept',
      'rule priority="-10" family="ipv4" destination address="10.20.5.7/32" port port="5432" protocol="tcp" accept',
      'rule priority="-10" family="ipv4" destination address="10.20.5.7/32" port port="5432" protocol="udp" accept',
      'rule priority="-10" family="ipv4" destination address="10.20.0.0/16" accept',
      ...FIREWALLD_REJECTS,
      'target REJECT',
    ]);

    expect(lines(['firewalld'], {})).toEqual([...FIREWALLD_REJECTS, 'target ACCEPT']);
    expect(
      lines(['firewalld'], { RAKIT_EGRESS_DNS: '10.0.0.2', RAKIT_EGRESS_INTERNET: 'proxy:http://10.0.0.9:3128' }),
    ).toContain(
      'rule priority="-10" family="ipv4" destination address="10.0.0.9" port port="3128" protocol="tcp" accept',
    );
  });

  it('host bridges are rejected in step 1, before any allowlist accept that covers them', () => {
    const env = { RAKIT_EGRESS_HOST_BRIDGES: '172.17.0.1/16, 172.18.0.0/16', RAKIT_EGRESS_ALLOW: '172.16.0.0/12' };
    const bridges = '{ 172.17.0.0/16, 172.18.0.0/16 }';

    const runc = lines(['nft-runc', '990'], env);
    expect(runc.slice(0, 3)).toEqual([
      'meta skuid 990 ip daddr 127.0.0.53 meta l4proto { tcp, udp } th dport 53 accept',
      'meta skuid 990 fib daddr type local reject',
      `meta skuid 990 ip daddr ${bridges} reject`,
    ]);
    expect(runc.indexOf('meta skuid 990 ip daddr 172.16.0.0/12 accept')).toBeGreaterThan(2);

    const kata = lines(['nft-kata', SPACE], env);
    expect(kata.slice(0, 2)).toEqual([
      `ip saddr ${SPACE} ip daddr ${bridges} reject`,
      `ip saddr ${SPACE} ip daddr 172.16.0.0/12 accept`,
    ]);

    expect(lines(['firewalld'], env).slice(0, 3)).toEqual([
      'rule priority="-20" family="ipv4" destination address="172.17.0.0/16" reject',
      'rule priority="-20" family="ipv4" destination address="172.18.0.0/16" reject',
      'rule priority="-10" family="ipv4" destination address="172.16.0.0/12" accept',
    ]);
  });

  it('nft-runc: RAKIT_EGRESS_DNS and the upstream resolvers are one set without duplicates', () => {
    expect(lines(['nft-runc', '990'], { RAKIT_EGRESS_DNS: '168.63.129.16,10.0.0.2,10.0.0.2' })[2]).toBe(
      'meta skuid 990 ip daddr { 168.63.129.16, 10.0.0.2 } meta l4proto { tcp, udp } th dport 53 accept',
    );
    expect(lines(['nft-kata', SPACE], { RAKIT_EGRESS_DNS: '10.0.0.2' })[0]).toBe(
      `ip saddr ${SPACE} ip daddr { 10.0.0.2 } meta l4proto { tcp, udp } th dport 53 accept`,
    );
  });

  describe('host bridge discovery (RAKIT_EGRESS_HOST_BRIDGES unset)', () => {
    const fake = (ipScript: string) => {
      const root = mkdtempSync(join(tmpdir(), 'egress-sys-'));
      mkdirSync(join(root, 'net', 'br0', 'bridge'), { recursive: true });
      mkdirSync(join(root, 'net', 'eth0'), { recursive: true });
      mkdirSync(join(root, 'bin'));
      writeFileSync(join(root, 'bin', 'ip'), `#!/bin/sh\n${ipScript}\n`);
      chmodSync(join(root, 'bin', 'ip'), 0o755);

      return {
        RAKIT_EGRESS_HOST_BRIDGES: undefined,
        RAKIT_EGRESS_SYSFS: join(root, 'net'),
        PATH: `${join(root, 'bin')}:${process.env.PATH}`,
      };
    };

    it('rejects the IPv4 subnets of every bridge interface in step 1', () => {
      const env = fake(
        '[ "$*" = "-4 -o addr show dev br0" ] || exit 9\necho "5: br0    inet 172.18.0.1/16 brd 172.18.255.255 scope global br0"',
      );
      expect(lines(['nft-runc', '990'], env)[2]).toBe('meta skuid 990 ip daddr { 172.18.0.0/16 } reject');
      expect(lines(['nft-kata', SPACE], env)[0]).toBe(`ip saddr ${SPACE} ip daddr { 172.18.0.0/16 } reject`);
    });

    it('fails closed when a bridge exists but `ip` fails', () => {
      for (const cmd of [['check'], ['nft-runc', '990'], ['nft-kata', SPACE], ['firewalld']]) {
        const r = run(cmd, fake('exit 1'));
        expect(r.status).toBe(2);
        expect(r.stdout).toBe('');
        expect(r.stderr).toContain('br0');
      }
    });
  });

  it('invalid configuration: every command exits 2 with empty stdout', () => {
    const invalid: Record<string, string>[] = [
      { RAKIT_EGRESS_INTERNET: 'off' },
      { RAKIT_EGRESS_ALLOW: '10.20.5.7:70000' },
      { RAKIT_EGRESS_HOST_BRIDGES: 'docker0' },
    ];

    for (const env of invalid) {
      for (const cmd of [['check'], ['nft-runc', '990'], ['nft-kata', SPACE], ['firewalld']]) {
        const r = run(cmd, env);
        expect(r.status, `${cmd[0]} ${JSON.stringify(env)}`).toBe(2);
        expect(r.stdout).toBe('');
        expect(r.stderr).not.toBe('');
      }
    }
  });

  it('proxy URLs with credentials are refused without echoing them', () => {
    const r = run(['check'], {
      RAKIT_EGRESS_INTERNET: 'proxy:http://user:s3cret@10.0.0.9:3128',
      RAKIT_EGRESS_DNS: '10.0.0.2',
    });
    expect(r.status).toBe(2);
    expect(r.stdout).toBe('');
    expect(r.stderr).not.toContain('s3cret');
  });

  it.runIf(hasNft)('nft output passes `nft -c`', () => {
    const env = {
      RAKIT_EGRESS_ALLOW: '10.20.0.0/16 10.20.5.7:5432',
      RAKIT_EGRESS_DNS: '10.0.0.2',
      RAKIT_EGRESS_INTERNET: 'proxy:http://10.0.0.9:3128',
      RAKIT_EGRESS_HOST_BRIDGES: '172.17.0.1/16',
    };
    const chain = (hook: string, body: string[]) =>
      `table inet egress_check {\n  chain c {\n    type filter hook ${hook} priority 0; policy accept;\n    ${body.join('\n    ')}\n  }\n}\n`;

    for (const ruleset of [
      chain('output', lines(['nft-runc', '990'], env)),
      chain('forward', lines(['nft-kata', SPACE], env)),
    ]) {
      const r = spawnSync('nft', ['-c', '-f', '-'], { input: ruleset, encoding: 'utf8' });
      expect(r.stderr).toBe('');
      expect(r.status).toBe(0);
    }
  });

  it.runIf(hasGetent)('proxy with a host name that does not exist = invalid', () => {
    const r = run(['check'], {
      RAKIT_EGRESS_INTERNET: 'proxy:http://tidak-ada.invalid:3128',
      RAKIT_EGRESS_DNS: '10.0.0.2',
    });
    expect(r.status).toBe(2);
    expect(r.stdout).toBe('');
    expect(r.stderr).toContain('tidak-ada.invalid');
  });
});

describe('bolt-sandbox-firewall.sh', () => {
  const FIREWALL = join(HOST, 'bolt-sandbox-firewall.sh');
  const bin = mkdtempSync(join(tmpdir(), 'fw-bin-'));
  writeFileSync(join(bin, 'id'), '#!/bin/sh\necho 990\n');
  chmodSync(join(bin, 'id'), 0o755);

  const firewall = (env: Env) =>
    spawnSync('sh', [FIREWALL, 'bolt-sandbox'], {
      env: Object.fromEntries(
        Object.entries({
          PATH: `${bin}:${process.env.PATH}`,
          EGRESS_RULES: SCRIPT,
          BOLT_FIREWALL_DRY_RUN: '1',
          RAKIT_EGRESS_RESOLV: RESOLV,
          RAKIT_EGRESS_HOST_BRIDGES: '',
          RAKIT_EGRESS_FILE: '',
          ...env,
        }).filter(([, v]) => v !== undefined),
      ),
      encoding: 'utf8',
    });

  it('installs the table from the generator, recreated atomically', () => {
    const r = firewall({ RAKIT_EGRESS_ALLOW: '10.20.5.7:5432' });
    const generated = lines(['nft-runc', '990'], { RAKIT_EGRESS_ALLOW: '10.20.5.7:5432' });

    expect(r.status).toBe(0);
    expect(r.stdout).toContain('table inet bolt_sandbox\ndelete table inet bolt_sandbox\ntable inet bolt_sandbox {');
    expect(r.stdout).toContain('type filter hook output priority -10; policy accept;');

    for (const line of generated) {
      expect(r.stdout).toContain(`    ${line}\n`);
    }
  });

  it('invalid configuration: reject-all table for that user, exit 1', () => {
    const r = firewall({ RAKIT_EGRESS_INTERNET: 'gopher' });
    const chain = r.stdout.split('policy accept;\n')[1];

    expect(r.status).toBe(1);
    expect(r.stdout).toContain('delete table inet bolt_sandbox');
    expect(chain.split('\n').filter((l) => l.trim() && l.trim() !== '}')).toEqual(['    meta skuid 990 reject']);
    expect(r.stderr).toContain('gopher');
  });

  // Fake nft/iptables on PATH: record stdin of each nft call; nft fails on call 1 when NFT_FAIL_FIRST is set.
  const fakeBin = (failFirst: boolean) => {
    const dir = mkdtempSync(join(tmpdir(), 'fw-fake-'));
    const log = join(dir, 'nft.log');
    const sh = (body: string) => `#!/bin/sh\n${body}\n`;
    writeFileSync(join(dir, 'id'), sh('echo 990'));
    writeFileSync(join(dir, 'iptables'), sh('exit 0'));
    writeFileSync(
      join(dir, 'nft'),
      sh(
        `n=$(grep -c '^=== call' "${log}" 2>/dev/null || true); n=\${n:-0}; echo "=== call $((n + 1))" >> "${log}"; cat >> "${log}"; ${failFirst ? '[ "$n" != 0 ]' : 'true'}`,
      ),
    );

    for (const f of ['id', 'iptables', 'nft']) {
      chmodSync(join(dir, f), 0o755);
    }

    return { dir, log };
  };

  it('nft rejects the generated rules: reject-all table is installed, exit 1', () => {
    const { dir, log } = fakeBin(true);
    const r = firewall({ PATH: `${dir}:${process.env.PATH}`, BOLT_FIREWALL_DRY_RUN: undefined });
    const [, first, second] = readFileSync(log, 'utf8').split(/^=== call \d+\n/m);

    expect(r.status).toBe(1);
    expect(first).toContain('127.0.0.53');
    expect(second).toContain('    meta skuid 990 reject\n  }');
    expect(second).not.toContain('127.0.0.53');
  });

  it('BOLT_FIREWALL_DRY_RUN=0 is not a dry run: nft is called once', () => {
    const { dir, log } = fakeBin(false);
    const r = firewall({ PATH: `${dir}:${process.env.PATH}`, BOLT_FIREWALL_DRY_RUN: '0' });

    expect(r.status).toBe(0);
    expect(readFileSync(log, 'utf8').match(/^=== call/gm)).toHaveLength(1);
  });
});

describe('egress.env file (RAKIT_EGRESS_FILE)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'egress-file-'));
  const conf = (text: string, name = 'egress.env') => {
    const f = join(dir, name);
    writeFileSync(f, text);

    return f;
  };

  it('takes only the three keys, strips quotes, and beats the environment', () => {
    const f = conf(
      [
        '# comment',
        'RAKIT_EGRESS_ALLOW="10.20.5.7:5432 10.20.0.0/16"',
        "RAKIT_EGRESS_DNS='10.0.0.2'",
        'RAKIT_EGRESS_INTERNET=off',
        'RAKIT_EGRESS_HOST_BRIDGES=',
        'PATH=/nonexistent',
        '',
      ].join('\n'),
    );
    const out = lines(['nft-runc', '990'], {
      RAKIT_EGRESS_FILE: f,
      RAKIT_EGRESS_ALLOW: '10.99.0.0/16',
      RAKIT_EGRESS_INTERNET: 'on',
      RAKIT_EGRESS_HOST_BRIDGES: '10.77.0.0/24',
    }).join('\n');

    expect(out).toContain('10.20.5.7/32 meta l4proto { tcp, udp } th dport 5432 accept');
    expect(out).toContain('10.20.0.0/16 accept');
    expect(out).toContain('10.0.0.2');
    expect(out).not.toContain('10.99.0.0');
    expect(out).toContain('10.77.0.0/24'); // HOST_BRIDGES from the file was ignored
    expect(out.trim().endsWith('reject')).toBe(true); // internet=off from the file
  });

  it.skipIf(process.getuid?.() === 0)('an unreadable file is invalid configuration', () => {
    const f = conf('RAKIT_EGRESS_INTERNET=on\n', 'locked.env');
    chmodSync(f, 0o000);
    const r = run(['nft-runc', '990'], { RAKIT_EGRESS_FILE: f });

    expect(r.status).toBe(2);
    expect(r.stdout).toBe('');
    expect(r.stderr).toContain('locked.env');
  });

  it('the firewall unit has no EnvironmentFile and starts through env -i', () => {
    const unit = readFileSync(join(HOST, 'bolt-sandbox-firewall.service'), 'utf8');

    expect(unit).not.toMatch(/^EnvironmentFile=/m);
    expect(unit).toMatch(/^ExecStart=\/usr\/bin\/env -i /m);
  });
});
