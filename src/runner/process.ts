import { execFileSync, spawn } from 'node:child_process';
import { closeSync, openSync } from 'node:fs';
import { onExitSync } from './cleanup.ts';

/**
 * Process supervision: every child runs in its own process group, its descendants are tracked
 * while it runs (browsers and web servers may detach), and the whole tree is terminated on
 * timeout, cancellation, or when the child exits leaving stragglers behind.
 */
export interface RunOutcome {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  cancelled: boolean;
  durationMs: number;
}

export interface RunOptions {
  cwd: string;
  env: Record<string, string>;
  timeoutMs: number;
  logFile: string;
  signal?: AbortSignal;
}

interface ProcessInfo {
  pid: number;
  ppid: number;
  command: string;
}

const IS_WINDOWS = process.platform === 'win32';
const active = new Set<() => Promise<void>>();

function snapshot(): ProcessInfo[] {
  if (IS_WINDOWS) return [];
  try {
    // A minimal environment: `ps` needs no credentials from ours.
    const env = { PATH: process.env.PATH ?? '/usr/bin:/bin', LC_ALL: 'C' };
    const output = execFileSync('ps', ['-A', '-o', 'pid=,ppid=,comm='], { encoding: 'utf8', env, maxBuffer: 16 * 1024 * 1024 });
    return output.split('\n').flatMap((line) => {
      const match = line.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/);
      return match ? [{ pid: Number(match[1]), ppid: Number(match[2]), command: match[3] ?? '' }] : [];
    });
  } catch {
    return [];
  }
}

function descendants(rootPid: number, processes: ProcessInfo[]): ProcessInfo[] {
  const children = new Map<number, ProcessInfo[]>();
  for (const info of processes) {
    const list = children.get(info.ppid) ?? [];
    list.push(info);
    children.set(info.ppid, list);
  }
  const out: ProcessInfo[] = [];
  const queue = [rootPid];
  while (queue.length > 0) {
    const pid = queue.shift()!;
    for (const child of children.get(pid) ?? []) {
      out.push(child);
      queue.push(child.pid);
    }
  }
  return out;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function signalAll(pids: Iterable<number>, signal: NodeJS.Signals): void {
  for (const pid of pids) {
    try {
      process.kill(pid, signal);
    } catch {
      // already gone
    }
  }
}

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Terminate a tracked tree: SIGTERM, a short grace period, then SIGKILL for anything left. */
async function terminate(rootPid: number, tracked: Map<number, string>): Promise<void> {
  if (IS_WINDOWS) {
    try {
      execFileSync('taskkill', ['/pid', String(rootPid), '/T', '/F'], { stdio: 'ignore' });
    } catch {
      // nothing to kill
    }
    return;
  }
  const current = snapshot();
  for (const info of descendants(rootPid, current)) tracked.set(info.pid, info.command);
  const stillOurs = () => {
    const now = new Map(snapshot().map((info) => [info.pid, info.command]));
    return [...tracked].filter(([pid, command]) => now.get(pid) === command).map(([pid]) => pid);
  };
  try {
    process.kill(-rootPid, 'SIGTERM');
  } catch {
    // group already gone
  }
  signalAll(stillOurs(), 'SIGTERM');
  for (let waited = 0; waited < 3000; waited += 100) {
    if (!alive(rootPid) && stillOurs().length === 0) return;
    await delay(100);
  }
  try {
    process.kill(-rootPid, 'SIGKILL');
  } catch {
    // group already gone
  }
  signalAll(stillOurs(), 'SIGKILL');
}

/** Run a command (no shell), stream output to a log file, and enforce a wall-clock timeout. */
export function runSupervised(command: string, args: string[], options: RunOptions): Promise<RunOutcome> {
  const started = Date.now();
  const fd = openSync(options.logFile, 'a');
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ['ignore', fd, fd],
      detached: !IS_WINDOWS,
      shell: false,
      windowsHide: true,
    });
    const tracked = new Map<number, string>();
    let timedOut = false;
    let cancelled = false;
    let settled = false;
    let killing: Promise<void> | null = null;

    const poll = setInterval(() => {
      if (child.pid) for (const info of descendants(child.pid, snapshot())) tracked.set(info.pid, info.command);
    }, 1000);
    const kill = () => {
      if (!killing && child.pid) killing = terminate(child.pid, tracked);
      return killing ?? Promise.resolve();
    };
    const timer = setTimeout(() => {
      timedOut = true;
      void kill();
    }, options.timeoutMs);
    const onAbort = () => {
      cancelled = true;
      void kill();
    };
    options.signal?.addEventListener('abort', onAbort, { once: true });
    active.add(kill);
    // If pw-audit exits abruptly (second Ctrl-C, uncaught error), kill the whole tree synchronously.
    const forgetExitHook = onExitSync(() => {
      if (!child.pid || IS_WINDOWS) return;
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        // group already gone
      }
      const now = new Map(snapshot().map((info) => [info.pid, info.command]));
      signalAll([...tracked].filter(([pid, command]) => now.get(pid) === command).map(([pid]) => pid), 'SIGKILL');
    });

    const finish = async (exitCode: number | null, signal: NodeJS.Signals | null) => {
      if (settled) return;
      settled = true;
      clearInterval(poll);
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      // Sweep stragglers that outlived the child (detached browsers or web servers).
      if (child.pid) await (killing ?? terminate(child.pid, tracked));
      active.delete(kill);
      forgetExitHook();
      closeSync(fd);
      resolve({ exitCode, signal, timedOut, cancelled, durationMs: Date.now() - started });
    };
    child.on('error', () => void finish(null, null));
    child.on('exit', (code, signal) => void finish(code, signal));
    if (options.signal?.aborted) onAbort();
  });
}

/** Kill every supervised tree (used by SIGINT/SIGTERM handlers). */
export async function terminateAll(): Promise<void> {
  await Promise.all([...active].map((kill) => kill()));
}
