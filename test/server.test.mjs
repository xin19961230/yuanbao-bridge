import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadConfig, protectedRoots } from '../bridge/config.js';
import { createBridgeServer } from '../bridge/server.js';

async function start(t, limits = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yba-server-'));
  const workspace = path.join(root, 'workspace');
  const stateDir = path.join(root, 'state');
  fs.mkdirSync(workspace);
  fs.mkdirSync(stateDir);
  const { config, token } = loadConfig({ stateDir });
  config.defaultWorkspace = workspace;
  config.limits = { ...config.limits, modelReplyTimeoutMs: 1000, heartbeatTimeoutMs: 5000, ...limits };
  const bridge = createBridgeServer({ config, stateDir, protectedRoots: protectedRoots(stateDir) });
  await new Promise((resolve) => bridge.server.listen(0, '127.0.0.1', resolve));
  const port = bridge.server.address().port;
  const base = `http://127.0.0.1:${port}`;
  t.after(async () => {
    await new Promise((resolve) => bridge.server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });
  const headers = { authorization: `Bearer ${token}`, 'x-yba': '1', 'content-type': 'application/json' };
  async function call(method, route, body) {
    const response = await fetch(`${base}${route}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  }
  return { root, workspace, stateDir, config, token, bridge, base, headers, call };
}

async function waitTask(env, taskId, states, timeout = 4000) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    const { body } = await env.call('GET', `/agent/tasks/${taskId}`);
    if (states.includes(body.task.state)) return body.task;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('task did not reach expected state');
}

test('server rejects missing token and accepts valid token', async (t) => {
  const env = await start(t);
  const unauth = await fetch(`${env.base}/health`);
  assert.equal(unauth.status, 401);
  const ok = await env.call('GET', '/health');
  assert.equal(ok.status, 200);
  assert.equal(ok.body.ok, true);
  assert.equal(ok.body.riskMode, 'full');
});

test('direct task completes through HTTP', async (t) => {
  const env = await start(t);
  fs.writeFileSync(path.join(env.workspace, 'a.txt'), 'hello server');
  const created = await env.call('POST', '/agent/tasks', { clientTaskId: 's1', text: '读取 a.txt' });
  assert.equal(created.status, 200);
  const task = await waitTask(env, created.body.taskId, ['completed']);
  assert.match(task.result, /hello server/);
});

test('model relay: request, reply and completion', async (t) => {
  const env = await start(t);
  fs.writeFileSync(path.join(env.workspace, 'a.txt'), 'source');
  const created = await env.call('POST', '/agent/tasks', { clientTaskId: 's2', text: '读取 a.txt 并总结' });
  const taskId = created.body.taskId;
  let request = null;
  for (let i = 0; i < 50 && !request; i++) {
    const response = await env.call('GET', `/agent/tasks/${taskId}/model-request?wait=1`);
    if (response.status === 200 && response.body.requestId) request = response.body;
    else await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.ok(request, 'expected a model request');
  const reply = await env.call('POST', `/agent/tasks/${taskId}/model-reply`, {
    requestId: request.requestId,
    leaseToken: request.leaseToken,
    text: 'HTTP summary',
    domComplete: true
  });
  assert.equal(reply.status, 200);
  const task = await waitTask(env, taskId, ['completed']);
  assert.match(task.result, /HTTP summary/);
});

test('events endpoint returns ordered events', async (t) => {
  const env = await start(t);
  fs.writeFileSync(path.join(env.workspace, 'a.txt'), 'x');
  const created = await env.call('POST', '/agent/tasks', { clientTaskId: 's3', text: '读取 a.txt' });
  const taskId = created.body.taskId;
  await waitTask(env, taskId, ['completed']);
  const events = await env.call('GET', `/agent/tasks/${taskId}/events?cursor=0&wait=0`);
  assert.equal(events.status, 200);
  assert.ok(events.body.events.some((event) => event.type === 'task.completed'));
  assert.ok(events.body.nextCursor > 0);
});

test('heartbeat and cancel are idempotent enough for the relay', async (t) => {
  const env = await start(t);
  fs.writeFileSync(path.join(env.workspace, 'a.txt'), 'x');
  const created = await env.call('POST', '/agent/tasks', { clientTaskId: 's4', text: '读取 a.txt 并总结' });
  const taskId = created.body.taskId;
  assert.equal((await env.call('POST', `/agent/tasks/${taskId}/heartbeat`)).status, 200);
  assert.equal((await env.call('POST', `/agent/tasks/${taskId}/cancel`)).status, 200);
  const task = await waitTask(env, taskId, ['cancelled']);
  assert.equal(task.state, 'cancelled');
});

test('clientTaskId is idempotent over HTTP', async (t) => {
  const env = await start(t);
  fs.writeFileSync(path.join(env.workspace, 'a.txt'), 'x');
  const a = await env.call('POST', '/agent/tasks', { clientTaskId: 'same', text: '读取 a.txt' });
  const b = await env.call('POST', '/agent/tasks', { clientTaskId: 'same', text: '读取 a.txt' });
  assert.equal(a.body.taskId, b.body.taskId);
});
