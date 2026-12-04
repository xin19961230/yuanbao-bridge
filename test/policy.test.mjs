import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { PolicyError, preflight, resolvePath } from '../bridge/policy.js';

function tempWorkspace(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yba-policy-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

test('preflight rejects unsafe Windows path forms', () => {
  for (const value of ['', '\\\\server\\share\\a.txt', '\\\\?\\C:\\a.txt', '\\\\.\\pipe\\x', 'C:secret.txt', '/rooted.txt', 'a.txt:stream', 'dir\\name.', 'dir\\name ', 'CON', 'a\\COM1.txt']) {
    assert.throws(() => preflight(value), PolicyError, value);
  }
});

test('preflight rejects .git and trash components', () => {
  assert.throws(() => preflight('repo\\.git\\config'), /protected directory/);
  assert.throws(() => preflight('root\\.yba-trash\\x'), /protected directory/);
});

test('resolvePath resolves relative paths inside the workspace', (t) => {
  const workspace = tempWorkspace(t);
  fs.writeFileSync(path.join(workspace, 'a.txt'), 'a');
  assert.equal(resolvePath('a.txt', { workspace }), path.join(fs.realpathSync.native(workspace), 'a.txt'));
  assert.equal(resolvePath(path.join(workspace, 'a.txt'), { workspace }), path.join(fs.realpathSync.native(workspace), 'a.txt'));
});

test('resolvePath enforces guarded workspace boundaries', (t) => {
  const workspace = tempWorkspace(t);
  const outside = path.join(os.tmpdir(), `yba-outside-${Date.now()}.txt`);
  assert.throws(() => resolvePath(outside, { workspace, mode: 'guarded' }), (error) => error.code === 'PATH_OUTSIDE_ROOTS');
  assert.equal(resolvePath(outside, { workspace, mode: 'full' }), path.join(fs.realpathSync.native(os.tmpdir()), path.basename(outside)));
  assert.throws(() => resolvePath('..\\outside.txt', { workspace, mode: 'full' }), (error) => error.code === 'PATH_DENIED');
});

test('resolvePath requires a workspace for relative paths', () => {
  assert.throws(() => resolvePath('a.txt'), (error) => error.code === 'NO_ACTIVE_WORKSPACE');
});

test('resolvePath blocks protected state directories in full mode', (t) => {
  const workspace = tempWorkspace(t);
  const state = path.join(workspace, 'state');
  fs.mkdirSync(state);
  assert.throws(() => resolvePath(path.join(state, 'token'), { workspace, protectedRoots: [state] }), (error) => error.code === 'PATH_DENIED');
});
