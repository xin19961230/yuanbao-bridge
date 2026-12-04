import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { audit } from './audit.js';
import { resolvePath, isInside } from './policy.js';
import { createSnapshot, finalizeSnapshot } from './snapshot.js';
import { runShell } from './shell.js';

export class ToolError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', '.yba-trash', '.venv', '__pycache__']);
const MAX_READ_BYTES = 16 * 1024 * 1024;

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function toolPath(raw, ctx) {
  return resolvePath(raw, {
    workspace: ctx.workspace,
    mode: ctx.mode || 'full',
    protectedRoots: ctx.protectedRoots || []
  });
}

function relativePath(filePath, workspace) {
  if (!workspace) return filePath;
  let base;
  try { base = fs.realpathSync.native(workspace); } catch { base = path.resolve(workspace); }
  const rel = path.relative(base, filePath);
  return rel && !rel.startsWith('..') ? rel.split(path.sep).join('/') : filePath;
}

function decodeText(buffer) {
  if (buffer.includes(0)) throw new ToolError('BINARY_FILE', 'file appears to be binary');
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(buffer);
  } catch {
    try {
      text = new TextDecoder('gbk').decode(buffer);
    } catch {
      throw new ToolError('BAD_DOC', 'file encoding is not UTF-8 or GBK');
    }
  }
  const bom = text.charCodeAt(0) === 0xFEFF;
  if (bom) text = text.slice(1);
  return { text, bom, eol: text.includes('\r\n') ? '\r\n' : '\n' };
}

async function writeAtomic(filePath, content, { mode = 'overwrite' } = {}) {
  const dir = path.dirname(filePath);
  await fsp.mkdir(dir, { recursive: true });
  if (mode === 'create') {
    const handle = await fsp.open(filePath, 'wx');
    try {
      await handle.writeFile(content, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    return;
  }
  const tmp = path.join(dir, `.${path.basename(filePath)}.yba-tmp-${process.pid}-${crypto.randomBytes(3).toString('hex')}`);
  const handle = await fsp.open(tmp, 'w');
  try {
    await handle.writeFile(content, 'utf8');
    await handle.sync();
  } finally {
    await handle.close();
  }
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await fsp.rename(tmp, filePath);
      return;
    } catch (error) {
      if (!['EPERM', 'EACCES', 'EBUSY'].includes(error.code) || attempt === 2) {
        await fsp.unlink(tmp).catch(() => {});
        throw new ToolError('IO_ERROR', `cannot replace file (${error.code})`);
      }
      await new Promise((resolve) => setTimeout(resolve, [50, 150, 400][attempt]));
    }
  }
}

async function walkFiles(root, depth, out, max) {
  if (out.length >= max || depth < 0) return;
  let entries;
  try {
    entries = await fsp.readdir(root, { withFileTypes: true });
  } catch {
    return;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (out.length >= max) return;
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(root, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      out.push({ path: full, type: 'dir' });
      await walkFiles(full, depth - 1, out, max);
    } else if (entry.isFile()) {
      let size = 0;
      let mtime = null;
      try {
        const stat = await fsp.stat(full);
        size = stat.size;
        mtime = stat.mtime.toISOString();
      } catch {}
      out.push({ path: full, type: 'file', size, mtime });
    }
  }
}

async function toolListFiles(args, ctx) {
  const root = toolPath(args.path || '.', ctx);
  const stat = await fsp.stat(root).catch(() => null);
  if (!stat) throw new ToolError('NOT_FOUND', 'path not found');
  if (!stat.isDirectory()) throw new ToolError('NOT_A_DIR', 'path is not a directory');
  const depth = Math.max(0, Math.min(8, Number.isInteger(args.depth) ? args.depth : 2));
  const max = Math.max(1, Math.min(2000, args.max || 300));
  const entries = [];
  await walkFiles(root, depth, entries, max);
  return {
    path: relativePath(root, ctx.workspace),
    entries: entries.map((entry) => ({ ...entry, path: relativePath(entry.path, ctx.workspace) })),
    truncated: entries.length >= max
  };
}

async function toolReadFile(args, ctx) {
  const filePath = toolPath(args.path, ctx);
  const stat = await fsp.stat(filePath).catch(() => null);
  if (!stat) throw new ToolError('NOT_FOUND', 'file not found');
  if (stat.isDirectory()) throw new ToolError('NOT_A_FILE', 'path is a directory');
  if (stat.size > MAX_READ_BYTES) throw new ToolError('TOO_LARGE', `file exceeds ${MAX_READ_BYTES} bytes`);
  const buffer = await fsp.readFile(filePath);
  const decoded = decodeText(buffer);
  const lines = decoded.text.split('\n');
  const total = lines.length;
  const start = Math.max(1, Math.min(total, Number.isInteger(args.start_line) ? args.start_line : 1));
  const requestedEnd = Number.isInteger(args.end_line) ? args.end_line : start + 199;
  const end = Math.max(start, Math.min(total, requestedEnd));
  const maxChars = Math.max(200, Math.min(20000, args.max_chars || ctx.limits?.readMaxChars || 6000));
  const selected = [];
  let chars = 0;
  let truncated = false;
  for (let i = start; i <= end; i++) {
    const line = lines[i - 1] ?? '';
    const rendered = `${i}| ${line}`;
    if (chars + rendered.length + 1 > maxChars) { truncated = true; break; }
    selected.push(rendered);
    chars += rendered.length + 1;
  }
  const nextStart = start + selected.length;
  const raw = selected.map((line) => line.replace(/^\d+\| /, '')).join('\n');
  return {
    path: relativePath(filePath, ctx.workspace),
    start_line: start,
    end_line: start + selected.length - 1,
    total_lines: total,
    content: selected.join('\n'),
    raw,
    sha256: sha256(buffer),
    truncated: truncated || nextStart <= total,
    more: nextStart <= total,
    next: nextStart <= total ? { start_line: nextStart } : null
  };
}

async function toolWriteFile(args, ctx) {
  if (typeof args.content !== 'string') throw new ToolError('BAD_REQUEST', 'content must be a string');
  const bytes = Buffer.byteLength(args.content, 'utf8');
  if (bytes > (ctx.limits?.writeMaxBytes || 2 * 1024 * 1024)) throw new ToolError('TOO_LARGE', 'content too large');
  const filePath = toolPath(args.path, ctx);
  const mode = args.mode || 'overwrite';
  if (!['create', 'overwrite', 'append'].includes(mode)) throw new ToolError('BAD_REQUEST', 'invalid write mode');
  const exists = fs.existsSync(filePath);
  if (mode === 'create' && exists) throw new ToolError('DEST_EXISTS', 'target already exists');
  const snapshot = createSnapshot(ctx.stateDir, filePath, { maxSnapshotBytes: ctx.limits?.maxSnapshotBytes });
  if (mode === 'append') {
    await fsp.mkdir(path.dirname(filePath), { recursive: true });
    await fsp.appendFile(filePath, args.content, 'utf8');
  } else {
    await writeAtomic(filePath, args.content, { mode });
  }
  const finalBuffer = await fsp.readFile(filePath);
  const digest = sha256(finalBuffer);
  if (finalBuffer.toString('utf8') !== args.content && mode !== 'append') {
    throw new ToolError('STATE_CHANGED', 'written content does not match');
  }
  finalizeSnapshot(ctx.stateDir, snapshot);
  return {
    path: relativePath(filePath, ctx.workspace),
    bytes,
    sha256: digest,
    verified: true,
    mode,
    snapshot_id: snapshot?.id || null
  };
}

function stripNumberedText(text) {
  const lines = text.split('\n');
  const nonEmpty = lines.filter((line) => line !== '');
  if (nonEmpty.length && nonEmpty.every((line) => /^\d+\| /.test(line))) {
    return lines.map((line) => line.replace(/^\d+\| /, '')).join('\n');
  }
  return text;
}

function normalizeEdits(edits) {
  if (!Array.isArray(edits) || edits.length === 0) throw new ToolError('BAD_REQUEST', 'edits must be a non-empty array');
  return edits.map((edit, index) => {
    if (!edit || typeof edit.old_str !== 'string' || typeof edit.new_str !== 'string') {
      throw new ToolError('BAD_REQUEST', `edit ${index} needs old_str/new_str`);
    }
    const old = stripNumberedText(edit.old_str);
    const next = stripNumberedText(edit.new_str);
    if (old.length === 0) throw new ToolError('BAD_REQUEST', 'old_str must not be empty');
    return { old_str: old, new_str: next };
  });
}

async function toolEditFile(args, ctx) {
  const filePath = toolPath(args.path, ctx);
  const stat = await fsp.stat(filePath).catch(() => null);
  if (!stat || !stat.isFile()) throw new ToolError('NOT_FOUND', 'file not found');
  if (stat.size > MAX_READ_BYTES) throw new ToolError('TOO_LARGE', 'file too large');
  const buffer = await fsp.readFile(filePath);
  const decoded = decodeText(buffer);
  const digest = sha256(buffer);
  if (args.expected_sha256 && args.expected_sha256 !== digest) {
    throw new ToolError('STATE_CHANGED', 'file changed since read');
  }
  const normalized = decoded.text.replace(/\r\n/g, '\n');
  const edits = normalizeEdits(args.edits);
  const ranges = [];
  for (const edit of edits) {
    const first = normalized.indexOf(edit.old_str);
    if (first === -1) throw new ToolError('PATCH_NOT_FOUND', 'old_str not found');
    if (normalized.indexOf(edit.old_str, first + 1) !== -1) {
      throw new ToolError('PATCH_AMBIGUOUS', 'old_str matches more than once');
    }
    ranges.push({ start: first, end: first + edit.old_str.length, edit });
  }
  ranges.sort((a, b) => a.start - b.start);
  for (let i = 1; i < ranges.length; i++) {
    if (ranges[i].start < ranges[i - 1].end) throw new ToolError('BAD_REQUEST', 'edit ranges overlap');
  }
  let output = normalized;
  for (let i = ranges.length - 1; i >= 0; i--) {
    const range = ranges[i];
    output = output.slice(0, range.start) + range.edit.new_str + output.slice(range.end);
  }
  if (decoded.eol === '\r\n') output = output.replace(/\n/g, '\r\n');
  if (decoded.bom) output = `﻿${output}`;
  const snapshot = createSnapshot(ctx.stateDir, filePath, { maxSnapshotBytes: ctx.limits?.maxSnapshotBytes });
  await writeAtomic(filePath, output, { mode: 'overwrite' });
  const finalBuffer = await fsp.readFile(filePath);
  finalizeSnapshot(ctx.stateDir, snapshot);
  return {
    path: relativePath(filePath, ctx.workspace),
    edits: edits.length,
    bytes: Buffer.byteLength(output, 'utf8'),
    sha256: sha256(finalBuffer),
    verified: true,
    snapshot_id: snapshot?.id || null
  };
}

async function fallbackGrep(root, query, { regex, max }) {
  const matches = [];
  const files = [];
  const stat = await fsp.stat(root);
  if (stat.isFile()) files.push(root);
  else await walkFiles(root, 8, files, 2000);
  let expression = null;
  if (regex) {
    try { expression = new RegExp(query); } catch { throw new ToolError('BAD_REQUEST', 'invalid regular expression'); }
  }
  for (const entry of files) {
    if (matches.length >= max) break;
    const filePath = typeof entry === 'string' ? entry : (entry.type === 'file' ? entry.path : null);
    if (!filePath) continue;
    try {
      const buffer = await fsp.readFile(filePath);
      if (buffer.length > 1024 * 1024 || buffer.includes(0)) continue;
      const text = buffer.toString('utf8');
      text.split(/\r?\n/).forEach((line, index) => {
        if (matches.length >= max) return;
        const hit = expression ? expression.test(line) : line.includes(query);
        if (hit) matches.push({ path: filePath, line: index + 1, text: line.trim().slice(0, 400) });
      });
    } catch {}
  }
  return matches;
}

async function toolGrepSearch(args, ctx) {
  if (typeof args.query !== 'string' || !args.query) throw new ToolError('BAD_REQUEST', 'query is required');
  const root = toolPath(args.path || '.', ctx);
  const max = Math.max(1, Math.min(1000, args.max_matches || ctx.limits?.grepMaxMatches || 100));
  const matches = [];
  let engine = 'rg';
  try {
    await new Promise((resolve, reject) => {
      const rgArgs = ['--json', '--no-heading', '--color', 'never'];
      if (!args.regex) rgArgs.push('-F');
      if (args.glob) rgArgs.push('--glob', args.glob);
      rgArgs.push('-e', args.query, '--', root);
      const child = spawn('rg', rgArgs, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      let buffer = '';
      child.stdout.on('data', (chunk) => {
        buffer += chunk.toString('utf8');
        let index;
        while ((index = buffer.indexOf('\n')) !== -1) {
          const line = buffer.slice(0, index);
          buffer = buffer.slice(index + 1);
          if (!line.trim()) continue;
          try {
            const item = JSON.parse(line);
            if (item.type !== 'match') continue;
            const filePath = item.data.path.text;
            matches.push({
              path: relativePath(filePath, ctx.workspace),
              line: item.data.line_number,
              text: (item.data.lines.text || '').trim().slice(0, 400)
            });
          } catch {}
        }
      });
      child.on('error', reject);
      child.on('close', (code) => {
        if (code === 0 || code === 1) resolve();
        else reject(new Error(`rg exited ${code}`));
      });
    });
  } catch {
    engine = 'node';
    matches.push(...await fallbackGrep(root, args.query, { regex: !!args.regex, max }));
  }
  return {
    query: args.query,
    matches: matches.slice(0, max),
    truncated: matches.length > max,
    engine
  };
}

async function toolMoveFile(args, ctx) {
  const from = toolPath(args.from, ctx);
  const to = toolPath(args.to, ctx);
  const stat = await fsp.stat(from).catch(() => null);
  if (!stat) throw new ToolError('NOT_FOUND', 'source not found');
  if (fs.existsSync(to)) throw new ToolError('DEST_EXISTS', 'target already exists');
  if (path.parse(from).root.toLowerCase() !== path.parse(to).root.toLowerCase()) {
    throw new ToolError('CROSS_VOLUME_UNSUPPORTED', 'cross-volume move is not supported');
  }
  await fsp.mkdir(path.dirname(to), { recursive: true });
  await fsp.rename(from, to);
  return { from: relativePath(from, ctx.workspace), to: relativePath(to, ctx.workspace), moved: true };
}

async function toolDeleteFile(args, ctx) {
  const filePath = toolPath(args.path, ctx);
  const stat = await fsp.stat(filePath).catch(() => null);
  if (!stat) throw new ToolError('NOT_FOUND', 'file not found');
  if (stat.isDirectory()) throw new ToolError('NOT_A_FILE', 'delete_file only accepts files');
  let trashRoot;
  const workspace = ctx.workspace ? fs.realpathSync.native(ctx.workspace) : null;
  if (workspace && isInside(filePath, workspace)) trashRoot = path.join(workspace, '.yba-trash');
  else trashRoot = path.join(ctx.stateDir, 'trash');
  const trashDir = path.join(trashRoot, `${Date.now()}-${crypto.randomBytes(2).toString('hex')}`);
  await fsp.mkdir(trashDir, { recursive: true });
  const target = path.join(trashDir, path.basename(filePath));
  await fsp.rename(filePath, target);
  await fsp.appendFile(path.join(trashDir, 'manifest.jsonl'), `${JSON.stringify({
    original: filePath,
    trashedTo: target,
    at: new Date().toISOString()
  })}\n`, 'utf8');
  return { path: relativePath(filePath, ctx.workspace), trashedTo: target, deleted: true };
}

async function toolRunShell(args, ctx) {
  if (typeof args.command !== 'string' || !args.command.trim()) throw new ToolError('BAD_REQUEST', 'command is required');
  const protectedValues = [ctx.stateDir, ...(ctx.protectedRoots || []), 'audit.jsonl', 'snapshots', 'config.v4.json', '.yba-trash'];
  if (!ctx.allowStateShell && protectedValues.some((value) => value && args.command.toLowerCase().includes(String(value).toLowerCase()))) {
    throw new ToolError('CMD_DENIED', 'command references a protected state path');
  }
  const cwd = args.cwd ? toolPath(args.cwd, ctx) : ctx.workspace;
  const cwdStat = await fsp.stat(cwd).catch(() => null);
  if (!cwdStat || !cwdStat.isDirectory()) throw new ToolError('NOT_A_DIR', 'cwd is not a directory');
  if (args.background) throw new ToolError('BAD_REQUEST', 'background shell is not implemented in this phase');
  const timeout = Math.max(1, Math.min(ctx.limits?.shellMaxTimeoutMs || 300000, args.timeout_ms || ctx.limits?.shellDefaultTimeoutMs || 60000));
  const release = ctx.shellLock ? await ctx.shellLock.acquire(cwd, ctx.taskId || 'anon') : () => {};
  try {
    const result = await runShell(args.command, { cwd, timeoutMs: timeout, shell: args.shell === 'cmd' ? 'cmd' : 'powershell' });
    return { ...result, cwd: relativePath(cwd, ctx.workspace), command: args.command };
  } finally {
    release();
  }
}

export const TOOLS = {
  list_files: { desc: 'List files in a directory tree.', run: toolListFiles },
  read_file: { desc: 'Read a text file with line numbers.', run: toolReadFile },
  write_file: { desc: 'Write a text file with snapshot and verification.', run: toolWriteFile },
  edit_file: { desc: 'Apply unique old/new string edits to a file.', run: toolEditFile },
  move_file: { desc: 'Move a file within the same volume; target must not exist.', run: toolMoveFile },
  delete_file: { desc: 'Soft-delete a file into .yba-trash.', run: toolDeleteFile },
  grep_search: { desc: 'Search text in the workspace with ripgrep.', run: toolGrepSearch },
  run_shell: { desc: 'Run a PowerShell/cmd command in the workspace.', run: toolRunShell }
};

export const TOOL_PROMPT = [
  '- list_files {"path":".","depth":2}',
  '- read_file {"path":"src/a.ts","start_line":1,"end_line":200}',
  '- grep_search {"query":"foo","path":".","regex":false}',
  '- edit_file {"path":"src/a.ts","edits":[{"old_str":"foo","new_str":"bar"}]}',
  '- write_file {"path":"out.txt","content":"...","mode":"overwrite"}',
  '- run_shell {"command":"npm test","cwd":".","timeout_ms":60000}'
].join('\n');

export async function executeTool(name, args, ctx) {
  const tool = TOOLS[name];
  if (!tool) throw new ToolError('UNKNOWN_TOOL', `unknown tool: ${name}`);
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new ToolError('BAD_REQUEST', 'args must be an object');
  const started = Date.now();
  try {
    const result = await tool.run(args, ctx);
    audit(ctx.stateDir, 'tool_ok', { taskId: ctx.taskId, tool: name, elapsedMs: Date.now() - started, path: args.path || args.cwd || null });
    return result;
  } catch (error) {
    audit(ctx.stateDir, 'tool_error', { taskId: ctx.taskId, tool: name, code: error.code || 'INTERNAL', message: error.message });
    throw error;
  }
}
