import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadConfig } from '../bridge/config.js';
import { TaskManager } from '../bridge/agent/task.js';

function setup(t, limits = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yba-agent-'));
  const workspace = path.join(root, 'workspace');
  const stateDir = path.join(root, 'state');
  fs.mkdirSync(workspace);
  fs.mkdirSync(stateDir);
  const { config } = loadConfig({ stateDir });
  config.defaultWorkspace = workspace;
  config.limits = { ...config.limits, modelReplyTimeoutMs: 1000, heartbeatTimeoutMs: 5000, ...limits };
  const manager = new TaskManager({ config, stateDir, protectedRoots: [stateDir] });
  t.after(() => { manager.close(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }); });
  return { root, workspace, stateDir, config, manager };
}

async function waitFor(task, check, timeout = 4000) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    const value = check();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`Timed out; state=${task.state}; error=${task.error}`);
}

function drive(manager, taskId, responder) {
  let index = 0;
  const timer = setInterval(() => {
    const request = manager.getModelRequest(taskId);
    if (!request) return;
    const text = responder(request, index++);
    if (text === null) return;
    try {
      manager.submitModelReply(taskId, {
        requestId: request.requestId,
        leaseToken: request.leaseToken,
        text,
        domComplete: true
      });
    } catch {}
  }, 10);
  timer.unref?.();
  return () => clearInterval(timer);
}

test('direct read completes without a model', async (t) => {
  const { workspace, manager } = setup(t);
  fs.writeFileSync(path.join(workspace, 'a.txt'), 'hello');
  const task = manager.createTask({ clientTaskId: 'c1', text: '读取 a.txt' });
  await waitFor(task, () => task.state === 'completed');
  assert.match(task.result, /hello/);
});

test('summary uses the model and does not write files', async (t) => {
  const { workspace, manager } = setup(t);
  fs.writeFileSync(path.join(workspace, 'a.txt'), 'source body');
  const task = manager.createTask({ clientTaskId: 'c2', text: '读取 a.txt 并总结' });
  const stop = drive(manager, task.id, () => '这是总结正文');
  await waitFor(task, () => task.state === 'completed');
  stop();
  assert.match(task.result, /这是总结正文/);
  assert.equal(fs.existsSync(path.join(workspace, 'out.txt')), false);
});

test('transform reads, asks model, writes and verifies', async (t) => {
  const { workspace, manager } = setup(t);
  fs.writeFileSync(path.join(workspace, 'in.txt'), 'order TEST-1 total 76');
  const task = manager.createTask({
    clientTaskId: 'c3',
    text: '读取 in.txt，提取订单编号并计算合计，写入 out.txt。输出严格两行：订单：<编号> 和 合计：<金额>元。'
  });
  const stop = drive(manager, task.id, (request) => {
    assert.match(request.prompt, /order TEST-1 total 76/);
    return '订单：TEST-1\n合计：76元';
  });
  await waitFor(task, () => task.state === 'completed');
  stop();
  assert.equal(fs.readFileSync(path.join(workspace, 'out.txt'), 'utf8'), '订单：TEST-1\n合计：76元');
  assert.equal(task.step, 3);
});

test('open loop executes read, edit and finish actions', async (t) => {
  const { workspace, manager } = setup(t);
  fs.writeFileSync(path.join(workspace, 'a.txt'), 'const foo = 1;\n');
  const task = manager.createTask({ clientTaskId: 'c4', text: '找到 foo 改成 bar' });
  const stop = drive(manager, task.id, (request, index) => {
    if (index === 0) return JSON.stringify({ request_id: request.requestId, action: 'tool', tool: 'read_file', args: { path: 'a.txt' } });
    if (index === 1) return JSON.stringify({ request_id: request.requestId, action: 'tool', tool: 'edit_file', args: { path: 'a.txt', edits: [{ old_str: 'foo', new_str: 'bar' }] } });
    return JSON.stringify({ request_id: request.requestId, action: 'finish', summary: '已改完' });
  });
  await waitFor(task, () => task.state === 'completed', 6000);
  stop();
  assert.equal(fs.readFileSync(path.join(workspace, 'a.txt'), 'utf8'), 'const bar = 1;\n');
  assert.equal(task.step, 2);
});

test('timeout pauses after two attempts', async (t) => {
  const { workspace, manager } = setup(t, { modelReplyTimeoutMs: 50 });
  fs.writeFileSync(path.join(workspace, 'in.txt'), 'x');
  const task = manager.createTask({ clientTaskId: 'c5', text: '读取 in.txt，总结，写入 out.txt' });
  await waitFor(task, () => task.state === 'paused', 3000);
  assert.match(task.error, /MODEL_TIMEOUT|timed out/i);
});

test('single-flight model channel serializes tasks', async (t) => {
  const { workspace, manager } = setup(t);
  fs.writeFileSync(path.join(workspace, 'a.txt'), 'a');
  fs.writeFileSync(path.join(workspace, 'b.txt'), 'b');
  const first = manager.createTask({ clientTaskId: 'c6', text: '读取 a.txt 并总结' });
  const second = manager.createTask({ clientTaskId: 'c7', text: '读取 b.txt 并总结' });
  await waitFor(first, () => first.state === 'waiting_model');
  await waitFor(second, () => second.state === 'queued_model' || second.state === 'waiting_model');
  assert.equal(manager.getModelRequest(second.id), null);
  assert.equal(second.state, 'queued_model');
  const stop = drive(manager, first.id, () => 'first summary');
  await waitFor(first, () => first.state === 'completed');
  stop();
  const stop2 = drive(manager, second.id, () => 'second summary');
  await waitFor(second, () => second.state === 'completed');
  stop2();
});

test('clientTaskId is idempotent', async (t) => {
  const { workspace, manager } = setup(t);
  fs.writeFileSync(path.join(workspace, 'a.txt'), 'hello');
  const first = manager.createTask({ clientTaskId: 'same', text: '读取 a.txt' });
  const second = manager.createTask({ clientTaskId: 'same', text: '读取 a.txt' });
  assert.equal(first.id, second.id);
  assert.throws(() => manager.createTask({ clientTaskId: 'same', text: '读取 b.txt' }), (error) => error.code === 'TASK_STATE_CONFLICT');
});
