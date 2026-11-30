import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  RunnerPaths,
  capLog,
  isAlive,
  readJob,
  tryLock,
  unlock,
  type ProcessState,
} from '../src/runner/rakit-run.js';

let tmp: string;
let paths: RunnerPaths;

// stat line with a nasty comm containing spaces and a paren; starttime is field 22
const stat = (start: string) =>
  `123 (we ird) name) S 1 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 ${start} 0 0`;

function fakeProc(pid: number, start: string, env?: string) {
  const d = path.join(tmp, 'proc', String(pid));
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, 'stat'), stat(start));

  if (env !== undefined) {
    fs.writeFileSync(path.join(d, 'environ'), env);
  }
}

const st = (extra: Partial<ProcessState> = {}): ProcessState => ({
  name: 'api',
  pid: 42,
  starttime: '999',
  startedAt: 1,
  ...extra,
});

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rakit-state-'));
  paths = new RunnerPaths(path.join(tmp, 'root'), path.join(tmp, 'proc'));
});

describe('isAlive', () => {
  it('accepts matching starttime and RAKIT_RUN tag', () => {
    fakeProc(42, '999', 'A=1\0RAKIT_RUN=api\0B=2\0');
    expect(isAlive(paths, st())).toBe(true);
  });

  it('rejects a pid whose starttime differs', () => {
    fakeProc(42, '1000', 'RAKIT_RUN=api\0');
    expect(isAlive(paths, st())).toBe(false);
  });

  it('rejects a pid without the tag', () => {
    fakeProc(42, '999', 'RAKIT_RUN=apix\0A=1\0');
    expect(isAlive(paths, st())).toBe(false);
  });

  it('rejects a pid that does not exist', () => {
    expect(isAlive(paths, st())).toBe(false);
  });
});

describe('job', () => {
  it('a job whose worker is dead reads as done', () => {
    fs.mkdirSync(path.join(tmp, 'root'), { recursive: true });
    fs.writeFileSync(
      paths.job,
      JSON.stringify({ id: 'j', action: 'up', names: [], state: 'running', workerPid: 7, workerStarttime: '5', startedAt: 1 }),
    );
    expect(readJob(paths)?.state).toBe('done');
    fakeProc(7, '5');
    expect(readJob(paths)?.state).toBe('running');
  });
});

describe('lock', () => {
  it('tryLock fails while a live owner holds it', () => {
    fs.mkdirSync(paths.lock, { recursive: true });
    fakeProc(8, '77');
    fs.writeFileSync(path.join(paths.lock, 'owner'), JSON.stringify({ pid: 8, starttime: '77' }));
    expect(tryLock(paths)).toBe(false);
  });

  it('tryLock takes over a lock whose owner is dead', () => {
    fs.mkdirSync(paths.lock, { recursive: true });
    fs.writeFileSync(path.join(paths.lock, 'owner'), JSON.stringify({ pid: 8, starttime: '77' }));
    fakeProc(process.pid, '55');
    expect(tryLock(paths)).toBe(true);
    expect(JSON.parse(fs.readFileSync(path.join(paths.lock, 'owner'), 'utf8'))).toEqual({ pid: process.pid, starttime: '55' });
    unlock(paths);
    expect(fs.existsSync(paths.lock)).toBe(false);
  });

  const ownerless = (ageSec: number) => {
    fs.mkdirSync(paths.lock, { recursive: true });
    fs.writeFileSync(path.join(paths.lock, 'junk'), 'x');

    const t = (Date.now() - ageSec * 1000) / 1000;

    fs.utimesSync(paths.lock, t, t);
  };

  it('tryLock treats a fresh lock without an owner file as held', () => {
    ownerless(0);
    fakeProc(process.pid, '55');
    expect(tryLock(paths)).toBe(false);
    expect(fs.existsSync(path.join(paths.lock, 'junk'))).toBe(true);
  });

  it('tryLock reaps a lock without an owner file once it is older than 10 s', () => {
    ownerless(20);
    fakeProc(process.pid, '55');
    expect(tryLock(paths)).toBe(true);
    expect(fs.existsSync(path.join(paths.lock, 'junk'))).toBe(false);
  });

  it('only one of two callers reaping the same stale lock gets it', () => {
    fs.mkdirSync(paths.lock, { recursive: true });
    fs.writeFileSync(path.join(paths.lock, 'owner'), JSON.stringify({ pid: 8, starttime: '77' }));
    fakeProc(process.pid, '55');
    expect(tryLock(paths)).toBe(true);
    expect(tryLock(paths)).toBe(false);
    expect(fs.readdirSync(paths.root).filter((f) => f.startsWith('lock.'))).toEqual([]);
  });
});

describe('capLog', () => {
  it('keeps the last half when the file exceeds maxBytes', () => {
    const f = path.join(tmp, 'x.log');
    fs.writeFileSync(f, 'a'.repeat(60) + 'b'.repeat(60));
    capLog(f, 100);
    expect(fs.readFileSync(f, 'utf8')).toBe('b'.repeat(50));
    capLog(path.join(tmp, 'missing.log'), 100);
  });
});
