import { WebContainer } from '@webcontainer/api';
import { WORK_DIR_NAME } from '~/utils/constants';
import { reportPreviewError } from '~/utils/previewErrors';

interface WebContainerContext {
  loaded: boolean;
}

export const webcontainerContext: WebContainerContext = import.meta.hot?.data.webcontainerContext ?? {
  loaded: false,
};

if (import.meta.hot) {
  import.meta.hot.data.webcontainerContext = webcontainerContext;
}

let booting: Promise<WebContainer> | undefined = import.meta.hot?.data.webcontainer;

/**
 * Boots the page's single WebContainer on first call. Lazy, so Remote projects never start one.
 * Never resolves during SSR.
 */
export function bootWebContainer(): Promise<WebContainer> {
  if (import.meta.env.SSR) {
    return new Promise(() => undefined);
  }

  booting ??= Promise.resolve()
    .then(() => {
      return WebContainer.boot({
        coep: 'credentialless',
        workdirName: WORK_DIR_NAME,
        forwardPreviewErrors: true, // Enable error forwarding from iframes
      });
    })
    .then(async (webcontainer) => {
      webcontainerContext.loaded = true;

      const response = await fetch('/inspector-script.js');
      const inspectorScript = await response.text();
      await webcontainer.setPreviewScript(inspectorScript);

      // Listen for preview errors
      webcontainer.on('preview-message', (message) => {
        console.log('WebContainer preview message:', message);

        if (message.type === 'PREVIEW_UNCAUGHT_EXCEPTION' || message.type === 'PREVIEW_UNHANDLED_REJECTION') {
          void reportPreviewError({ ...message, message: 'message' in message ? message.message : undefined });
        }
      });

      return webcontainer;
    });

  if (import.meta.hot) {
    import.meta.hot.data.webcontainer = booting;
  }

  return booting;
}
