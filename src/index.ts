/** Programmatic API. The CLI (pw-audit) is the supported interface; this surface may change before 1.0. */
export { scanFile, scanSource, fingerprintStatement } from './analysis/scanner.ts';
export { replaceWithNoop, instrument, verifyNoopEdit } from './analysis/rewrite.ts';
export { classify, describeFailure } from './audit/classify.ts';
export { validateSummary } from './schema/validate.ts';
export { renderText } from './report/text.ts';
export * from './types.ts';
