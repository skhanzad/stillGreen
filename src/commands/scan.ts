import { resolveTargets } from '../audit/targets.ts';
import { idBases, scanFile } from '../analysis/scanner.ts';
import { EXIT, SCHEMA_VERSION } from '../types.ts';
import { TOOL_NAME, TOOL_VERSION } from '../version.ts';

/** Static scan only: parses files with the TypeScript AST and never runs project code. */
export function scanCommand(targets: string[], json: boolean): number {
  const files = resolveTargets(process.cwd(), targets);
  const bases = idBases(files);
  const scans = files.map((file) => scanFile(process.cwd(), file, bases.get(file)));
  const hasParseErrors = scans.some((scan) => scan.parseErrors.length > 0);
  if (json) {
    const doc = {
      schemaVersion: SCHEMA_VERSION,
      tool: { name: TOOL_NAME, version: TOOL_VERSION },
      command: 'scan',
      files: scans.map((scan) => ({
        file: scan.file,
        tests: scan.tests,
        candidates: scan.candidates.map(({ start: _start, end: _end, ...rest }) => rest),
        reviewItems: scan.reviewItems,
        ignored: scan.ignored,
        parseErrors: scan.parseErrors,
      })),
    };
    process.stdout.write(`${JSON.stringify(doc, null, 2)}\n`);
    return hasParseErrors ? EXIT.error : EXIT.clean;
  }
  const out: string[] = [];
  for (const scan of scans) {
    out.push(`${scan.file}: ${scan.tests.length} test(s), ${scan.candidates.length} candidate(s), ${scan.reviewItems.length} for review, ${scan.ignored.length} ignored`);
    for (const error of scan.parseErrors) out.push(`  ✖ parse error ${error}`);
    for (const candidate of scan.candidates) {
      out.push(`  ▸ candidate ${candidate.id}  line ${candidate.location.line}  ${candidate.kind}  in "${candidate.test.title}"`);
      out.push(`      ${candidate.signals.join(', ')}`);
    }
    for (const item of scan.reviewItems) {
      out.push(`  ${item.category === 'unsupported' ? '! unsupported' : '• review'}  line ${item.location.line}  ${item.kind}: ${item.reason}`);
    }
    for (const item of scan.ignored) out.push(`  · ignored  line ${item.location.line}: ${item.reason}`);
  }
  out.push('');
  out.push('Candidates are replayed by `pw-audit audit`; review items are never removed automatically.');
  process.stdout.write(`${out.join('\n')}\n`);
  return hasParseErrors ? EXIT.error : EXIT.clean;
}
