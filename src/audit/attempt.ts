import { existsSync, readFileSync } from 'node:fs';
import { relative } from 'node:path';
import { HIT_MARKER, NOOP_MARKER } from '../analysis/rewrite.ts';
import { browserProblem, type PlaywrightRun, type ReportedResult, type ReportedStep } from '../runner/playwright.ts';
import type { Attempt, AttemptFailure, Phase, TimelineEvent } from '../types.ts';
import { clean, toPosix } from '../util/text.ts';

export interface ExpectedTest {
  file: string;
  line: number;
  project: string;
}

const MESSAGE_MAX = 1200;

function logTail(logFile: string): string {
  if (!existsSync(logFile)) return '';
  const lines = readFileSync(logFile, 'utf8').trim().split('\n');
  return lines.slice(-6).join(' | ');
}

/** The video starts when the page is created; align timeline events to it. */
function videoOrigin(steps: ReportedStep[]): number {
  const create = steps.find((step) => step.category === 'pw:api' && /^(Create page|browserContext\.newPage)/.test(step.title));
  return create ? create.startMs + create.durationMs : 0;
}

/** The reporter JSON is written by the project's own Playwright process: accept only real line numbers. */
function lineNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : null;
}

const finite = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) ? value : 0);

export function buildTimeline(result: ReportedResult, testFile: string): TimelineEvent[] {
  const origin = videoOrigin(result.steps);
  return result.steps
    .filter((step) => step.file === testFile && lineNumber(step.line) !== null && ['pw:api', 'expect', 'test.step'].includes(step.category))
    .slice(0, 200)
    .map((step) => ({
      title: clean(String(step.title), 120),
      category: step.category,
      line: lineNumber(step.line),
      atMs: Math.max(0, Math.round(finite(step.startMs) - finite(origin))),
      durationMs: Math.max(0, Math.round(finite(step.durationMs))),
      failed: step.error === true,
    }));
}

function markers(stdout: string[], marker: string): string[] {
  const found = new Set<string>();
  const pattern = new RegExp(`${marker}:([A-Za-z0-9_-]+)`, 'g');
  for (const chunk of stdout) for (const match of chunk.matchAll(pattern)) if (match[1]) found.add(match[1]);
  return [...found];
}

function failureOf(result: ReportedResult, testFile: string): AttemptFailure | null {
  const error = result.errors.find((candidate) => candidate.file === testFile && lineNumber(candidate.line) !== null) ?? result.errors[0];
  if (!error) return null;
  return {
    message: clean(String(error.message), MESSAGE_MAX),
    line: error.file === testFile ? lineNumber(error.line) : null,
    column: error.file === testFile ? lineNumber(error.column) : null,
    inTestFile: error.file === testFile,
  };
}

export interface InterpretInput {
  run: PlaywrightRun;
  phase: Phase;
  attempt: number;
  expected: ExpectedTest;
  runDir: string;
  evidenceDir: string;
  logFile: string;
  noopCandidate: string | null;
}

/** Turn one raw Playwright run into an Attempt record with evidence paths relative to the run dir. */
export function interpretRun(input: InterpretInput): Attempt {
  const { run, expected } = input;
  const relPath = (path: string) => toPosix(relative(input.runDir, path));
  const attempt: Attempt = {
    phase: input.phase,
    attempt: input.attempt,
    status: 'infra_error',
    durationMs: run.outcome.durationMs,
    exitCode: run.outcome.exitCode,
    executedCandidates: [],
    reachedNoop: null,
    failure: null,
    infraError: null,
    evidence: { dir: relPath(input.evidenceDir), log: relPath(input.logFile), video: null, trace: null, screenshot: null },
    timeline: [],
  };
  if (run.outcome.timedOut) {
    attempt.status = 'run_timeout';
    attempt.infraError = 'The run exceeded its time limit; pw-audit terminated the process tree.';
    return attempt;
  }
  if (run.outcome.cancelled) {
    attempt.status = 'interrupted';
    attempt.infraError = 'The audit was cancelled during this run.';
    return attempt;
  }
  const doc = run.doc;
  if (!doc) {
    attempt.infraError = clean(`Playwright produced no report (exit ${run.outcome.exitCode}). ${logTail(input.logFile)}`, MESSAGE_MAX);
    return attempt;
  }
  const matching = doc.results.filter((result) => result.file === expected.file && result.line === expected.line && result.project === expected.project);
  const result = matching[matching.length - 1];
  if (!result) {
    const globalError = doc.errors[0]?.message;
    if (globalError) {
      attempt.infraError = clean(globalError, MESSAGE_MAX);
      return attempt;
    }
    attempt.status = 'unmatched';
    attempt.infraError = `The expected test (${expected.file}:${expected.line} [${expected.project}]) did not run.`;
    return attempt;
  }
  if (doc.results.length !== 1 || matching.length !== 1) {
    attempt.status = 'unmatched';
    attempt.infraError = `Test identity check failed: ${doc.results.length} results for one selected test.`;
    return attempt;
  }
  attempt.status = result.status;
  attempt.durationMs = result.durationMs;
  attempt.executedCandidates = markers(result.stdout, HIT_MARKER);
  if (input.noopCandidate) attempt.reachedNoop = markers(result.stdout, NOOP_MARKER).includes(input.noopCandidate);
  attempt.failure = result.status === 'passed' || result.status === 'skipped' ? null : failureOf(result, expected.file);
  for (const attachment of result.attachments) {
    if (attachment.name === 'video' && !attempt.evidence.video) attempt.evidence.video = relPath(attachment.path);
    if (attachment.name === 'trace' && !attempt.evidence.trace) attempt.evidence.trace = relPath(attachment.path);
    if (attachment.name === 'screenshot' && attachment.contentType === 'image/png') attempt.evidence.screenshot = relPath(attachment.path);
  }
  attempt.timeline = buildTimeline(result, expected.file);
  const problem = attempt.failure ? browserProblem(attempt.failure.message) : null;
  if (problem === 'missing') {
    attempt.status = 'infra_error';
    attempt.infraError = 'browser-missing: The Playwright browser is not installed. Run "npx playwright install chromium" in the project.';
  } else if (problem === 'launch-failed') {
    attempt.status = 'infra_error';
    attempt.infraError = `browser-launch-failed: The browser is installed but exited while starting. Agent sandboxes commonly cause this (for example, Codex workspace-write on macOS blocks Chromium's Mach ports): approve running this one command outside the sandbox, or run it in a normal terminal. Log: ${attempt.evidence.log}`;
  }
  return attempt;
}
