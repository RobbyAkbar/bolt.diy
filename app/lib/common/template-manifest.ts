import { z } from 'zod';

export const MANIFEST_PATH = '.rakit/template.json';
export const TOOLCHAINS = ['node', 'python', 'dotnet', 'java', 'go', 'php'] as const;
export type Toolchain = (typeof TOOLCHAINS)[number];
export const SLUG = /^[a-z0-9][a-z0-9-]{0,62}$/;
export const MANIFEST_LIMITS = {
  BYTES: 65_536,
  VARIABLES: 20,
  FILES: 200,
  SETUP: 10,
  PROTECTED: 200,
  PATH_CHARS: 300,
  COMMAND_CHARS: 500,
  VALUE_CHARS: 200,
  PATTERN_CHARS: 200,
} as const;

export type TemplateVariable = { key: string; label: string; default?: string; pattern?: string };
export type TemplateManifest = {
  version: 1;
  name?: string;
  whenToUse?: string;
  variables: TemplateVariable[];
  variableFiles: string[];
  generator?: { command: string; requires: Toolchain[] };
  setup: string[];
  protectedPaths: string[];
};
export const EMPTY_MANIFEST: TemplateManifest = {
  version: 1,
  variables: [],
  variableFiles: [],
  setup: [],
  protectedPaths: [],
};

const CONTROL = /\p{Cc}/u;
const PLACEHOLDER = /\{\{([^{}]*)\}\}/g;

const line = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .refine((text) => !CONTROL.test(text), 'has a control character');

const path = line(MANIFEST_LIMITS.PATH_CHARS).refine(
  (text) => !text.startsWith('/') && !text.split('/').includes('..'),
  'must be a relative path without ".."',
);

function compiles(pattern: string) {
  try {
    new RegExp(pattern);
    return true;
  } catch {
    return false;
  }
}

const schema = z.looseObject({
  version: z.literal(1),
  name: z.string().max(100).optional(),
  whenToUse: z.string().max(500).optional(),
  variables: z
    .array(
      z.looseObject({
        key: z.string().regex(/^[A-Z][A-Z0-9_]{0,31}$/),
        label: z.string().min(1).max(100),
        default: z.string().optional(),
        pattern: z.string().max(MANIFEST_LIMITS.PATTERN_CHARS).refine(compiles, 'does not compile').optional(),
      }),
    )
    .max(MANIFEST_LIMITS.VARIABLES)
    .default([]),
  variableFiles: z.array(path).max(MANIFEST_LIMITS.FILES).default([]),
  generator: z
    .looseObject({
      command: line(MANIFEST_LIMITS.COMMAND_CHARS),
      requires: z.array(z.enum(TOOLCHAINS)).default([]),
    })
    .optional(),
  setup: z.array(line(MANIFEST_LIMITS.COMMAND_CHARS)).max(MANIFEST_LIMITS.SETUP).default([]),
  protectedPaths: z.array(path).max(MANIFEST_LIMITS.PROTECTED).default([]),
});

export function parseTemplateManifest(
  text: string,
): { ok: true; manifest: TemplateManifest } | { ok: false; error: string } {
  if (new TextEncoder().encode(text).length > MANIFEST_LIMITS.BYTES) {
    return { ok: false, error: `manifest is larger than ${MANIFEST_LIMITS.BYTES} bytes` };
  }

  let json: unknown;

  try {
    json = JSON.parse(text);
  } catch {
    return { ok: false, error: 'manifest is not valid JSON' };
  }

  const parsed = schema.safeParse(json);

  if (!parsed.success) {
    const issue = parsed.error.issues[0];

    return { ok: false, error: `${issue.path.join('.') || 'manifest'}: ${issue.message}` };
  }

  const manifest: TemplateManifest = parsed.data;
  const keys = new Set(manifest.variables.map((variable) => variable.key));

  if (keys.size !== manifest.variables.length) {
    return { ok: false, error: 'variables: duplicate key' };
  }

  if ([...(manifest.generator?.command.matchAll(PLACEHOLDER) ?? [])].some((match) => !keys.has(match[1]))) {
    return { ok: false, error: 'generator.command: uses an undeclared variable' };
  }

  return { ok: true, manifest };
}

/** "Cuti karyawan" → "CutiKaryawan". */
export function deriveAppName(title: string): string {
  const name = title
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .split(/[^A-Za-z0-9]+/)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join('')
    .slice(0, 60);

  return /^[0-9]/.test(name) ? `App${name}` : name || 'App';
}

export function resolveVariables(
  manifest: TemplateManifest,
  given: Record<string, string> | undefined,
  projectName: string,
): { ok: true; values: Record<string, string> } | { ok: false; key: string } {
  const values: Record<string, string> = {};

  for (const { key, default: fallback, pattern } of manifest.variables) {
    const provided = given?.[key];

    const value =
      typeof provided === 'string' ? provided : key === 'APP_NAME' ? deriveAppName(projectName) : (fallback ?? '');

    // A leading "-" would be read as an option by the generator.
    if (
      value.length > MANIFEST_LIMITS.VALUE_CHARS ||
      CONTROL.test(value) ||
      value.startsWith('-') ||
      (pattern !== undefined && !new RegExp(pattern).test(value))
    ) {
      return { ok: false, key };
    }

    values[key] = value;
  }

  return { ok: true, values };
}

export function generatorArgv(command: string, values: Record<string, string>): string[] {
  return command
    .trim()
    .split(/\s+/)
    .map((token) => token.replace(PLACEHOLDER, (match, key: string) => values[key] ?? match));
}
