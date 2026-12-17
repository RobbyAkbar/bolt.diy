// Safe for the client: no server imports.
export const RULES_LIMITS = { ORG_BYTES: 8192, PROJECT_BYTES: 16384 } as const;
export const PROJECT_RULES_PATH = '.rakit/rules.md';

export type ProjectContext = { rules?: string };

export function utf8Bytes(text: string): number {
  return new TextEncoder().encode(text).length;
}
