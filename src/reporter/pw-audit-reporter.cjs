'use strict';
// Playwright reporter used by pw-audit trials. It runs inside the Playwright process of the
// disposable copy and writes one JSON document. Plain CommonJS on purpose: it must load in any
// project, whatever its module system. Paths are made relative to the copy root.
const fs = require('node:fs');
const path = require('node:path');

const MAX_MESSAGE = 4000;

function rel(rootDir, file) {
  if (!file) return null;
  const relative = path.relative(rootDir, file);
  return relative.split(path.sep).join('/');
}

function strip(text) {
  // eslint-disable-next-line no-control-regex
  return String(text || '').replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '').slice(0, MAX_MESSAGE);
}

function describeTitles(test) {
  const titles = [];
  for (let suite = test.parent; suite && suite.type === 'describe'; suite = suite.parent) titles.unshift(suite.title);
  return [...titles, test.title];
}

class PwAuditReporter {
  constructor(options = {}) {
    this.outputFile = options.outputFile;
    // Playwright reports real paths (e.g. /private/var on macOS), so compare against the real root.
    this.rootDir = fs.realpathSync(options.rootDir || process.cwd());
    this.doc = { playwrightVersion: null, status: null, listed: [], results: [], errors: [] };
    this.steps = new Map();
  }

  printsToStdio() {
    return false;
  }

  onBegin(config, suite) {
    this.doc.playwrightVersion = config.version;
    this.doc.listed = suite.allTests().map((test) => ({
      id: test.id,
      title: test.title,
      titlePath: describeTitles(test),
      file: rel(this.rootDir, test.location.file),
      line: test.location.line,
      column: test.location.column,
      project: test.parent.project() ? test.parent.project().name : '',
      expectedStatus: test.expectedStatus,
    }));
  }

  onStepEnd(test, result, step) {
    const key = `${test.id}#${result.retry}`;
    const list = this.steps.get(key) || [];
    list.push({
      title: strip(step.title).slice(0, 200),
      category: step.category,
      startMs: step.startTime.getTime() - result.startTime.getTime(),
      durationMs: step.duration,
      file: step.location ? rel(this.rootDir, step.location.file) : null,
      line: step.location ? step.location.line : null,
      error: Boolean(step.error),
    });
    this.steps.set(key, list);
  }

  onTestEnd(test, result) {
    const steps = (this.steps.get(`${test.id}#${result.retry}`) || []).sort((a, b) => a.startMs - b.startMs);
    this.doc.results.push({
      testId: test.id,
      title: test.title,
      titlePath: describeTitles(test),
      file: rel(this.rootDir, test.location.file),
      line: test.location.line,
      project: test.parent.project() ? test.parent.project().name : '',
      expectedStatus: test.expectedStatus,
      status: result.status,
      retry: result.retry,
      durationMs: result.duration,
      startTime: result.startTime.toISOString(),
      errors: result.errors.map((error) => ({
        message: strip(error.message || error.value || ''),
        file: error.location ? rel(this.rootDir, error.location.file) : null,
        line: error.location ? error.location.line : null,
        column: error.location ? error.location.column : null,
      })),
      attachments: result.attachments
        .filter((attachment) => attachment.path)
        .map((attachment) => ({ name: attachment.name, contentType: attachment.contentType, path: attachment.path })),
      stdout: result.stdout.map((chunk) => strip(typeof chunk === 'string' ? chunk : chunk.toString('utf8'))),
      steps,
    });
  }

  onError(error) {
    this.doc.errors.push({
      message: strip(error.message || error.value || ''),
      file: error.location ? rel(this.rootDir, error.location.file) : null,
      line: error.location ? error.location.line : null,
    });
  }

  onEnd(result) {
    this.doc.status = result.status;
    if (!this.outputFile) return;
    fs.mkdirSync(path.dirname(this.outputFile), { recursive: true });
    const tmp = `${this.outputFile}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.doc));
    fs.renameSync(tmp, this.outputFile);
  }
}

module.exports = PwAuditReporter;
