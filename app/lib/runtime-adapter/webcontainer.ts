import type { WebContainer } from '@webcontainer/api';
import type { Runtime } from './types';

export function createWebContainerRuntime(wc: WebContainer): Runtime {
  return {
    kind: 'webcontainer',
    get workdir() {
      return wc.workdir;
    },
    fs: wc.fs,
    spawn: (command, args = [], options) => (options ? wc.spawn(command, args, options) : wc.spawn(command, args)),
    spawnShell: (options) => wc.spawn('/bin/jsh', ['--osc'], options ?? {}),
    exec: (command) => wc.spawn('/bin/jsh', ['-c', command]),
    watchPaths: (options, callback) => wc.internal.watchPaths(options, callback),
    on: ((event: 'port' | 'server-ready' | 'run-status', listener: (...args: any[]) => void) =>
      event === 'run-status' ? () => undefined : wc.on(event as 'port', listener)) as Runtime['on'],
  };
}
