import { cleanStackTrace } from '~/utils/stacktrace';

export interface PreviewError {
  type: 'PREVIEW_UNCAUGHT_EXCEPTION' | 'PREVIEW_UNHANDLED_REJECTION';
  message?: string;
  stack?: string;
  pathname: string;
  search: string;
  hash: string;
  port: number;
}

/** Shows an uncaught error from the preview as an alert the user can send to the AI (both runtimes). */
export async function reportPreviewError(error: PreviewError) {
  const { workbenchStore } = await import('~/lib/stores/workbench');
  const isPromise = error.type === 'PREVIEW_UNHANDLED_REJECTION';

  workbenchStore.actionAlert.set({
    type: 'preview',
    title: isPromise ? 'Unhandled Promise Rejection' : 'Uncaught Exception',
    description: error.message ?? 'Unknown error',
    content: `Error occurred at ${error.pathname}${error.search}${error.hash}\nPort: ${error.port}\n\nStack trace:\n${cleanStackTrace(error.stack || '')}`,
    source: 'preview',
  });
}
