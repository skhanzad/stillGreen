import { AuditError } from '../errors.ts';

/** Hosts a mock replay may reach. Anything else is refused at parse time and blocked at run time. */
export const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

/**
 * Validate one --mock-origin value: `self` (the runner's own PW_AUDIT_PORT service) or an
 * explicit `http(s)://<loopback host>:<port>` origin with no credentials, path, query or fragment.
 */
export function parseMockOrigin(value: string): string {
  if (value === 'self') return 'self';
  const invalid = (why: string) => new AuditError('invalid-option', `--mock-origin "${value}": ${why}. Use "self" or an origin such as http://127.0.0.1:4173.`);
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw invalid('not a URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw invalid('only http and https origins are allowed');
  if (url.username || url.password) throw invalid('credentials are not allowed');
  if (url.pathname !== '/' || url.search || url.hash || /[?#]/.test(value) || /^[a-z]+:\/\/[^/]+\/./i.test(value)) throw invalid('give an origin only (scheme, host and port), without a path');
  if (!LOOPBACK_HOSTS.has(url.hostname)) throw invalid('the host must be a loopback address (127.0.0.1, localhost or [::1]); replay never reaches other machines');
  if (!url.port) throw invalid('an explicit port is required');
  return url.origin;
}

export function isAllowedOrigin(origin: string, allowed: string[], selfPort: number | null): boolean {
  if (allowed.includes(origin)) return true;
  if (selfPort !== null && allowed.includes('self')) {
    return origin === `http://127.0.0.1:${selfPort}` || origin === `http://localhost:${selfPort}`;
  }
  return false;
}
