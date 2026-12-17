#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { auditCommand, DEFAULT_OUTPUT_DIR } from './commands/audit.ts';
import { compareCommand } from './commands/compare.ts';
import { parseMockOrigin } from './compare/origins.ts';
import { compareRuntime } from './compare/runtime.ts';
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
  pw-audit compare <path...> --base <ref> [compare options]
  pw-audit report [--compare] [--open] [--output-dir <dir>] [--json]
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

compare options (also --project, --grep, --config, --run-timeout, --budget, --output-dir, --pass-env, --json, --quiet):
  --base <ref>             required: the commit, branch or tag to compare against (never fetched)
  --head <ref>             a commit to compare (default: the working tree, staged, unstaged and untracked files)
  --merge-base             compare against merge-base(base, head), as a pull request does
  --static                 read files only: no test, config or project code runs; the app is not verified
  --strict                 unapproved high-priority static findings also block (exit 1)
  --max-tests <n>          verify at most n tests in A/B/C; the rest are reported as omitted (default 20)
  --test-support <path>    extra test helper/fixture/data path owned by the tests (repeatable)
  --replay-mocks           also remove each supported network mock and replay against a local service
  --mock-origin <origin>   allowed loopback destination for --replay-mocks, or "self" (repeatable)
  --max-candidates <n>     replay at most n mocks (default 10)
  --approvals base|head    which revision's approvals to trust (default base)

Exit codes: 0 clean · 1 confirmed unapproved dependency or blocking compare result · 2 configuration/execution error · 3 incomplete or inconclusive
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
      base: { type: 'string' },
      head: { type: 'string' },
      'merge-base': { type: 'boolean', default: false },
      static: { type: 'boolean', default: false },
      strict: { type: 'boolean', default: false },
      'max-tests': { type: 'string' },
      'test-support': { type: 'string', multiple: true },
      'replay-mocks': { type: 'boolean', default: false },
      'mock-origin': { type: 'string', multiple: true },
      approvals: { type: 'string' },
      compare: { type: 'boolean', default: false },
    },
  });
  const given = (name: string) => rest.some((arg) => arg === `--${name}` || arg.startsWith(`--${name}=`));
  const COMPARE_ONLY = ['base', 'head', 'merge-base', 'static', 'strict', 'max-tests', 'test-support', 'replay-mocks', 'mock-origin', 'approvals'];
  if (command !== 'compare') {
    const misplaced = COMPARE_ONLY.find(given);
    if (misplaced) throw new AuditError('invalid-option', `--${misplaced} only applies to "pw-audit compare".`);
  }
  if (command !== 'report' && given('compare')) throw new AuditError('invalid-option', '--compare only applies to "pw-audit report" (to show the latest compare report).');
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
    case 'compare': {
      for (const flag of ['open', 'agent', 'write']) {
        if (given(flag)) throw new AuditError('invalid-option', `--${flag} does not apply to "pw-audit compare".`);
      }
      if (values.base === undefined) {
        throw new AuditError('missing-base', 'pw-audit compare needs --base <ref>, e.g. --base origin/main (fetch it yourself first: pw-audit never fetches).');
      }
      if (values.static) {
        const runtimeOnly = ['replay-mocks', 'mock-origin', 'max-tests', 'max-candidates', 'run-timeout', 'budget', 'pass-env'].find(given);
        if (runtimeOnly) throw new AuditError('invalid-option', `--static never runs tests, so --${runtimeOnly} does not apply.`);
      }
      const origins = (values['mock-origin'] ?? []).map(parseMockOrigin);
      if (values['replay-mocks'] && origins.length === 0) {
        throw new AuditError('invalid-option', '--replay-mocks needs at least one --mock-origin (a loopback origin such as http://127.0.0.1:4173, or "self").');
      }
      if (!values['replay-mocks'] && origins.length > 0) throw new AuditError('invalid-option', '--mock-origin only applies with --replay-mocks.');
      const approvals = values.approvals ?? 'base';
      if (approvals !== 'base' && approvals !== 'head') throw new AuditError('invalid-option', '--approvals must be base or head.');
      return compareCommand({
        targets: positionals,
        base: values.base,
        head: values.head ?? null,
        mergeBase: values['merge-base'],
        staticOnly: values.static,
        strict: values.strict,
        project: values.project ?? null,
        grep: values.grep ?? null,
        config: values.config ?? null,
        testSupport: values['test-support'] ?? [],
        approvalsFrom: approvals,
        replayMocks: values['replay-mocks'],
        mockOrigins: origins,
        runTimeoutMs: positiveInt(values['run-timeout'], 'run-timeout', 120) * 1000,
        budgetMs: positiveInt(values.budget, 'budget', 1800) * 1000,
        maxTests: positiveInt(values['max-tests'], 'max-tests', 20),
        maxCandidates: nonNegativeInt(values['max-candidates'], 'max-candidates', 10),
        outputDir,
        passEnv: values['pass-env'] ?? [],
        json: values.json,
        quiet: values.quiet,
      }, values.static ? null : compareRuntime);
    }
    case 'report':
      return reportCommand(outputDir, values.open, values.json, values.compare);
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
