import { createHash } from 'node:crypto';
import { homedir } from 'node:os';

/** Truncate to a bounded length so summaries handed to agents stay small. */
export function bound(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(0, max - 1))}…`;
}

const SECRET_PATTERNS: RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{16,}/g, // OpenAI / Anthropic style keys
  /\bsk-ant-[A-Za-z0-9_-]{10,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g, // GitHub tokens
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g, // Slack
  /\bAKIA[0-9A-Z]{16}\b/g, // AWS access key id
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, // JWT
  /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{12,}/gi,
  /((?:api[_-]?key|token|secret|password|passwd|authorization)\s*[:=]\s*)(['"]?)[^\s'",;]{6,}\2/gi,
];

/** Remove secret-looking material and the user's home directory from text bound for agents/reports. */
export function redact(text: string): string {
  let out = text;
  for (const pattern of SECRET_PATTERNS) {
    out = out.replace(pattern, (match: string, prefix?: string) =>
      typeof prefix === 'string' && /[:=]\s*$/.test(prefix) ? `${prefix}[REDACTED]` : '[REDACTED]',
    );
  }
  const home = homedir();
  if (home && home.length > 1) out = out.split(home).join('~');
  return out;
}

export function clean(text: string, max: number): string {
  return bound(redact(stripAnsi(text)), max);
}

export function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '');
}

export function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/** Escape a literal string for use inside a RegExp source. */
export function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
}

export function toPosix(path: string): string {
  return path.split('\\').join('/');
}

export function slug(text: string, max = 40): string {
  const value = text
    .toLowerCase()
    .replace(/\.(spec|test)\.[cm]?[jt]sx?$/, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return (value || 'item').slice(0, max);
}
