import { workbenchStore } from '~/lib/stores/workbench';
import { WORK_DIR } from '~/utils/constants';

/*
 * No run.json: the runtime rejects one without processes, so it is written with the chat's help.
 * The overview is last: it hides the offer, so a failure before it leaves the button to retry with.
 */
export const RAKIT_FILES: Record<'.rakit/overview.md' | '.rakit/gates.json' | '.rakit/rules.md', string> = {
  '.rakit/gates.json': '{"version":1,"gates":[]}\n',
  '.rakit/rules.md': `# Aturan proyek

Tulis aturan yang harus diikuti saat mengubah kode: bahasa, susunan folder, penamaan, dan tes.
`,
  '.rakit/overview.md': `# Ringkasan aplikasi

Tulis untuk apa aplikasi ini dan siapa pemakainya.

## Arsitektur

Tulis bagian-bagian utamanya dan bagaimana mereka berhubungan.

## Modul

Tulis tiap modul atau folder penting beserta tugasnya.

## Cara menjalankan

Tulis yang perlu disiapkan dan perintah untuk menjalankannya.
Berkas .rakit/run.json ditulis dengan bantuan chat saat aplikasi pertama kali dijalankan.
`,
};

/** Creates the files that do not exist yet; returns the paths it created. Never overwrites. */
export async function scaffoldRakit(): Promise<string[]> {
  // Right after a clone the tree may still be loading: a file not listed yet must not be taken for a missing one.
  await workbenchStore.loadTree();

  const created: string[] = [];

  for (const [path, content] of Object.entries(RAKIT_FILES)) {
    if (!workbenchStore.files.get()[`${WORK_DIR}/${path}`]) {
      await workbenchStore.createFile(`${WORK_DIR}/${path}`, content);
      created.push(path);
    }
  }

  return created;
}
