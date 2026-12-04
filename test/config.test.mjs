import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { defaultConfig, loadConfig, resolveWorkspace } from '../bridge/config.js';

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yba-config-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

test('loadConfig creates v4 config and a stable token', (t) => {
  const stateDir = tempDir(t);
  const first = loadConfig({ stateDir });
  assert.equal(first.config.configVersion, 4);
  assert.equal(first.config.risk.mode, 'full');
  assert.equal(first.config.agent.openLoop, true);
  assert.match(first.token, /^[a-f0-9]{64}$/);
  assert.ok(fs.existsSync(first.configPath));
  const second = loadConfig({ stateDir });
  assert.equal(second.token, first.token);
});

test('loadConfig merges partial existing config with defaults', (t) => {
  const stateDir = tempDir(t);
  fs.writeFileSync(path.join(stateDir, 'config.v4.json'), JSON.stringify({ risk: { mode: 'guarded' }, limits: { maxSteps: 5 } }));
  const { config } = loadConfig({ stateDir });
  assert.equal(config.risk.mode, 'guarded');
  assert.equal(config.limits.maxSteps, 5);
  assert.equal(config.limits.modelReplyTimeoutMs, 120000);
  assert.equal(config.agent.openLoop, true);
});

test('loadConfig rejects malformed config', (t) => {
  const stateDir = tempDir(t);
  fs.writeFileSync(path.join(stateDir, 'config.v4.json'), '{bad json');
  assert.throws(() => loadConfig({ stateDir }), /Invalid v4 config/);
});

test('resolveWorkspace requires an existing directory', (t) => {
  const dir = tempDir(t);
  assert.equal(resolveWorkspace(defaultConfig({ YBA_WORKSPACE: dir }), dir), fs.realpathSync.native(dir));
  assert.throws(() => resolveWorkspace(defaultConfig(), path.join(dir, 'missing')), /does not exist/);
});
