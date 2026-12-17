#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { auditCommand, DEFAULT_OUTPUT_DIR } from './commands/audit.ts';
import { initCommand, type Agent } from './commands/init.ts';
import { reportCommand } from './commands/report.ts';
import { scanCommand } from './commands/scan.ts';
import { AuditError, describeError, isAuditError } from './errors.ts';
import { EXIT } from './types.ts';
import { TOOL_VERSION } from './version.ts';

const HELP = `pw-audit ${TOOL_VERSION}: does a passing Playwright test still pass without its browser-side patch?

Usage:
  pw-audit scan <spec...> [--json]
  pw-audit audit <spec...> [options]
  pw-audit report [--open] [--output-dir <dir>] [--json]
  pw-audit init --agent claude|codex|both [--write]

audit options:
  --project <name>         Playwright project (required when tests run in several projects)
  --grep <text>            only tests whose title contains <text> (literal, not a regex)
  --config <file>          Playwright config (default: playwright.config.* in the cwd)
  --run-timeout <seconds>  limit for one Playwright run (default 120)
  --budget <seconds>       limit for the whole audit (default 900)
  --max-candidates <n>     replay at most n candidates; the rest are reported as omitted (default 10)
  --output-dir <dir>       evidence and summaries (default ${DEFAULT_OUTPUT_DIR})
  --pass-env <NAME>        forward one extra environment variable to Playwright (repeatable)
  --json                   print exactly one JSON summary on stdout (progress goes to stderr)
  --quiet                  no progress on stderr

Exit codes: 0 clean · 1 confirmed unapproved dependency · 2 configuration/execution error · 3 incomplete or inconclusive
Runs only locally. Uses the project's own Playwright. Never downloads packages or calls model APIs.`;

function positiveInt(value: string | undefined, name: string, fallback: number): number {
  if (value === undefined) return fallback;
  if (!/^\d+$/.test(value) || Number(value) <= 0) throw new AuditError('invalid-option', `--${name} must be a positive integer (got "${value}").`);
  return Number(value);
}

function nonNegativeInt(value: string | undefined, name: string, fallback: number): number {
  if (value === undefined) return fallback;
  if (!/^\d+$/.test(value)) throw new AuditError('invalid-option', `--${name} must be a non-negative integer (got "${value}").`);
  return Number(value);
}

async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  if (!command || command === '--help' || command === '-h' || command === 'help') {
    process.stdout.write(`${HELP}\n`);
    return command ? EXIT.clean : EXIT.error;
  }
  if (command === '--version' || command === '-v') {
    process.stdout.write(`${TOOL_VERSION}\n`);
    return EXIT.clean;
  }
  const { values, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    strict: true,
    options: {
      json: { type: 'boolean', default: false },
      quiet: { type: 'boolean', default: false },
      project: { type: 'string' },
      grep: { type: 'string' },
      config: { type: 'string' },
      'run-timeout': { type: 'string' },
      budget: { type: 'string' },
      'max-candidates': { type: 'string' },
      'output-dir': { type: 'string' },
      'pass-env': { type: 'string', multiple: true },
      open: { type: 'boolean', default: false },
      agent: { type: 'string' },
      write: { type: 'boolean', default: false },
    },
  });
  const outputDir = values['output-dir'] ?? DEFAULT_OUTPUT_DIR;
  switch (command) {
    case 'scan':
      return scanCommand(positionals, values.json);
    case 'audit':
      return auditCommand({
        targets: positionals,
        project: values.project ?? null,
        grep: values.grep ?? null,
        config: values.config ?? null,
        runTimeoutSec: positiveInt(values['run-timeout'], 'run-timeout', 120),
        budgetSec: positiveInt(values.budget, 'budget', 900),
        maxCandidates: nonNegativeInt(values['max-candidates'], 'max-candidates', 10),
        outputDir,
        passEnv: values['pass-env'] ?? [],
        json: values.json,
        quiet: values.quiet,
      });
    case 'report':
      return reportCommand(outputDir, values.open, values.json);
    case 'init': {
      const agent = values.agent;
      if (agent !== 'claude' && agent !== 'codex' && agent !== 'both') {
        throw new AuditError('invalid-option', '--agent must be claude, codex or both.');
      }
      return initCommand(agent as Agent, values.write);
    }
    default:
      throw new AuditError('unknown-command', `Unknown command "${command}". Run "pw-audit --help".`);
  }
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    const code = isAuditError(error) ? error.code : error instanceof TypeError && 'code' in error ? String((error as { code: unknown }).code) : 'internal-error';
    process.stderr.write(`pw-audit: ${describeError(error)}${code === 'internal-error' ? '' : ` [${code}]`}\n`);
    process.exitCode = isAuditError(error) ? error.exitCode : EXIT.error;
  },
);
