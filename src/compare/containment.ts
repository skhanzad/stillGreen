import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { platform } from 'node:os';

/**
 * Network containment for mock replay. Removing a mock runs project code (tests, the app server,
 * Node helpers) that may now reach a real destination, and browser routing alone cannot contain
 * Node code. Every mock experiment therefore runs under an OS-level launcher that denies all
 * outbound network except loopback, and only after a probe proves it:
 *   - macOS: sandbox-exec with a profile that denies network-outbound except localhost;
 *   - Linux: a fresh user + network namespace (unshare) with only the loopback interface up.
 * Anything else, or a failed probe, refuses the experiment with the reason. Nothing falls back
 * to an uncontained run.
 */

export interface Containment {
  method: 'sandbox-exec' | 'unshare';
  prefix: string[];
  /** What was verified, for the report. */
  description: string;
}

export type ContainmentResult = { ok: true; containment: Containment } | { ok: false; reason: string };

export const SANDBOX_PROFILE = '(version 1)(allow default)(deny network-outbound)(allow network-outbound (remote ip "localhost:*"))(allow network-outbound (remote unix-socket))';

/** TEST-NET-1 (RFC 5737): reserved for documentation, never routed, so probing it contacts nobody. */
const PROBE_HOST = '192.0.2.1';

const PROBE = `
const net = require('node:net');
const done = (result) => { process.stdout.write(JSON.stringify(result)); process.exit(0); };
const external = (loopback) => {
  const started = Date.now();
  const socket = net.connect({ host: '${PROBE_HOST}', port: 9 });
  const timer = setTimeout(() => { socket.destroy(); done({ loopback, external: 'timeout' }); }, 4000);
  socket.on('connect', () => { clearTimeout(timer); socket.destroy(); done({ loopback, external: 'connected' }); });
  socket.on('error', (error) => { clearTimeout(timer); done({ loopback, external: error.code || 'error', ms: Date.now() - started }); });
};
const server = net.createServer((socket) => socket.end());
server.on('error', (error) => done({ loopback: 'listen:' + error.code }));
server.listen(0, '127.0.0.1', () => {
  const client = net.connect(server.address().port, '127.0.0.1');
  client.on('connect', () => { client.destroy(); server.close(); external(true); });
  client.on('error', (error) => { server.close(); external('connect:' + error.code); });
});
`;

interface ProbeResult {
  loopback?: true | string;
  external?: string;
  ms?: number;
}

function runProbe(prefix: string[]): Promise<{ result: ProbeResult | null; detail: string }> {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    const [command, ...args] = [...prefix, process.execPath, '-e', PROBE];
    let child;
    try {
      child = spawn(command!, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      resolve({ result: null, detail: (error as Error).message });
      return;
    }
    const timer = setTimeout(() => child.kill('SIGKILL'), 15_000);
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', (error) => {
      clearTimeout(timer);
      resolve({ result: null, detail: error.message });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      try {
        resolve({ result: JSON.parse(stdout) as ProbeResult, detail: stderr.trim() });
      } catch {
        resolve({ result: null, detail: `${command} exited ${code}${stderr.trim() ? `: ${stderr.trim().split('\n')[0]}` : ''}` });
      }
    });
  });
}

const DENIED = new Set(['EPERM', 'EACCES', 'ENETUNREACH', 'EHOSTUNREACH', 'EADDRNOTAVAIL']);

/** Find a launcher for this platform and prove it: loopback must work, outbound must be refused at once. */
export async function establishContainment(): Promise<ContainmentResult> {
  const os = platform();
  let candidate: Containment;
  if (os === 'darwin') {
    if (!existsSync('/usr/bin/sandbox-exec')) return { ok: false, reason: 'macOS sandbox-exec is not available, so outbound network cannot be denied for the replay.' };
    candidate = { method: 'sandbox-exec', prefix: ['/usr/bin/sandbox-exec', '-p', SANDBOX_PROFILE], description: 'macOS sandbox-exec profile: all outbound network denied except loopback' };
  } else if (os === 'linux') {
    const unshare = ['/usr/bin/unshare', '/bin/unshare'].find((path) => existsSync(path));
    if (!unshare) return { ok: false, reason: 'unshare (util-linux) is not available, so a network namespace cannot be created for the replay.' };
    candidate = {
      method: 'unshare',
      prefix: [unshare, '--user', '--map-root-user', '--net', '--', '/bin/sh', '-c', 'ip link set lo up 2>/dev/null || ifconfig lo up 2>/dev/null || true; exec "$@"', 'pw-audit-contained'],
      description: 'Linux user and network namespace (unshare): only the loopback interface exists',
    };
  } else {
    return { ok: false, reason: `No supported network containment on ${os}. Mock replay needs macOS sandbox-exec or Linux unshare.` };
  }
  const { result, detail } = await runProbe(candidate.prefix);
  if (!result) return { ok: false, reason: `The ${candidate.method} launcher could not run (${detail || 'no output'}); this environment may already be sandboxed. Run outside the agent or CI sandbox, or in a disposable VM or container with no network.` };
  if (result.loopback !== true) {
    return { ok: false, reason: `Inside ${candidate.method}, loopback networking does not work (${result.loopback ?? 'unknown'}), so the app and browser cannot run there.` };
  }
  if (!result.external || !DENIED.has(result.external) || (result.ms ?? 0) > 2000) {
    return { ok: false, reason: `The ${candidate.method} launcher did not deny outbound network (a probe to the reserved address ${PROBE_HOST} ended with ${result.external ?? 'no result'}), so removal could reach real destinations.` };
  }
  return { ok: true, containment: { ...candidate, description: `${candidate.description}; verified: loopback works and an outbound connection was refused (${result.external}).` } };
}
