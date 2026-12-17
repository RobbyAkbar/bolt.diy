/*
 * Reads the egress configuration (RAKIT_EGRESS_*) the way services/runtime/host/egress-rules.sh does and the runtime's
 * egress-env.ts does. services/** is outside this package, so the logic is mirrored; the shared fixture
 * services/runtime/host/egress-cases.json (see egress.spec.ts) keeps the three parsers in lockstep.
 */

export type EgressEntry = { cidr: string; port: number | null };
export type EgressConfig = {
  internet: 'on' | 'off' | { proxy: string; host: string; port: number };
  dns: string[];
  allow: EgressEntry[];
};
export type EgressRule = { step: 1 | 2 | 3 | 4 | 5; action: 'accept' | 'reject'; what: string };
export type EgressEnv = Partial<Record<'RAKIT_EGRESS_ALLOW' | 'RAKIT_EGRESS_DNS' | 'RAKIT_EGRESS_INTERNET', string>>;

// Same ranges as NEVER and NEVER_DNS in egress-rules.sh (locked by egress.spec.ts).
export const NEVER = ['0.0.0.0/8', '127.0.0.0/8', '169.254.0.0/16', '168.63.129.16/32', '224.0.0.0/4', '240.0.0.0/4'];
export const NEVER_DNS = ['0.0.0.0/8', '127.0.0.0/8', '224.0.0.0/4', '240.0.0.0/4'];

// Step 4 (BLOCKED4 in the generator; locked by egress.spec.ts).
const PRIVATE = [
  '0.0.0.0/8',
  '10.0.0.0/8',
  '100.64.0.0/10',
  '127.0.0.0/8',
  '168.63.129.16',
  '169.254.0.0/16',
  '172.16.0.0/12',
  '192.168.0.0/16',
  '224.0.0.0/4',
  '240.0.0.0/4',
];

type Cidr = { net: number; prefix: number };

const ip2n = (s: string): number | undefined => {
  if (!/^\d+\.\d+\.\d+\.\d+$/.test(s)) {
    return undefined;
  }

  const octets = s.split('.');

  if (octets.some((o) => o.length > 3 || Number(o) > 255)) {
    return undefined;
  }

  return octets.reduce((v, o) => v * 256 + Number(o), 0);
};

const n2ip = (v: number) => [24, 16, 8, 0].map((shift) => Math.floor(v / 2 ** shift) % 256).join('.');

function cidr(s: string): Cidr | undefined {
  const parts = s.split('/');
  const v = ip2n(parts[0]);

  if (parts.length > 2 || v === undefined) {
    return undefined;
  }

  let prefix = 32;

  if (parts.length === 2) {
    if (!/^\d+$/.test(parts[1]) || Number(parts[1]) > 32) {
      return undefined;
    }

    prefix = Number(parts[1]);
  }

  const size = 2 ** (32 - prefix);

  return { net: v - (v % size), prefix };
}

const touches = (c: Cidr, list: string[]) =>
  list.some((entry) => {
    const other = cidr(entry)!;
    const shared = 2 ** (32 - Math.min(c.prefix, other.prefix));

    return Math.floor(c.net / shared) === Math.floor(other.net / shared);
  });

const validPort = (p: string) => /^\d+$/.test(p) && Number(p) >= 1 && Number(p) <= 65535;
const list = (value: string | undefined, separator: RegExp) => (value ?? '').split(separator).filter(Boolean);

const PORT_ERROR = 'port must be 1-65535';

/** Proxy host names are accepted as written; only the host firewall resolves them. */
export function parseEgress(env: EgressEnv): { config: EgressConfig } | { error: string } {
  const dns: string[] = [];

  for (const entry of list(env.RAKIT_EGRESS_DNS, /[ ,\t]+/)) {
    const v = ip2n(entry);

    if (v === undefined || touches({ net: v, prefix: 32 }, NEVER_DNS)) {
      return { error: `RAKIT_EGRESS_DNS entry '${entry}' is not a usable IPv4 address` };
    }

    if (!dns.includes(n2ip(v))) {
      dns.push(n2ip(v));
    }
  }

  const allow: EgressEntry[] = [];

  for (const entry of list(env.RAKIT_EGRESS_ALLOW, /[ ,\t\n]+/)) {
    const where = `RAKIT_EGRESS_ALLOW entry '${entry}'`;
    const hostPort = entry.split(':');

    if (hostPort.length > 2) {
      return { error: `${where} is IPv6; only IPv4 is supported` };
    }

    if (hostPort.length === 2 && !validPort(hostPort[1])) {
      return { error: `${where}: ${PORT_ERROR}` };
    }

    const c = cidr(hostPort[0]);

    if (!c) {
      return { error: `${where} is not a valid IPv4 address or CIDR (invalid address or prefix length)` };
    }

    if (c.prefix < 8) {
      return { error: `${where}: prefix /${c.prefix} is shorter than /8` };
    }

    const blocked = NEVER.find((range) => touches(c, [range]));

    if (blocked) {
      return { error: `${where} overlaps ${blocked}, which can never be allowed` };
    }

    const normalized = { cidr: `${n2ip(c.net)}/${c.prefix}`, port: hostPort.length === 2 ? Number(hostPort[1]) : null };

    if (!allow.some((e) => e.cidr === normalized.cidr && e.port === normalized.port)) {
      allow.push(normalized);
    }
  }

  const mode = env.RAKIT_EGRESS_INTERNET || 'on';

  if (mode === 'on') {
    return { config: { internet: 'on', dns, allow } };
  }

  if (mode === 'off') {
    return dns.length
      ? { config: { internet: 'off', dns, allow } }
      : { error: 'RAKIT_EGRESS_DNS is required when RAKIT_EGRESS_INTERNET is off' };
  }

  if (!mode.startsWith('proxy:')) {
    return { error: `RAKIT_EGRESS_INTERNET must be on, off or proxy:<url>, got '${mode}'` };
  }

  const proxy = mode.slice('proxy:'.length);
  const hostPort = /^https?:\/\/([^@]*?)\/?$/.exec(proxy)?.[1].split(':');

  if (!hostPort || hostPort.length !== 2 || !validPort(hostPort[1]) || !/^[A-Za-z0-9.-]+$/.test(hostPort[0])) {
    return { error: `RAKIT_EGRESS_INTERNET proxy URL must be http(s)://host:port (${PORT_ERROR})` };
  }

  if (!dns.length) {
    return { error: 'RAKIT_EGRESS_DNS is required when RAKIT_EGRESS_INTERNET is a proxy' };
  }

  // A numeric host must be a usable address.
  if (/^[\d.]+$/.test(hostPort[0])) {
    const c = cidr(hostPort[0]);

    if (!c || c.prefix !== 32 || touches(c, NEVER)) {
      return { error: `RAKIT_EGRESS_INTERNET proxy host '${hostPort[0]}' is not a usable IPv4 address` };
    }
  }

  return { config: { internet: { proxy, host: hostPort[0], port: Number(hostPort[1]) }, dns, allow } };
}

/** The ordered rules the host applies for this configuration (spec order: steps 1 to 5). */
export function describeEgress(config: EgressConfig): EgressRule[] {
  const allowed = config.allow.map((e) => (e.port === null ? e.cidr : `${e.cidr}:${e.port}`));
  const proxy = typeof config.internet === 'object' ? config.internet : null;

  if (proxy) {
    allowed.push(`${proxy.host}:${proxy.port}`);
  }

  return [
    { step: 1, action: 'reject', what: 'host addresses and host container networks, always' },
    { step: 2, action: 'accept', what: config.dns.join(', ') || 'host default resolvers (runc only)' },
    { step: 3, action: 'accept', what: allowed.join(', ') || '-' },
    { step: 4, action: 'reject', what: PRIVATE.join(', ') },
    {
      step: 5,
      action: config.internet === 'on' ? 'accept' : 'reject',
      what: config.internet === 'on' ? 'internet' : proxy ? `internet except proxy ${proxy.proxy}` : 'internet',
    },
  ];
}
