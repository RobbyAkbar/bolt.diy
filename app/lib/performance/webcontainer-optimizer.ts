import type { WebContainer } from '@webcontainer/api';
import { runtime } from '~/lib/runtime-adapter';
import { runtimeKind } from '~/lib/runtime-adapter/choice';
import { bootWebContainer } from '~/lib/webcontainer';

let webContainerInstance: WebContainer | null = null;

/**
 * Observe the app's shared WebContainer boot instead of starting a second boot.
 * The runtime adapter boots it only when this page runs on WebContainer, never for Remote projects.
 */
export function prebootWebContainer(): void {
  if (typeof window === 'undefined' || webContainerInstance) {
    return;
  }

  void runtime
    .then(async () => {
      if (runtimeKind.get() === 'webcontainer') {
        webContainerInstance = await bootWebContainer();
      }
    })
    .catch((error) => {
      // Observe the shared promise without creating an unhandled derived rejection.
      console.error('[WEBCONTAINER] Boot failed:', error);
    });
}

/** Get the app's shared WebContainer instance. */
export function getWebContainer(): Promise<WebContainer> {
  return bootWebContainer();
}

/** Check if the shared WebContainer boot has completed. */
export function isWebContainerReady(): boolean {
  return webContainerInstance !== null;
}

/** Reset only the cached readiness state, primarily for tests. */
export function resetWebContainer(): void {
  webContainerInstance = null;
}

/** Preconnect to WebContainer's package CDN. */
export function getWebContainerPreconnect(): string {
  return 'https://unpkg.com';
}
