import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { executeTool, ToolError } from '../bridge/tools.js';
import { WorkspaceShellLock } from '../bridge/shell-lock.js';

function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yba-tools-'));
  const workspace = path.join(root, 'workspace');
  const stateDir = path.join(root, 'state');
  fs.mkdirSync(workspace);
  fs.mkdirSync(stateDir);
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  return {
    root,
    workspace,
    stateDir,
    ctx: {
      workspace,
      stateDir,
      mode: 'full',
      protectedRoots: [stateDir],
      taskId: 't-test',
      limits: { readMaxChars: 6000, writeMaxBytes: 2 * 1024 * 1024, grepMaxMatches: 100, shellDefaultTimeoutMs: 20000, shellMaxTimeoutMs: 30000, maxSnapshotBytes: 8 * 1024 * 1024 },
      shellLock: new WorkspaceShellLock({ waitMs: 2000 })
    }
  };
}

test('list_files skips heavy directories', async (t) => {
  const { workspace, ctx } = setup(t);
  fs.mkdirSync(path.join(workspace, 'src'));
  fs.writeFileSync(path.join(workspace, 'src', 'a.txt'), 'a');
  fs.mkdirSync(path.join(workspace, 'node_modules'));
  fs.writeFileSync(path.join(workspace, 'node_modules', 'x.js'), 'x');
  const result = await executeTool('list_files', { path: '.', depth: 3 }, ctx);
  assert.ok(result.entries.some((entry) => entry.path === 'src/a.txt'));
  assert.ok(!result.entries.some((entry) => entry.path.includes('node_modules')));
});

test('read_file returns numbered lines and sha', async (t) => {
  const { workspace, ctx } = setup(t);
  fs.writeFileSync(path.join(workspace, 'a.txt'), 'one\ntwo\nthree\n');
  const result = await executeTool('read_file', { path: 'a.txt', start_line: 2, end_line: 3 }, ctx);
  assert.equal(result.total_lines, 4);
  assert.equal(result.content, '2| two\n3| three');
  assert.match(result.sha256, /^[a-f0-9]{64}$/);
});

test('write_file snapshots and verifies, edit_file applies unique edits', async (t) => {
  const { workspace, stateDir, ctx } = setup(t);
  const first = await executeTool('write_file', { path: 'a.txt', content: 'foo\nbar\n', mode: 'overwrite' }, ctx);
  assert.equal(first.verified, true);
  assert.equal(fs.readFileSync(path.join(workspace, 'a.txt'), 'utf8'), 'foo\nbar\n');
  const edited = await executeTool('edit_file', { path: 'a.txt', edits: [{ old_str: 'foo', new_str: 'baz' }] }, ctx);
  assert.equal(edited.edits, 1);
  assert.equal(fs.readFileSync(path.join(workspace, 'a.txt'), 'utf8'), 'baz\nbar\n');
  assert.ok(fs.existsSync(path.join(stateDir, 'snapshots')));
});

test('edit_file tolerates line-numbered old_str from read_file', async (t) => {
  const { workspace, ctx } = setup(t);
  fs.writeFileSync(path.join(workspace, 'a.txt'), 'const foo = 1;\n');
  await executeTool('edit_file', { path: 'a.txt', edits: [{ old_str: '1| const foo = 1;', new_str: '1| const bar = 1;' }] }, ctx);
  assert.equal(fs.readFileSync(path.join(workspace, 'a.txt'), 'utf8'), 'const bar = 1;\n');
});

test('read_file returns raw content without line numbers', async (t) => {
  const { workspace, ctx } = setup(t);
  fs.writeFileSync(path.join(workspace, 'a.txt'), 'one\ntwo\n');
  const result = await executeTool('read_file', { path: 'a.txt' }, ctx);
  assert.equal(result.raw, 'one\ntwo\n');
  assert.match(result.content, /^1\| one/);
});

test('edit_file rejects missing or ambiguous old_str', async (t) => {
  const { workspace, ctx } = setup(t);
  fs.writeFileSync(path.join(workspace, 'a.txt'), 'foo foo\n');
  await assert.rejects(executeTool('edit_file', { path: 'a.txt', edits: [{ old_str: 'foo', new_str: 'baz' }] }, ctx), (error) => error.code === 'PATCH_AMBIGUOUS');
  await assert.rejects(executeTool('edit_file', { path: 'a.txt', edits: [{ old_str: 'nope', new_str: 'baz' }] }, ctx), (error) => error.code === 'PATCH_NOT_FOUND');
});

test('grep_search finds matches and respects max', async (t) => {
  const { workspace, ctx } = setup(t);
  fs.writeFileSync(path.join(workspace, 'a.txt'), 'alpha\nfoo beta\n');
  fs.writeFileSync(path.join(workspace, 'b.txt'), 'foo again\n');
  const result = await executeTool('grep_search', { query: 'foo', path: '.', max_matches: 10 }, ctx);
  assert.ok(result.matches.length >= 2);
  assert.ok(result.matches.every((match) => match.text.includes('foo')));
});

test('run_shell executes PowerShell with UTF-8 output and exit code', async (t) => {
  const { workspace, ctx } = setup(t);
  const result = await executeTool('run_shell', { command: "Write-Output '你好'; exit 3", cwd: '.', timeout_ms: 20000 }, ctx);
  assert.equal(result.exitCode, 3);
  assert.match(result.output, /你好/);
});

test('run_shell times out and kills the process tree', async (t) => {
  const { ctx } = setup(t);
  const result = await executeTool('run_shell', { command: 'Start-Sleep -Seconds 5; Write-Output done', cwd: '.', timeout_ms: 300 }, ctx);
  assert.equal(result.timedOut, true);
});

test('run_shell rejects commands touching protected state paths', async (t) => {
  const { stateDir, ctx } = setup(t);
  await assert.rejects(executeTool('run_shell', { command: `Get-Content '${stateDir}\\token'`, cwd: '.' }, ctx), (error) => error.code === 'CMD_DENIED');
});

test('move_file moves within workspace and rejects existing target', async (t) => {
  const { workspace, ctx } = setup(t);
  fs.writeFileSync(path.join(workspace, 'a.txt'), 'a');
  await executeTool('move_file', { from: 'a.txt', to: 'b.txt' }, ctx);
  assert.equal(fs.existsSync(path.join(workspace, 'a.txt')), false);
  assert.equal(fs.readFileSync(path.join(workspace, 'b.txt'), 'utf8'), 'a');
  fs.writeFileSync(path.join(workspace, 'c.txt'), 'c');
  await assert.rejects(executeTool('move_file', { from: 'b.txt', to: 'c.txt' }, ctx), (error) => error.code === 'DEST_EXISTS');
});

test('delete_file soft-deletes into workspace trash', async (t) => {
  const { workspace, ctx } = setup(t);
  fs.writeFileSync(path.join(workspace, 'a.txt'), 'a');
  const result = await executeTool('delete_file', { path: 'a.txt' }, ctx);
  assert.equal(fs.existsSync(path.join(workspace, 'a.txt')), false);
  assert.ok(result.trashedTo.includes('.yba-trash'));
  assert.equal(fs.readFileSync(result.trashedTo, 'utf8'), 'a');
});

test('binary read returns BINARY_FILE', async (t) => {
  const { workspace, ctx } = setup(t);
  fs.writeFileSync(path.join(workspace, 'a.bin'), Buffer.from([0, 1, 2, 3]));
  await assert.rejects(executeTool('read_file', { path: 'a.bin' }, ctx), (error) => error.code === 'BINARY_FILE');
});

test('unknown tool is rejected', async (t) => {
  const { ctx } = setup(t);
  await assert.rejects(executeTool('nope', {}, ctx), (error) => error.code === 'UNKNOWN_TOOL');
});
