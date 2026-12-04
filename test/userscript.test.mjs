import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { loadConfig, protectedRoots } from '../bridge/config.js';
import { createBridgeServer } from '../bridge/server.js';

const SOURCES = ['header.js', 'dom.js', 'client.js', 'panel.js', 'entry.js']
  .map((name) => fs.readFileSync(new URL(`../userscript/agent/${name}`, import.meta.url), 'utf8'))
  .join('\n');

const HTML = `<!doctype html><html><body>
  <div class="agent-chat__list" id="chat"></div>
  <div class="ql-editor" contenteditable="true"></div>
  <button id="yuanbao-send-btn" class="SendButton_sendButton__x">发送</button>
</body></html>`;

async function startBridge(t, workspace) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yba-us-'));
  const stateDir = path.join(root, 'state');
  fs.mkdirSync(stateDir);
  const { config, token } = loadConfig({ stateDir });
  config.defaultWorkspace = workspace;
  config.limits = { ...config.limits, modelReplyTimeoutMs: 30000, heartbeatTimeoutMs: 60000 };
  const bridge = createBridgeServer({ config, stateDir, protectedRoots: protectedRoots(stateDir) });
  await new Promise((resolve) => bridge.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${bridge.server.address().port}`;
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
  return { base, token, stateDir, bridge, call, workspace };
}

function makePage(bridge, token, workspace, t) {
  const dom = new JSDOM(HTML, { url: 'https://yuanbao.tencent.com/chat', pretendToBeVisual: true, runScripts: 'outside-only' });
  const win = dom.window;
  const doc = win.document;
  t.after(() => dom.window.close());
  Object.defineProperty(win.HTMLElement.prototype, 'offsetParent', { get() { return this.ownerDocument.body; }, configurable: true });
  win.Element.prototype.getBoundingClientRect = function () {
    return { width: 10, height: 10, top: 0, left: 0, right: 10, bottom: 10, x: 0, y: 0, toJSON() {} };
  };
  const store = new Map([
    ['yba_token', token],
    ['yba_base_url', bridge.base],
    ['yba_workspace', workspace],
    ['yba_agent_mode', true]
  ]);
  win.GM_getValue = (key, fallback) => (store.has(key) ? store.get(key) : fallback);
  win.GM_setValue = (key, value) => { store.set(key, value); };
  win.GM_registerMenuCommand = () => {};
  win.prompt = () => token;
  win.confirm = () => true;
  win.GM_xmlhttpRequest = (options) => {
    fetch(options.url, {
      method: options.method,
      headers: options.headers,
      body: options.data,
      signal: AbortSignal.timeout(options.timeout || 15000)
    }).then(async (response) => {
      options.onload({ status: response.status, responseText: await response.text() });
    }).catch((error) => {
      if (error.name === 'TimeoutError') options.ontimeout();
      else options.onerror();
    });
  };
  const chat = doc.getElementById('chat');
  const input = doc.querySelector('.ql-editor');
  function append(role, text) {
    const item = doc.createElement('div');
    item.className = `agent-chat__list__item agent-chat__list__item--${role}`;
    const bubble = doc.createElement('div');
    bubble.className = 'agent-chat__bubble__content';
    bubble.textContent = text;
    item.appendChild(bubble);
    chat.appendChild(item);
    return item;
  }
  doc.getElementById('yuanbao-send-btn').addEventListener('click', () => {
    const text = input.textContent || '';
    if (!text.trim()) return;
    append('human', text);
    input.textContent = '';
    input.dispatchEvent(new win.Event('input', { bubbles: true }));
  });
  win.eval(SOURCES);
  return { dom, win, doc, store, input, append };
}

async function waitFor(check, timeout = 15000) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    const value = await check();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('timed out');
}

function startFakeModel(page, bridge, responder) {
  let index = 0;
  const seen = new Set();
  const timer = setInterval(async () => {
    const taskId = page.win.__YBA__.state.taskId;
    if (!taskId) return;
    try {
      const response = await bridge.call('GET', `/agent/tasks/${taskId}/model-request?wait=0`);
      if (response.status !== 200 || !response.body.requestId) return;
      const marker = `【YBA-INTERNAL:${taskId}:${response.body.requestId}】`;
      if (!page.win.YBADom.findAnchor(marker)) return;
      if (seen.has(response.body.requestId)) return;
      seen.add(response.body.requestId);
      const text = responder(response.body, index++);
      if (text) page.append('ai', text);
    } catch {}
  }, 100);
  return () => clearInterval(timer);
}

test('userscript intercepts a local task, relays a model reply and leaves no draft', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yba-us-ws-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const bridge = await startBridge(t, root);
  fs.writeFileSync(path.join(root, 'in.txt'), 'order T-1 total 76');
  const page = makePage(bridge, bridge.token, root, t);
  const stopModel = startFakeModel(page, bridge, () => '订单：T-1\n合计：76元');
  t.after(() => stopModel());
  page.input.textContent = '读取 in.txt，提取订单编号并计算合计，写入 out.txt。严格两行：订单：<编号> 和 合计：<金额>元。';
  page.doc.getElementById('yuanbao-send-btn').click();
  await waitFor(() => page.win.__YBA__.state.taskId);
  const taskId = page.win.__YBA__.state.taskId;
  try {
    await waitFor(async () => {
      const response = await bridge.call('GET', `/agent/tasks/${taskId}`);
      return response.body.task.state === 'completed';
    });
  } catch (error) {
    const task = await bridge.call('GET', `/agent/tasks/${taskId}`);
    const events = await bridge.call('GET', `/agent/tasks/${taskId}/events?cursor=0&wait=0`);
    console.error('DEBUG transform', JSON.stringify({ task: task.body.task, events: events.body.events, panel: page.doc.getElementById('yba-agent-events')?.textContent, state: page.win.__YBA__.state }));
    throw error;
  }
  assert.equal(fs.readFileSync(path.join(root, 'out.txt'), 'utf8'), '订单：T-1\n合计：76元');
  assert.equal((page.input.textContent || '').trim(), '');
});

test('userscript executes an open action loop and edits the file', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yba-us-open-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const bridge = await startBridge(t, root);
  fs.writeFileSync(path.join(root, 'a.txt'), 'const foo = 1;\n');
  const page = makePage(bridge, bridge.token, root, t);
  const stopModel = startFakeModel(page, bridge, (request, index) => {
    if (index === 0) return JSON.stringify({ request_id: request.requestId, action: 'tool', tool: 'read_file', args: { path: 'a.txt' } });
    if (index === 1) return JSON.stringify({ request_id: request.requestId, action: 'tool', tool: 'edit_file', args: { path: 'a.txt', edits: [{ old_str: 'foo', new_str: 'bar' }] } });
    return JSON.stringify({ request_id: request.requestId, action: 'finish', summary: 'done' });
  });
  t.after(() => stopModel());
  page.input.textContent = '找到 foo 改成 bar';
  page.doc.getElementById('yuanbao-send-btn').click();
  await waitFor(() => page.win.__YBA__.state.taskId);
  const taskId = page.win.__YBA__.state.taskId;
  await waitFor(async () => {
    const response = await bridge.call('GET', `/agent/tasks/${taskId}`);
    return response.body.task.state === 'completed';
  }, 35000);
  assert.equal(fs.readFileSync(path.join(root, 'a.txt'), 'utf8'), 'const bar = 1;\n');
});

test('userscript does not intercept ordinary chat and keeps input when the bridge is offline', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yba-us-guard-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const bridge = await startBridge(t, root);
  const page = makePage(bridge, bridge.token, root, t);
  page.input.textContent = '你好';
  page.doc.getElementById('yuanbao-send-btn').click();
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(page.win.__YBA__.state.taskId, '');
  assert.equal(page.doc.querySelectorAll('.agent-chat__list__item--human').length, 1);
  page.store.set('yba_base_url', 'http://127.0.0.1:1');
  page.win.__YBA__.state.running = false;
  page.input.textContent = '读取 a.txt';
  page.doc.getElementById('yuanbao-send-btn').click();
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal((page.input.textContent || '').trim(), '读取 a.txt');
});
