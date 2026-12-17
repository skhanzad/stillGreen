#!/usr/bin/env node
// Build the single-file JavaScript bundle that ships inside the Python wheel.
// The layout mirrors the npm package so src/paths.ts resolves assets the same way:
//   _bundle/package.json, _bundle/dist/cli.mjs, _bundle/dist/reporter/*.cjs,
//   _bundle/schema/*.json, _bundle/integrations/agent-instructions.md
import { build } from 'esbuild';
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const pyproject = readFileSync(join(root, 'python', 'pyproject.toml'), 'utf8');
const pyVersion = /^version\s*=\s*"([^"]+)"/m.exec(pyproject)?.[1];
if (pyVersion !== pkg.version) {
  console.error(`Version mismatch: package.json ${pkg.version} vs python/pyproject.toml ${pyVersion ?? '(missing)'}`);
  process.exit(1);
}

const out = join(root, 'python', 'src', 'stillgreen', '_bundle');
rmSync(out, { recursive: true, force: true });
mkdirSync(join(out, 'dist', 'reporter'), { recursive: true });
mkdirSync(join(out, 'schema'), { recursive: true });
mkdirSync(join(out, 'integrations'), { recursive: true });

await build({
  entryPoints: [join(root, 'src', 'cli.ts')],
  outfile: join(out, 'dist', 'cli.mjs'),
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  minify: true,
  legalComments: 'linked',
  logLevel: 'warning',
  // Bundled CommonJS dependencies (typescript, ajv) expect require(), __filename and __dirname.
  banner: {
    js: [
      "import { createRequire as __pwAuditCreateRequire } from 'node:module';",
      "import { fileURLToPath as __pwAuditFileURLToPath } from 'node:url';",
      "import { dirname as __pwAuditDirname } from 'node:path';",
      'const require = __pwAuditCreateRequire(import.meta.url);',
      'const __filename = __pwAuditFileURLToPath(import.meta.url);',
      'const __dirname = __pwAuditDirname(__filename);',
    ].join(' '),
  },
});

copyFileSync(join(root, 'src', 'reporter', 'pw-audit-reporter.cjs'), join(out, 'dist', 'reporter', 'pw-audit-reporter.cjs'));
for (const schema of ['audit-summary.schema.json', 'compare-summary.schema.json']) copyFileSync(join(root, 'schema', schema), join(out, 'schema', schema));
copyFileSync(join(root, 'integrations', 'agent-instructions.md'), join(out, 'integrations', 'agent-instructions.md'));
copyFileSync(join(root, 'LICENSE'), join(out, 'LICENSE'));
writeFileSync(
  join(out, 'package.json'),
  `${JSON.stringify({ name: pkg.name, version: pkg.version, private: true, type: 'module', license: pkg.license }, null, 2)}\n`,
);
copyFileSync(join(root, 'LICENSE'), join(root, 'python', 'LICENSE'));
console.log(`bundled stillgreen ${pkg.version} into ${out}`);
