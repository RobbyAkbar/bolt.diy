import JSZip from 'jszip';
import { RuntimeUnavailableError } from '~/lib/runtime-adapter/remote';
import type { RuntimeFs } from '~/lib/runtime-adapter/types';
import type { FileMap } from '~/lib/stores/files';

export const MAX_BINARY_FILE = 5 * 1024 * 1024;
export const MAX_BINARY_TOTAL = 100 * 1024 * 1024;
export const MAX_GIT_ARCHIVE = 50 * 1024 * 1024;

const GIT_DIR = '.git';

// FileMap keys are absolute (`${workdir}/...`); RuntimeFs paths are relative to the workdir.
function toFsPath(filePath: string, workdir: string) {
  return filePath.startsWith(`${workdir}/`) ? filePath.slice(workdir.length + 1) : filePath.replace(/^\/+/, '');
}

/*
 * A sandbox that does not answer (stopped while its page is in the background) is not an empty one: read as "missing",
 * it would save a snapshot without its binary files and see the git state as changed.
 */
const notMissing = (error: unknown) => {
  if (error instanceof RuntimeUnavailableError) {
    throw error;
  }
};

// Lists the parent instead of probing the path: runtimes differ on whether readdir of a missing dir throws.
async function hasDir(fs: RuntimeFs, parent: string, name: string) {
  try {
    return (await fs.readdir(parent, { withFileTypes: true })).some((e) => e.name === name && e.isDirectory());
  } catch (error) {
    notMissing(error);
    return false;
  }
}

async function readOptional(fs: RuntimeFs, path: string) {
  try {
    return await fs.readFile(path);
  } catch (error) {
    notMissing(error);
    return undefined;
  }
}

/** Relative paths of every file under `dir`, sorted so hashes are stable. */
async function listFiles(fs: RuntimeFs, dir: string): Promise<string[]> {
  const out: string[] = [];

  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    const path = `${dir}/${entry.name}`;

    if (entry.isDirectory()) {
      out.push(...(await listFiles(fs, path)));
    } else if (entry.isFile()) {
      out.push(path);
    }
  }

  return out.sort();
}

/** Binary entries the watcher keeps without bytes get their bytes as base64; returns a new map. */
export async function fillBinaryContents(
  files: FileMap,
  fs: RuntimeFs,
  workdir: string,
): Promise<{ files: FileMap; skipped: string[] }> {
  const result: FileMap = { ...files };
  const skipped: string[] = [];

  let total = 0;

  for (const [filePath, dirent] of Object.entries(files)) {
    if (dirent?.type !== 'file' || !dirent.isBinary || dirent.content) {
      continue;
    }

    let bytes: Uint8Array;

    try {
      bytes = await fs.readFile(toFsPath(filePath, workdir));
    } catch (error) {
      notMissing(error);
      skipped.push(filePath);
      continue;
    }

    if (bytes.byteLength > MAX_BINARY_FILE || total + bytes.byteLength > MAX_BINARY_TOTAL) {
      skipped.push(filePath);
      continue;
    }

    total += bytes.byteLength;
    result[filePath] = { ...dirent, content: Buffer.from(bytes).toString('base64') };
  }

  return { files: result, skipped };
}

/** SHA-256 over HEAD, refs, packed-refs and index: changes on commit/checkout/stage, not on working-file edits. */
export async function gitStateHash(fs: RuntimeFs, _workdir: string): Promise<string | null> {
  if (!(await hasDir(fs, '.', GIT_DIR))) {
    return null;
  }

  const refs = (await hasDir(fs, GIT_DIR, 'refs')) ? await listFiles(fs, `${GIT_DIR}/refs`) : [];
  const parts: Uint8Array[] = [];
  const encoder = new TextEncoder();

  for (const path of [`${GIT_DIR}/HEAD`, ...refs, `${GIT_DIR}/packed-refs`, `${GIT_DIR}/index`]) {
    const bytes = await readOptional(fs, path);

    // Path and length framing so moving bytes between files changes the hash.
    parts.push(encoder.encode(`${path}\0${bytes?.byteLength ?? -1}\0`));

    if (bytes) {
      parts.push(bytes);
    }
  }

  const digest = await crypto.subtle.digest('SHA-256', await new Blob(parts as BlobPart[]).arrayBuffer());

  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

export async function captureGitArchive(
  fs: RuntimeFs,
  workdir: string,
): Promise<{ bytes: Uint8Array; hash: string } | { tooLarge: true; hash: string } | null> {
  const hash = await gitStateHash(fs, workdir);

  if (hash === null) {
    return null;
  }

  const zip = new JSZip();

  for (const path of await listFiles(fs, GIT_DIR)) {
    zip.file(path.slice(GIT_DIR.length + 1), await fs.readFile(path));
  }

  const bytes = await zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' });

  return bytes.byteLength > MAX_GIT_ARCHIVE ? { tooLarge: true, hash } : { bytes, hash };
}

/** Never overwrites: a sandbox volume that still has its .git wins over the archive. */
export async function restoreGitArchive(fs: RuntimeFs, workdir: string, bytes: Uint8Array): Promise<boolean> {
  if (await hasDir(fs, '.', GIT_DIR)) {
    return false;
  }

  const zip = await JSZip.loadAsync(bytes);
  const entries = Object.values(zip.files).filter((entry) => !entry.dir);

  try {
    for (const entry of entries) {
      const path = `${GIT_DIR}/${entry.name}`;

      // Zip names come from storage; refuse anything that would escape .git.
      if (entry.name.split('/').some((segment) => segment === '..') || entry.name.startsWith('/')) {
        continue;
      }

      await fs.mkdir(path.slice(0, path.lastIndexOf('/')), { recursive: true });
      await fs.writeFile(path, await entry.async('uint8array'));
    }
  } catch (error) {
    // A partial .git would be uploaded over the intact server archive and block every later restore.
    await fs.rm(GIT_DIR, { recursive: true, force: true });
    throw error;
  }

  return true;
}
