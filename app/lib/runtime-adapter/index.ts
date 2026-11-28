import type { Runtime } from './types';
import { createWebContainerRuntime } from './webcontainer';
import { webcontainer } from '~/lib/webcontainer';

export type * from './types';

// During SSR `webcontainer` never resolves, so neither does `runtime`.
export const runtime: Promise<Runtime> = import.meta.hot?.data.runtime ?? webcontainer.then(createWebContainerRuntime);

if (import.meta.hot) {
  import.meta.hot.data.runtime = runtime;
}
