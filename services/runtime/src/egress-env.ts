/*
 * Reads the egress configuration (RAKIT_EGRESS_*) the way host/egress-rules.sh does, locked to the shared fixture
 * host/egress-cases.json. Invalid configuration yields nothing: the host firewall already rejects everything then.
 */

// Same ranges as NEVER and NEVER_DNS in egress-rules.sh (locked by test/egress-env.spec.ts).
export const NEVER = ['0.0.0.0/8', '127.0.0.0/8', '169.254.0.0/16', '168.63.129.16/32', '224.0.0.0/4', '240.0.0.0/4'];
export const NEVER_DNS = ['0.0.0.0/8', '127.0.0.0/8', '224.0.0.0/4', '240.0.0.0/4'];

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

type Config = { dns: string[]; allow: string[]; proxy?: string };

function parse(env: NodeJS.ProcessEnv): Config | undefined {
  const dns: string[] = [];

  for (const entry of list(env.RAKIT_EGRESS_DNS, /[ ,\t]+/)) {
    const v = ip2n(entry);

    if (v === undefined || touches({ net: v, prefix: 32 }, NEVER_DNS)) {
      return undefined;
    }

    if (!dns.includes(n2ip(v))) {
      dns.push(n2ip(v));
    }
  }

  const allow: string[] = [];

  for (const entry of list(env.RAKIT_EGRESS_ALLOW, /[ ,\t\n]+/)) {
    const hostPort = entry.split(':');

    if (hostPort.length > 2 || (hostPort.length === 2 && !validPort(hostPort[1]))) {
      return undefined;
    }

    const c = cidr(hostPort[0]);

    if (!c || c.prefix < 8 || touches(c, NEVER)) {
      return undefined;
    }

    const normalized = `${n2ip(c.net)}/${c.prefix}`;

    if (!allow.includes(normalized)) {
      allow.push(normalized);
    }
  }

  const mode = env.RAKIT_EGRESS_INTERNET || 'on';

  if (mode === 'on') {
    return { dns, allow };
  }

  if (mode === 'off') {
    return dns.length ? { dns, allow } : undefined;
  }

  if (!mode.startsWith('proxy:')) {
    return undefined;
  }

  const proxy = mode.slice('proxy:'.length);
  const m = /^https?:\/\/([^@]*?)\/?$/.exec(proxy);
  const hostPort = m?.[1].split(':');

  if (
    !hostPort ||
    hostPort.length !== 2 ||
    !validPort(hostPort[1]) ||
    !/^[A-Za-z0-9.-]+$/.test(hostPort[0]) ||
    !dns.length
  ) {
    return undefined;
  }

  // A numeric host must be a usable address; a name is resolved by the host firewall, not here.
  if (/^[\d.]+$/.test(hostPort[0])) {
    const c = cidr(hostPort[0]);

    if (!c || c.prefix !== 32 || touches(c, NEVER)) {
      return undefined;
    }
  }

  return { dns, allow, proxy };
}

/** Resolvers for sandboxes: RUNTIME_SANDBOX_DNS (comma list) first, then a valid RAKIT_EGRESS_DNS. */
export function sandboxDns(env: NodeJS.ProcessEnv): string[] | undefined {
  const explicit = (env.RUNTIME_SANDBOX_DNS ?? '')
    .split(',')
    .map((ns) => ns.trim())
    .filter(Boolean);

  if (explicit.length) {
    return explicit;
  }

  const config = parse(env);

  return config?.dns.length ? config.dns : undefined;
}

/** Proxy variables for sandbox and app containers; empty unless internet is `proxy:` and the configuration is valid. */
export function proxyEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const config = parse(env);

  if (!config?.proxy) {
    return {};
  }

  const noProxy = ['localhost', '127.0.0.1', ...config.allow].join(',');

  return {
    HTTP_PROXY: config.proxy,
    HTTPS_PROXY: config.proxy,
    http_proxy: config.proxy,
    https_proxy: config.proxy,
    npm_config_proxy: config.proxy,
    npm_config_https_proxy: config.proxy,
    NO_PROXY: noProxy,
    no_proxy: noProxy,
  };
}

const mirrorUrl = (value: string | undefined) => (value && /^https?:\/\/\S+$/.test(value) ? value : undefined);

/** Package mirrors of the client (RAKIT_NPM_REGISTRY, RAKIT_PIP_INDEX_URL) as the variables npm and pip read. */
export function mirrorEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const npm = mirrorUrl(env.RAKIT_NPM_REGISTRY);
  const pip = mirrorUrl(env.RAKIT_PIP_INDEX_URL);

  return { ...(npm && { npm_config_registry: npm }), ...(pip && { PIP_INDEX_URL: pip }) };
}

/**
 * Variables that point package restores in a sandbox at the site: the NuGet source instead of the project's
 * nuget.config, and the packaged npm cache when sandbox internet is off and there is neither a NuGet nor an npm mirror.
 * RAKIT_OFFLINE_NUGET alone is not enough for npm: set by hand with internet on, it would break every other install.
 */
export function nugetEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  // Both files are baked into the sandbox image.
  if (mirrorUrl(env.RAKIT_NUGET_SOURCE)) {
    return { RestoreConfigFile: '/root/.nuget/NuGet/NuGet.Config' };
  }

  // GATES_OFFLINE: the `deps` gate reports "skipped" (exit 3) instead of failing without a registry.
  if (env.RAKIT_OFFLINE_NUGET !== '1') {
    return {};
  }

  return {
    RestoreConfigFile: '/opt/rakit/feeds/NuGet.Config',
    GATES_OFFLINE: '1',
    ...(env.RAKIT_EGRESS_INTERNET === 'off' &&
      !mirrorUrl(env.RAKIT_NPM_REGISTRY) && {
        npm_config_cache: '/opt/rakit/feeds/npm',
        npm_config_offline: 'true',
      }),
  };
}

/** Build args for "Deploy as container": where a Dockerfile that declares them gets its NuGet packages. */
export function feedBuildArgs(env: NodeJS.ProcessEnv): Record<string, string> {
  // The messages name the variable only: the value can hold a password.
  const source = mirrorUrl(env.RAKIT_NUGET_SOURCE);

  if (source) {
    if (/^https?:\/\/[^/?#]*@/.test(source)) {
      throw new Error('RAKIT_NUGET_SOURCE must not contain a user name or password');
    }

    return { NUGET_SOURCE: source };
  }

  const image = env.RAKIT_DOTNET_FEED_IMAGE;

  if (env.RAKIT_OFFLINE_NUGET !== '1' || !image) {
    return {};
  }

  if (!/^[a-z0-9][a-z0-9._/-]*:[A-Za-z0-9._-]+$/.test(image)) {
    throw new Error('RAKIT_DOTNET_FEED_IMAGE must be an image reference with a tag (name:tag)');
  }

  return { PACKAGE_FEED_IMAGE: image };
}
