/**
 * Child processes get an allowlisted environment. Provider credentials (Anthropic, OpenAI,
 * Claude, Codex) are never passed, even when requested with --pass-env.
 */
const ALLOW = new Set([
  'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR', 'TMP', 'TEMP', 'LANG', 'LANGUAGE', 'TZ', 'TERM',
  'DISPLAY', 'WAYLAND_DISPLAY', 'XAUTHORITY', 'DBUS_SESSION_BUS_ADDRESS', 'CI',
  'PLAYWRIGHT_BROWSERS_PATH', 'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'SSL_CERT_DIR', '__CF_USER_TEXT_ENCODING',
  // Windows essentials
  'SystemRoot', 'SYSTEMROOT', 'windir', 'WINDIR', 'ComSpec', 'COMSPEC', 'PATHEXT', 'APPDATA', 'LOCALAPPDATA',
  'USERPROFILE', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramData', 'PROGRAMFILES', 'HOMEDRIVE', 'HOMEPATH',
  'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'OS',
]);
const ALLOW_PREFIXES = ['LC_', 'XDG_'];

/** Never forwarded, whatever the allowlist or --pass-env says. */
const PROVIDER_CREDENTIALS = /^(ANTHROPIC_|OPENAI_|CLAUDE_|CLAUDECODE|CODEX_|AZURE_OPENAI|GEMINI_|GOOGLE_API_KEY|AWS_BEARER_TOKEN_BEDROCK)/i;
/** Secret-looking names are dropped unless explicitly passed with --pass-env. */
const SECRET_LIKE = /(KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTH|COOKIE|SESSION|PRIVATE)/i;

export interface EnvReport {
  env: Record<string, string>;
  dropped: number;
}

export function isProviderCredential(name: string): boolean {
  return PROVIDER_CREDENTIALS.test(name);
}

export function buildChildEnv(
  source: NodeJS.ProcessEnv,
  extra: Record<string, string>,
  passEnv: readonly string[] = [],
): EnvReport {
  const env: Record<string, string> = {};
  let dropped = 0;
  const requested = new Set(passEnv);
  for (const [name, value] of Object.entries(source)) {
    if (value === undefined) continue;
    const allowed = ALLOW.has(name) || ALLOW_PREFIXES.some((prefix) => name.startsWith(prefix));
    const explicit = requested.has(name);
    if (isProviderCredential(name) || (!explicit && (!allowed || SECRET_LIKE.test(name)))) {
      dropped += 1;
      continue;
    }
    env[name] = value;
  }
  for (const [name, value] of Object.entries(extra)) env[name] = value;
  env.FORCE_COLOR = '0';
  return { env, dropped };
}
