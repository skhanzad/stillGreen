import { existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Last-resort cleanup. Synchronous tasks registered here run on any process exit, including
 * `process.exit()` after a second Ctrl-C, so temporary copies and process groups are not left behind.
 * (SIGKILL cannot be handled: see the orphan watchdog in the wrapper config and sweepStaleWorkspaces.)
 */
const tasks = new Set<() => void>();
let installed = false;

export function onExitSync(task: () => void): () => void {
  if (!installed) {
    installed = true;
    process.on('exit', () => {
      for (const run of [...tasks]) {
        try {
          run();
        } catch {
          // keep going: every task gets its chance
        }
      }
    });
  }
  tasks.add(task);
  return () => {
    tasks.delete(task);
  };
}

const OWNER_FILE = 'pw-audit-owner.json';
const WORKSPACE_PREFIX = 'pw-audit-';
const STALE_AFTER_MS = 10 * 60 * 1000;

/** Mark a temporary workspace with the PID that owns it. */
export function claimWorkspace(dir: string): void {
  writeFileSync(join(dir, OWNER_FILE), JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }));
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Remove workspaces left by pw-audit processes that no longer exist (e.g. killed with SIGKILL). */
export function sweepStaleWorkspaces(root: string = tmpdir()): number {
  let removed = 0;
  let entries: string[];
  try {
    entries = readdirSync(root);
  } catch {
    return 0;
  }
  for (const name of entries) {
    if (!name.startsWith(WORKSPACE_PREFIX)) continue;
    const dir = join(root, name);
    const ownerFile = join(dir, OWNER_FILE);
    try {
      if (!existsSync(ownerFile)) continue; // not ours, or still being created
      const owner = JSON.parse(readFileSync(ownerFile, 'utf8')) as { pid?: unknown };
      const pid = typeof owner.pid === 'number' ? owner.pid : 0;
      if (pid === process.pid || (pid > 0 && alive(pid))) continue;
      if (Date.now() - statSync(ownerFile).mtimeMs < STALE_AFTER_MS && pid <= 0) continue;
      rmSync(dir, { recursive: true, force: true, maxRetries: 2 });
      removed += 1;
    } catch {
      // unreadable or racing with another sweeper: leave it
    }
  }
  return removed;
}
