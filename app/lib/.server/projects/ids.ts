export const UNTITLED = 'New project';

/** The default name before the app was English only; projects still called this count as untitled. */
export const LEGACY_UNTITLED = 'Proyek baru';

const hex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');

/** The sandbox id the runtime service derived before S2: sha256(subject \0 runtimeKey)[:16]. */
export async function legacySandboxId(subject: string, runtimeKey: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${subject}\0${runtimeKey}`));

  return hex(new Uint8Array(digest)).slice(0, 16);
}

export function randomSandboxId(): string {
  return hex(crypto.getRandomValues(new Uint8Array(8)));
}

export function slugify(name: string, fallback: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32)
    .replace(/-+$/g, '');

  return slug.length < 3 ? `project-${fallback}` : slug;
}

/** `base`, `base-2`, `base-3`, ... — first slug not yet taken in `projects`. */
export async function uniqueSlug(db: D1Database, base: string): Promise<string> {
  for (let n = 1; ; n++) {
    const candidate = n === 1 ? base : `${base}-${n}`;
    const taken = await db.prepare('SELECT 1 AS x FROM projects WHERE slug = ?').bind(candidate).first();

    if (!taken) {
      return candidate;
    }
  }
}
