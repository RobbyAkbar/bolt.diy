import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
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
  const merged: Env = {
    PATH: process.env.PATH,
    RAKIT_EGRESS_RESOLV: RESOLV,
    RAKIT_EGRESS_HOST_BRIDGES: '',
    RAKIT_EGRESS_FILE: '',
    ...env,
  };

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

  describe('proxy host name (fake getent on PATH)', () => {
    // getent ahostsv4 prints each address three times (STREAM, DGRAM, RAW).
    const withGetent = (body: string) => {
      const bin = mkdtempSync(join(tmpdir(), 'egress-getent-'));
      writeFileSync(join(bin, 'getent'), `#!/bin/sh\n[ "$1" = ahostsv4 ] || exit 9\n${body}\n`);
      chmodSync(join(bin, 'getent'), 0o755);

      return {
        PATH: `${bin}:${process.env.PATH}`,
        RAKIT_EGRESS_INTERNET: 'proxy:http://proxy.example:3128',
        RAKIT_EGRESS_DNS: '10.0.0.2',
      };
    };
    const answer = (...ips: string[]) =>
      ips.flatMap((ip) => ['STREAM proxy.example', 'DGRAM', 'RAW'].map((t) => `echo "${ip}  ${t}"`)).join('\n');

    it('every A record is allowed, once each, by all renderers', () => {
      const env = withGetent(answer('10.0.0.9', '10.0.0.10'));

      expect(lines(['check'], env)[0]).toBe('internet proxy 10.0.0.9,10.0.0.10 3128 http://proxy.example:3128');

      for (const [cmd, pre] of [
        [['nft-runc', '990'], 'meta skuid 990 '],
        [['nft-kata', SPACE], `ip saddr ${SPACE} `],
      ] as const) {
        const out = lines([...cmd], env);
        expect(out.filter((l) => l.includes('tcp dport 3128 accept'))).toEqual([
          `${pre}ip daddr 10.0.0.9 tcp dport 3128 accept`,
          `${pre}ip daddr 10.0.0.10 tcp dport 3128 accept`,
        ]);
      }

      expect(lines(['firewalld'], env).filter((l) => l.includes('port="3128"'))).toEqual([
        'rule priority="-10" family="ipv4" destination address="10.0.0.9" port port="3128" protocol="tcp" accept',
        'rule priority="-10" family="ipv4" destination address="10.0.0.10" port port="3128" protocol="tcp" accept',
      ]);
    });

    it('any A record in a never-allowed range makes the configuration invalid', () => {
      const r = run(['check'], withGetent(answer('10.0.0.9', '169.254.169.254')));

      expect(r.status).toBe(2);
      expect(r.stdout).toBe('');
      expect(r.stderr).toContain('169.254.169.254');
    });

    it('a name that does not resolve is invalid', () => {
      const r = run(['check'], withGetent('exit 2'));

      expect(r.status).toBe(2);
      expect(r.stdout).toBe('');
      expect(r.stderr).toContain('proxy.example');
    });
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

  it.each([
    ['an export line', 'export RAKIT_EGRESS_INTERNET=off'],
    ['an indented key', '  RAKIT_EGRESS_INTERNET=off'],
    ['a KEY: value line', 'RAKIT_EGRESS_INTERNET: off'],
  ])('%s is invalid configuration naming the line, never ignored', (_, line) => {
    const f = conf(`# RAKIT_EGRESS_INTERNET=off in a comment is fine\n${line}\n`, 'odd.env');

    for (const cmd of [['check'], ['nft-runc', '990'], ['nft-kata', SPACE], ['firewalld']]) {
      const r = run(cmd, { RAKIT_EGRESS_FILE: f, RAKIT_EGRESS_DNS: '10.0.0.2' });
      expect(r.status).toBe(2);
      expect(r.stdout).toBe('');
      expect(r.stderr).toContain('line 2');
      expect(r.stderr.trim().split('\n')).toHaveLength(1);
    }
  });

  it('comment lines that mention a key are ignored', () => {
    const f = conf(
      '  # export RAKIT_EGRESS_INTERNET=off\n#RAKIT_EGRESS_DNS: x\nRAKIT_EGRESS_ALLOW=10.20.5.7\n',
      'c.env',
    );
    expect(lines(['check'], { RAKIT_EGRESS_FILE: f })).toEqual(['internet on', 'allow 10.20.5.7/32 -']);
  });

  it('a dangling symlink at the config path is invalid configuration', () => {
    const link = join(dir, 'dangling.env');
    symlinkSync(join(dir, 'no-such-target.env'), link);

    const r = run(['nft-runc', '990'], { RAKIT_EGRESS_FILE: link });

    expect(r.status).toBe(2);
    expect(r.stdout).toBe('');
    expect(r.stderr).toContain('dangling.env');
  });

  it('the firewall unit has no EnvironmentFile and starts through env -i', () => {
    const unit = readFileSync(join(HOST, 'bolt-sandbox-firewall.service'), 'utf8');

    expect(unit).not.toMatch(/^EnvironmentFile=/m);
    expect(unit).toMatch(/^ExecStart=\/usr\/bin\/env -i /m);
  });
});

describe('kata', () => {
  const FIREWALL = join(HOST, 'kata', 'bolt-vm-firewall.sh');
  const SYNC = join(HOST, 'kata', 'firewalld-sync.sh');

  const RUN_SYNC = (desired: string, args: string[], env: Env = {}) =>
    spawnSync('sh', [SYNC, ...args], {
      input: desired,
      env: Object.fromEntries(
        Object.entries({ PATH: process.env.PATH, BOLT_FIREWALL_DRY_RUN: '1', ...env }).filter(
          ([, v]) => v !== undefined,
        ),
      ),
      encoding: 'utf8',
    });

  const firewall = (env: Env) =>
    spawnSync('sh', [FIREWALL], {
      env: Object.fromEntries(
        Object.entries({
          PATH: process.env.PATH,
          EGRESS_RULES: SCRIPT,
          FIREWALLD_SYNC: SYNC,
          BOLT_FIREWALL_DRY_RUN: '1',
          RAKIT_EGRESS_RESOLV: RESOLV,
          RAKIT_EGRESS_HOST_BRIDGES: '',
          RAKIT_EGRESS_FILE: '',
          ...env,
        }).filter(([, v]) => v !== undefined),
      ),
      encoding: 'utf8',
    });

  const chain = (out: string, name: string) =>
    out
      .split(new RegExp(`^  chain ${name} \\{\\n`, 'm'))[1]
      .split('\n  }')[0]
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith('type '));

  const IPV6_DROP = 'iifname "bvm-host" meta nfproto ipv6 drop';
  const NO_CROSS = `ip saddr ${SPACE} ip daddr ${SPACE} drop`;
  const TAIL = [`ip daddr ${SPACE} ct state established,related accept`, `ip daddr ${SPACE} drop`];

  it('bolt-vm-firewall: forward chain = ipv6 drop, no sandbox-to-sandbox, nft-kata lines, then established/drop', () => {
    const env = { RAKIT_EGRESS_ALLOW: '10.20.5.7:5432' };
    const r = firewall(env);

    expect(r.status).toBe(0);
    expect(r.stdout).toContain('table inet bolt_vm\ndelete table inet bolt_vm\ntable inet bolt_vm {');
    expect(chain(r.stdout, 'forward')).toEqual([IPV6_DROP, NO_CROSS, ...lines(['nft-kata', SPACE], env), ...TAIL]);
    expect(r.stdout).not.toMatch(/ip saddr \S+ meta nfproto ipv6/);
    expect(chain(r.stdout, 'input')).toEqual([
      IPV6_DROP,
      `ip saddr ${SPACE} ct state established,related accept`,
      `ip saddr ${SPACE} reject with icmpx admin-prohibited`,
    ]);
    expect(chain(r.stdout, 'postrouting')).toEqual([`ip saddr ${SPACE} ip daddr != ${SPACE} masquerade`]);
  });

  it('an allowlist covering the sandbox space cannot open sandbox-to-sandbox', () => {
    const r = firewall({ RAKIT_EGRESS_ALLOW: '10.0.0.0/8' });
    const forward = chain(r.stdout, 'forward');

    expect(r.status).toBe(0);
    expect(forward.indexOf(NO_CROSS)).toBeGreaterThanOrEqual(0);
    expect(forward.indexOf(NO_CROSS)).toBeLessThan(forward.findIndex((l) => l.includes('ip daddr 10.0.0.0/8 accept')));
  });

  it('invalid configuration: forward rejects everything from the sandbox space, exit 1, other chains kept', () => {
    const r = firewall({ RAKIT_EGRESS_INTERNET: 'gopher' });

    expect(r.status).toBe(1);
    expect(r.stderr).toContain('gopher');
    expect(chain(r.stdout, 'forward')).toEqual([
      IPV6_DROP,
      NO_CROSS,
      `ip saddr ${SPACE} reject with icmpx admin-prohibited`,
      ...TAIL,
    ]);
    expect(chain(r.stdout, 'input')).toHaveLength(3);
    expect(chain(r.stdout, 'postrouting')).toHaveLength(1);
  });

  // Fake nft/iptables/systemctl/firewall-cmd on PATH. nft fails on call 1 with NFT_FAIL_FIRST; firewalld is "active".
  const fakeBin = (failFirst: boolean | 'always') => {
    const dir = mkdtempSync(join(tmpdir(), 'vm-fake-'));
    const nftLog = join(dir, 'nft.log');
    const fwLog = join(dir, 'fw.log');
    const sh = (body: string) => `#!/bin/sh\n${body}\n`;
    writeFileSync(
      join(dir, 'iptables'),
      sh(`echo "iptables $*" >> "${fwLog}"; case "$*" in -C*) exit 1 ;; esac; exit 0`),
    );
    writeFileSync(join(dir, 'systemctl'), sh('exit 0'));
    // Behaves like firewalld 2.3: a policy's target is only readable with --permanent; the runtime one comes from
    // --info-policy (FW_INFO_NO_TARGET drops that line, to prove the sync fails closed).
    writeFileSync(
      join(dir, 'firewall-cmd'),
      sh(
        `echo "$*" >> "${fwLog}"; case "$*" in *--list-rich-rules*) ;; --permanent*--get-target*) echo ACCEPT ;; *--get-target*) echo "Option can be used only with --permanent." >&2; exit 2 ;; --info-policy=*) echo "bolt-vm-egress (active)"; echo "  priority: -1"; [ -n "\${FW_INFO_NO_TARGET:-}" ] || echo "  target: ACCEPT" ;; esac; exit 0`,
      ),
    );
    writeFileSync(
      join(dir, 'nft'),
      sh(
        `n=$(grep -c '^=== call' "${nftLog}" 2>/dev/null || true); n=\${n:-0}; echo "=== call $((n + 1))" >> "${nftLog}"; cat >> "${nftLog}"; ${failFirst === 'always' ? 'false' : failFirst ? '[ "$n" != 0 ]' : 'true'}`,
      ),
    );

    for (const f of ['iptables', 'systemctl', 'firewall-cmd', 'nft']) {
      chmodSync(join(dir, f), 0o755);
    }

    return { dir, nftLog, fwLog };
  };

  it('nft rejects the generated rules: reject-all forward is installed, exit 1', () => {
    const { dir, nftLog } = fakeBin(true);

    const r = firewall({
      PATH: `${dir}:${process.env.PATH}`,
      BOLT_FIREWALL_DRY_RUN: undefined,
      RAKIT_EGRESS_ALLOW: '10.20.5.7:5432',
    });

    const [, first, second] = readFileSync(nftLog, 'utf8').split(/^=== call \d+\n/m);

    expect(r.status).toBe(1);
    expect(first).toContain('10.20.5.7');
    expect(second).toContain(`ip saddr ${SPACE} reject with icmpx admin-prohibited`);
    expect(second).not.toContain('10.20.5.7');
    expect(second).toContain(IPV6_DROP);
  });

  it('firewalld layer: synced from the generator when firewalld is active', () => {
    const { dir, fwLog } = fakeBin(false);

    const r = firewall({
      PATH: `${dir}:${process.env.PATH}`,
      BOLT_FIREWALL_DRY_RUN: undefined,
      RAKIT_EGRESS_INTERNET: 'off',
      RAKIT_EGRESS_DNS: '10.0.0.2',
    });

    const calls = readFileSync(fwLog, 'utf8');

    expect(r.status).toBe(0);
    expect(calls).toContain('--set-target=REJECT');
    expect(calls).toContain(
      '--add-rich-rule=rule priority="-10" family="ipv4" destination address="10.0.0.2" port port="53" protocol="udp" accept',
    );
    expect(
      calls
        .trim()
        .split('\n')
        .filter((l) => !l.startsWith('iptables'))
        .pop(),
    ).toBe('--reload');
  });

  it('firewalld 2.3: the runtime target is read with --info-policy, never --get-target without --permanent', () => {
    const { dir, fwLog } = fakeBin(false);

    const r = firewall({ PATH: `${dir}:${process.env.PATH}`, BOLT_FIREWALL_DRY_RUN: undefined });
    const calls = readFileSync(fwLog, 'utf8').trim().split('\n');

    expect(r.status).toBe(0);
    expect(calls).toContain('--info-policy=bolt-vm-egress');
    expect(calls.filter((l) => l.includes('--get-target') && !l.startsWith('--permanent'))).toEqual([]);
  });

  it('runtime target unreadable: the sync fails (unit failed) instead of guessing', () => {
    const { dir } = fakeBin(false);

    const r = firewall({ PATH: `${dir}:${process.env.PATH}`, BOLT_FIREWALL_DRY_RUN: undefined, FW_INFO_NO_TARGET: '1' });

    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain('runtime target');
  });

  it('invalid configuration: firewalld is synced to reject-all, never skipped, never opened', () => {
    const { dir, fwLog } = fakeBin(false);

    const r = firewall({
      PATH: `${dir}:${process.env.PATH}`,
      BOLT_FIREWALL_DRY_RUN: undefined,
      RAKIT_EGRESS_INTERNET: 'gopher',
    });

    const calls = readFileSync(fwLog, 'utf8');

    expect(r.status).toBe(1);
    expect(calls).toContain('--set-target=REJECT');
    expect(calls).not.toContain('--add-rich-rule');
    expect(calls).not.toContain('accept');
  });

  it('firewalld is synced (and reloaded) before the DOCKER-USER rules are restored', () => {
    const { dir, fwLog } = fakeBin(false);

    firewall({
      PATH: `${dir}:${process.env.PATH}`,
      BOLT_FIREWALL_DRY_RUN: undefined,
      RAKIT_EGRESS_INTERNET: 'off',
      RAKIT_EGRESS_DNS: '10.0.0.2',
    });

    const calls = readFileSync(fwLog, 'utf8').trim().split('\n');
    const reload = calls.indexOf('--reload');
    const firstInsert = calls.findIndex((l) => l.startsWith('iptables -I DOCKER-USER'));

    expect(reload).toBeGreaterThanOrEqual(0);
    expect(firstInsert).toBeGreaterThan(reload);
    expect(calls.slice(reload).filter((l) => l.startsWith('iptables -I DOCKER-USER'))).toHaveLength(2);
  });

  it('nft fails twice: reject-all is still synced to firewalld and exit is 1', () => {
    const { dir, fwLog } = fakeBin('always');
    const r = firewall({ PATH: `${dir}:${process.env.PATH}`, BOLT_FIREWALL_DRY_RUN: undefined });
    const calls = readFileSync(fwLog, 'utf8');

    expect(r.status).toBe(1);
    expect(calls).toContain('--set-target=REJECT');
    expect(calls).not.toContain('--add-rich-rule');
  });

  it('firewalld inactive: no firewall-cmd call', () => {
    const { dir, fwLog } = fakeBin(false);
    writeFileSync(join(dir, 'systemctl'), '#!/bin/sh\nexit 3\n');

    const r = firewall({ PATH: `${dir}:${process.env.PATH}`, BOLT_FIREWALL_DRY_RUN: undefined });

    expect(r.status).toBe(0);
    expect(
      readFileSync(fwLog, 'utf8')
        .split('\n')
        .filter((l) => l && !l.startsWith('iptables')),
    ).toEqual([]);
  });

  describe('firewalld-sync.sh', () => {
    const OLD = FIREWALLD_REJECTS;
    const stale = 'rule priority="-10" family="ipv4" destination address="10.99.0.1" accept';
    const fresh = 'rule priority="-10" family="ipv4" destination address="10.20.5.7" accept';

    const sync = (desired: string[], current: string[], currentTarget: string) => {
      const file = join(mkdtempSync(join(tmpdir(), 'sync-')), 'current');
      writeFileSync(file, current.length ? `${current.join('\n')}\n` : '');

      return RUN_SYNC(`${desired.join('\n')}\n`, ['--current', file, '--current-target', currentTarget]);
    };

    it('only the difference is sent, then one reload', () => {
      const r = sync([fresh, ...OLD, 'target ACCEPT'], [stale, ...OLD], 'ACCEPT');

      expect(r.status).toBe(0);
      expect(r.stdout).toBe(`remove ${stale}\nadd ${fresh}\nreload\n`);
    });

    it('nothing to do: empty output and no reload', () => {
      const r = sync([fresh, ...OLD, 'target ACCEPT'], [...OLD, fresh], 'ACCEPT');

      expect(r.status).toBe(0);
      expect(r.stdout).toBe('');
    });

    it('target change alone reloads once; empty current list is handled', () => {
      expect(sync([...OLD, 'target REJECT'], OLD, 'ACCEPT').stdout).toBe('target REJECT\nreload\n');
      expect(sync([...OLD.slice(0, 1), 'target ACCEPT'], [], 'ACCEPT').stdout).toBe(`add ${OLD[0]}\nreload\n`);
    });

    it('reject-all desired state removes accepts and opens nothing', () => {
      const r = sync(['target REJECT'], [stale, ...OLD], 'ACCEPT');

      expect(r.stdout).toBe([stale, ...OLD].map((x) => `remove ${x}\n`).join('') + 'target REJECT\nreload\n');
      expect(r.stdout).not.toContain('add ');
    });

    it('permanent == desired but runtime differs (failed reload): reload is retried', () => {
      const dir = mkdtempSync(join(tmpdir(), 'sync-'));
      const [cur, run] = [join(dir, 'cur'), join(dir, 'run')];
      writeFileSync(cur, `${OLD.join('\n')}\n`);
      writeFileSync(run, `${stale}\n${OLD.join('\n')}\n`);

      const desired = `${OLD.join('\n')}\ntarget ACCEPT\n`;

      expect(RUN_SYNC(desired, ['--current', cur, '--current-target', 'ACCEPT', '--runtime', run]).stdout).toBe(
        'reload\n',
      );
      expect(
        RUN_SYNC(desired, ['--current', cur, '--current-target', 'ACCEPT', '--runtime-target', 'REJECT']).stdout,
      ).toBe('reload\n');
      expect(
        RUN_SYNC(desired, [
          '--current',
          cur,
          '--current-target',
          'ACCEPT',
          '--runtime',
          cur,
          '--runtime-target',
          'ACCEPT',
        ]).stdout,
      ).toBe('');
    });

    it('a failing firewall-cmd list is an error, not an empty list', () => {
      const dir = mkdtempSync(join(tmpdir(), 'sync-fail-'));
      writeFileSync(join(dir, 'firewall-cmd'), '#!/bin/sh\nexit 1\n');
      chmodSync(join(dir, 'firewall-cmd'), 0o755);

      const r = RUN_SYNC(`${OLD[0]}\ntarget ACCEPT\n`, [], { PATH: `${dir}:${process.env.PATH}` });

      expect(r.status).not.toBe(0);
      expect(r.stdout).toBe('');
    });

    it('rejects input without a target line', () => {
      expect(sync([fresh], [], 'ACCEPT').status).not.toBe(0);
    });
  });

  it('the firewall unit has no EnvironmentFile, no RemainAfterExit and starts through env -i', () => {
    const unit = readFileSync(join(HOST, 'kata', 'bolt-vm-firewall.service'), 'utf8');

    expect(unit).not.toMatch(/^EnvironmentFile=/m);
    expect(unit).not.toMatch(/^RemainAfterExit=/m);
    expect(unit).toMatch(
      /^ExecStart=\/usr\/bin\/env -i PATH=\/usr\/sbin:\/usr\/bin:\/sbin:\/bin \/usr\/local\/sbin\/bolt-vm-firewall$/m,
    );
  });

  it('every touched host script is valid sh', () => {
    for (const f of ['bolt-vm-firewall.sh', 'firewalld-sync.sh']) {
      expect(spawnSync('sh', ['-n', join(HOST, 'kata', f)]).status).toBe(0);
    }
  });
});

/*
 * The verify scripts with fake docker/sudo/id/ip/hostname on PATH and the real generator (EGRESS_RULES). The fake
 * docker answers the npm probe with FAKE_NPM_RC/FAKE_NPM_CODE, through the proxy with FAKE_PROXY_RC, the
 * RAKIT_EGRESS_VERIFY probe with FAKE_VERIFY_RC; every other probe target is refused (curl 7 / bash 1).
 */
describe('verify scripts', () => {
  const sh = (body: string) => `#!/bin/sh\n${body}\n`;

  const verify = (script: string, args: string[], config: string, env: Env = {}) => {
    const dir = mkdtempSync(join(tmpdir(), 'verify-'));
    const log = join(dir, 'docker.log');
    const bin = join(dir, 'bin');
    mkdirSync(bin);

    const files: Record<string, string> = {
      id: '[ "$*" = -u ] && echo 0 || echo 990',
      sudo: '[ "$1" = -u ] && shift 2; exec "$@"',
      hostname: 'echo "10.0.0.4 "',
      sleep: 'exit 0',
      ip: 'case "$*" in "link show docker0") exit 0 ;; *"scope global"*) echo "2: eth0 inet 10.0.0.4/24 brd 10.0.0.255 scope global eth0" ;; *) exit 1 ;; esac',
      docker: [
        `printf '%s\\n' "$*" >> "${log}"`,

        // Only curl -w prints the status code.
        'w() { case "$*" in *http_code*) printf "$1" ;; esac; }',
        'case "$*" in',
        '  *"image inspect"*) exit "${FAKE_IMAGE_RC:-0}" ;;',
        '  *" -x "*registry.npmjs.org*) w "${FAKE_PROXY_CODE:-200}" "$@"; exit "${FAKE_PROXY_RC:-0}" ;;',
        '  *registry.npmjs.org*) w "${FAKE_NPM_CODE:-000}" "$@"; exit "${FAKE_NPM_RC:-7}" ;;',
        '  *10.20.5.7:5432*) exit "${FAKE_VERIFY_RC:-52}" ;;',
        '  " ps"* | *" ps") exit 1 ;;',
        '  *State.Running*) echo true ;;',
        '  inspect*) echo 10.211.0.5 ;;',
        '  *"uname -r"*) echo kata-guest ;;',
        '  *"test -e /dev/kvm"*) exit 1 ;;',
        '  *"/dev/tcp/127.0.0.1/8000"*) exit 0 ;;',
        '  *"/dev/tcp/"*) exit 1 ;;',
        '  *"curl"* | *" run --rm "*) exit "${FAKE_BLOCKED_RC:-7}" ;;',
        'esac',
        'exit 0',
      ].join('\n'),
    };

    for (const [name, body] of Object.entries(files)) {
      writeFileSync(join(bin, name), sh(body));
      chmodSync(join(bin, name), 0o755);
    }

    writeFileSync(join(dir, 'user.env'), 'RUNTIME_DOCKER_SOCKET=/run/user/990/docker.sock\n');
    writeFileSync(join(dir, 'egress.env'), config);

    const r = spawnSync('bash', [script, ...args], {
      env: Object.fromEntries(
        Object.entries({
          PATH: `${bin}:${process.env.PATH}`,
          EGRESS_RULES: SCRIPT,
          VERIFY_USER_ENV: join(dir, 'user.env'),
          RAKIT_EGRESS_FILE: join(dir, 'egress.env'),
          RAKIT_EGRESS_HOST_BRIDGES: '',
          RAKIT_EGRESS_RESOLV: RESOLV,
          ...env,
        }).filter(([, v]) => v !== undefined),
      ),
      encoding: 'utf8',
    });

    let calls = '';

    try {
      calls = readFileSync(log, 'utf8');
    } catch {
      // docker never called
    }

    return { status: r.status, out: r.stdout, fails: r.stdout.split('\n').filter((l) => l.startsWith('FAIL')), calls };
  };

  const OFF = 'RAKIT_EGRESS_INTERNET=off\nRAKIT_EGRESS_DNS=10.0.0.2,10.0.0.3\n';

  for (const [name, script, args] of [
    ['verify-sandbox-host', join(HOST, 'verify-sandbox-host.sh'), ['bolt-sandbox']],
    ['verify-kata-host', join(HOST, 'kata', 'verify-kata-host.sh'), []],
  ] as const) {
    describe(name, () => {
      it('all good: no FAIL, exit 0', () => {
        const r = verify(script, [...args], 'RAKIT_EGRESS_ALLOW=10.20.5.7:5432\n', {
          FAKE_NPM_RC: '0',
          FAKE_NPM_CODE: '200',
          RAKIT_EGRESS_VERIFY: '10.20.5.7:5432',
        });

        expect(r.fails).toEqual([]);
        expect(r.status).toBe(0);
        expect(r.out).toContain('PASS allowlisted 10.20.5.7:5432 reachable');
      });

      it('allowlist probe: a docker failure is a FAIL, never a pass; -m 10 is set', () => {
        const env = { FAKE_NPM_RC: '0', FAKE_NPM_CODE: '200', RAKIT_EGRESS_VERIFY: '10.20.5.7:5432' };

        for (const rc of ['125', '126', '127', '7', '28', '6']) {
          const r = verify(script, [...args], '', { ...env, FAKE_VERIFY_RC: rc });
          expect(r.fails.join('\n'), rc).toContain('10.20.5.7:5432');
          expect(r.status).toBe(1);
        }

        for (const rc of ['0', '1', '52', '56']) {
          expect(verify(script, [...args], '', { ...env, FAKE_VERIFY_RC: rc }).fails, rc).toEqual([]);
        }

        expect(verify(script, [...args], '', env).calls).toMatch(/-m 10 .*10\.20\.5\.7:5432/);
      });

      it('off: blocked passes only on curl 7 or 28; a docker or DNS failure is a FAIL', () => {
        for (const rc of ['7', '28']) {
          const r = verify(script, [...args], OFF, { FAKE_NPM_RC: rc });
          expect(r.fails, rc).toEqual([]);
          expect(r.out).toContain('PASS internet not reachable');
        }

        for (const rc of ['125', '6', '0']) {
          const r = verify(script, [...args], OFF, { FAKE_NPM_RC: rc, FAKE_NPM_CODE: rc === '0' ? '200' : '000' });
          expect(r.fails, rc).toHaveLength(1);
          expect(r.out).not.toContain('PASS internet not reachable');
          expect(r.status).toBe(1);
        }
      });

      it('proxy: the URL comes from egress-rules check; blocked without it only on 7 or 28', () => {
        const conf = 'RAKIT_EGRESS_INTERNET=proxy:http://10.0.0.9:3128\nRAKIT_EGRESS_DNS=10.0.0.2\n';

        const ok = verify(script, [...args], conf, { FAKE_NPM_RC: '7' });
        expect(ok.fails).toEqual([]);
        expect(ok.calls).toContain('-x http://10.0.0.9:3128');

        expect(verify(script, [...args], conf, { FAKE_NPM_RC: '125' }).fails).toHaveLength(1);
      });

      it('an invalid configuration (export line) is a FAIL naming the line, exit 1', () => {
        const r = verify(script, [...args], 'export RAKIT_EGRESS_INTERNET=off\n');

        expect(r.status).toBe(1);
        expect(r.fails.join('\n')).toContain('line 1');
      });

      it('never sources or greps egress.env itself', () => {
        const text = readFileSync(script, 'utf8');

        expect(text).not.toMatch(/^\s*(\.|source)\s+\S*egress\.env/m);
        expect(text).not.toContain("grep '^RAKIT_EGRESS");
      });
    });
  }

  describe('verify-sandbox-host probe container', () => {
    const script = join(HOST, 'verify-sandbox-host.sh');

    it('a missing probe image is one FAIL naming it; no probe runs and nothing claims reached/unreachable', () => {
      const r = verify(script, ['bolt-sandbox'], '', { FAKE_IMAGE_RC: '1', FAKE_NPM_RC: '0', FAKE_NPM_CODE: '200' });

      expect(r.status).toBe(1);
      expect(r.fails).toHaveLength(1);
      expect(r.fails[0]).toContain('probe image curlimages/curl:8.11.1 missing');
      expect(r.out).not.toMatch(/reached|internet not reachable|internet reachable/);
      expect(r.calls).not.toContain(' run ');
    });

    it('a blocked probe whose container could not run (docker 125-127) is a FAIL, never "reached"', () => {
      for (const rc of ['125', '126', '127']) {
        const r = verify(script, ['bolt-sandbox'], '', { FAKE_NPM_RC: '0', FAKE_NPM_CODE: '200', FAKE_BLOCKED_RC: rc });

        expect(r.status, rc).toBe(1);
        expect(r.out, rc).not.toContain('FAIL reached');
        expect(r.fails.join('\n'), rc).toContain('could not run the probe container');
      }

      expect(
        verify(script, ['bolt-sandbox'], '', { FAKE_NPM_RC: '0', FAKE_NPM_CODE: '200', FAKE_BLOCKED_RC: '0' }).out,
      ).toContain('FAIL reached http://169.254.169.254/');
    });
  });

  it('kata: the test sandbox resolves through the first RAKIT_EGRESS_DNS, 8.8.8.8 only without one', () => {
    const script = join(HOST, 'kata', 'verify-kata-host.sh');

    expect(verify(script, [], OFF).calls).toContain('nameserver 10.0.0.2\\n');
    expect(verify(script, [], '', { FAKE_NPM_RC: '0' }).calls).toContain('nameserver 8.8.8.8\\n');
  });
});
