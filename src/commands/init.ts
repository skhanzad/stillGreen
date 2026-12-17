import { existsSync, lstatSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeAtomic } from '../audit/summary.ts';
import { AuditError } from '../errors.ts';
import { EXIT } from '../types.ts';
import { sha256 } from '../util/text.ts';

export const INSTRUCTIONS_PATH = fileURLToPath(new URL('../../integrations/agent-instructions.md', import.meta.url));
const BEGIN = /<!-- pw-audit:begin(?: sha256=([0-9a-f]{12}))? -->/g;
const END = '<!-- pw-audit:end -->';

export type Agent = 'claude' | 'codex' | 'both';
type FileName = 'CLAUDE.md' | 'AGENTS.md';
export interface InitAction {
  file: FileName;
  action: 'create' | 'append' | 'update' | 'unchanged' | 'skip' | 'refuse';
  reason: string;
  before: string | null;
  after: string | null;
}

/** The block body (between markers) from integrations/agent-instructions.md. */
export function instructionBody(): string {
  const text = readFileSync(INSTRUCTIONS_PATH, 'utf8');
  const start = text.indexOf('<!-- pw-audit:begin -->');
  const end = text.indexOf(END);
  if (start < 0 || end < 0) throw new AuditError('instructions-missing', `Marker block not found in ${INSTRUCTIONS_PATH}`);
  return text.slice(start + '<!-- pw-audit:begin -->'.length, end).trim();
}

/** The installed block carries a hash of its body so later runs can tell hand edits from old versions. */
export function renderBlock(body: string): string {
  return `<!-- pw-audit:begin sha256=${sha256(body).slice(0, 12)} -->\n${body}\n${END}`;
}

function importsAgents(content: string): boolean {
  let inFence = false;
  for (const line of content.split(/\r?\n/)) {
    if (/^\s*(```|~~~)/.test(line)) inFence = !inFence;
    if (!inFence && /^\s*@(\.\/)?AGENTS\.md\s*$/.test(line)) return true;
  }
  return false;
}

interface FileState {
  exists: boolean;
  symlink: boolean;
  regular: boolean;
  content: string;
}

function readState(root: string, name: FileName): FileState {
  const path = join(root, name);
  if (!existsSync(path) && !isSymlink(path)) return { exists: false, symlink: false, regular: false, content: '' };
  const symlink = isSymlink(path);
  const regular = !symlink && statSync(path).isFile();
  return { exists: true, symlink, regular, content: regular ? readFileSync(path, 'utf8') : '' };
}

function isSymlink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

function hasBlock(content: string): boolean {
  return content.includes('<!-- pw-audit:begin');
}

/** Decide what to do with one file that should carry the block. */
function planFile(file: FileName, state: FileState, block: string, body: string, prefix = ''): InitAction {
  const base = { file, before: state.exists ? state.content : null };
  if (state.symlink) return { ...base, action: 'refuse', reason: `${file} is a symlink; refusing to write through it. Copy the block manually.`, after: null };
  if (state.exists && !state.regular) return { ...base, action: 'refuse', reason: `${file} is not a regular file.`, after: null };
  if (!state.exists) return { ...base, action: 'create', reason: `create ${file}`, after: `${prefix}${block}\n` };
  const begins = [...state.content.matchAll(BEGIN)];
  const ends = state.content.split(END).length - 1;
  if (begins.length === 0 && ends === 0) {
    const separator = state.content.length === 0 ? '' : state.content.endsWith('\n\n') ? '' : state.content.endsWith('\n') ? '\n' : '\n\n';
    return { ...base, action: 'append', reason: `append the block to ${file}`, after: `${state.content}${separator}${block}\n` };
  }
  if (begins.length !== 1 || ends !== 1) {
    return { ...base, action: 'refuse', reason: `${file} has ${begins.length} begin and ${ends} end pw-audit markers; refusing an ambiguous edit.`, after: null };
  }
  const match = begins[0]!;
  const start = match.index;
  const endIndex = state.content.indexOf(END, start);
  if (endIndex < 0) return { ...base, action: 'refuse', reason: `${file}: the pw-audit end marker comes before the begin marker.`, after: null };
  const current = state.content.slice(start + match[0].length, endIndex).trim();
  if (current === body) return { ...base, action: 'unchanged', reason: `${file} already has the current block`, after: state.content };
  if (!match[1] || sha256(current).slice(0, 12) !== match[1]) {
    return { ...base, action: 'refuse', reason: `the pw-audit block in ${file} was edited by hand; refusing to overwrite it. Update it manually.`, after: null };
  }
  const after = state.content.slice(0, start) + block + state.content.slice(endIndex + END.length);
  return { ...base, action: 'update', reason: `update the outdated block in ${file}`, after };
}

export function planInit(root: string, agent: Agent): InitAction[] {
  const body = instructionBody();
  const block = renderBlock(body);
  const claude = readState(root, 'CLAUDE.md');
  const agents = readState(root, 'AGENTS.md');
  const actions: InitAction[] = [];
  const wantsClaude = agent === 'claude' || agent === 'both';
  const wantsCodex = agent === 'codex' || agent === 'both';

  if (wantsCodex || (agent === 'claude' && claude.exists && importsAgents(claude.content) && !hasBlock(claude.content))) {
    if (agent === 'claude') {
      // CLAUDE.md imports AGENTS.md: the block belongs there, or it would be loaded twice.
      if (hasBlock(agents.content)) actions.push({ file: 'CLAUDE.md', action: 'skip', reason: 'CLAUDE.md imports @AGENTS.md, which already has the block', before: claude.content, after: null });
      else actions.push({ ...planFile('AGENTS.md', agents, block, body), reason: 'CLAUDE.md imports @AGENTS.md, so the block goes into AGENTS.md (loaded once)' });
      return actions;
    }
    if (agent === 'both' && importsAgents(claude.content) && hasBlock(claude.content) && !hasBlock(agents.content)) {
      actions.push({ file: 'AGENTS.md', action: 'refuse', reason: 'CLAUDE.md already has the block and imports @AGENTS.md; adding it to AGENTS.md would load it twice. Move the block into AGENTS.md manually.', before: agents.content, after: null });
    } else {
      actions.push(planFile('AGENTS.md', agents, block, body));
    }
  }
  if (!wantsClaude) return actions;
  if (claude.exists && !claude.symlink && importsAgents(claude.content) && !hasBlock(claude.content)) {
    if (agent === 'both') actions.push({ file: 'CLAUDE.md', action: 'skip', reason: 'CLAUDE.md imports @AGENTS.md; the AGENTS.md block covers Claude Code', before: claude.content, after: null });
    return actions;
  }
  if (!claude.exists && (agents.exists || agent === 'both')) {
    // Claude Code reads AGENTS.md only when no CLAUDE.md exists; importing it keeps that behavior.
    const agentsWillHaveBlock = agent === 'both' || hasBlock(agents.content);
    const content = agentsWillHaveBlock ? '@AGENTS.md\n' : `@AGENTS.md\n\n${block}\n`;
    actions.push({ file: 'CLAUDE.md', action: 'create', reason: agentsWillHaveBlock ? 'create CLAUDE.md importing @AGENTS.md (one shared block)' : 'create CLAUDE.md importing @AGENTS.md plus the block', before: null, after: content });
    return actions;
  }
  actions.push(planFile('CLAUDE.md', claude, block, body));
  return actions;
}

export function initCommand(agent: Agent, write: boolean): number {
  const root = process.cwd();
  const actions = planInit(root, agent);
  const refusals = actions.filter((action) => action.action === 'refuse');
  const out: string[] = [write ? 'pw-audit init (writing):' : 'pw-audit init (preview; nothing written; add --write to apply):'];
  for (const action of actions) out.push(`  ${action.action.padEnd(9)} ${action.file}: ${action.reason}`);
  if (!write) {
    for (const action of actions.filter((entry) => ['create', 'append', 'update'].includes(entry.action) && entry.after !== null)) {
      const added = action.before === null ? action.after! : action.after!.slice(commonPrefix(action.before, action.after!));
      out.push('', `--- ${action.file} (${action.action}) ---`, added.trimEnd());
    }
  }
  if (refusals.length === 0 && write) {
    for (const action of actions) {
      if (!['create', 'append', 'update'].includes(action.action) || action.after === null) continue;
      const current = readState(root, action.file);
      if ((current.exists ? current.content : null) !== action.before) throw new AuditError('init-conflict', `${action.file} changed while planning; rerun init.`);
      writeAtomic(join(root, action.file), action.after);
    }
    out.push('', 'Done. Start a fresh agent session so it loads the instructions.');
  }
  out.push(`Manual copy: ${INSTRUCTIONS_PATH}`);
  process.stdout.write(`${out.join('\n')}\n`);
  if (refusals.length > 0) {
    process.stderr.write(`pw-audit init: refused (${refusals.map((action) => action.file).join(', ')}); nothing was written.\n`);
    return EXIT.error;
  }
  return EXIT.clean;
}

function commonPrefix(a: string, b: string): number {
  let index = 0;
  while (index < a.length && a[index] === b[index]) index += 1;
  return index;
}
