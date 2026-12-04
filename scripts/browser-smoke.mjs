import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { access, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const project = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const liveYuanbao = process.argv.includes('--live-yuanbao');
const headful = process.argv.includes('--headful');
const python = path.join(project, 'venv', 'Scripts', 'python.exe');
const edgeCandidates = [
  process.env.YB_EDGE_PATH,
  path.join(process.env['PROGRAMFILES(X86)'] || 'C:/Program Files (x86)', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
  path.join(process.env.PROGRAMFILES || 'C:/Program Files', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
].filter(Boolean);

async function waitFor(label, check, timeout = 10000) {
  const until = Date.now() + timeout;
  while (Date.now() < until) {
    const result = await check();
    if (result) return result;
    await delay(40);
  }
  throw new Error(`Timed out: ${label}`);
}

async function reservePort() {
  const server = net.createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return port;
}

class CDP {
  constructor(socket) {
    this.socket = socket;
    this.nextId = 0;
    this.pending = new Map();
    this.errors = [];
    this.logs = [];
    socket.addEventListener('message', (event) => {
      const message = JSON.parse(event.data);
      if (message.id) {
        const pending = this.pending.get(message.id);
        if (!pending) return;
        this.pending.delete(message.id);
        clearTimeout(pending.timer);
        if (message.error) pending.reject(new Error(JSON.stringify(message.error)));
        else pending.resolve(message.result);
      } else if (message.method === 'Runtime.bindingCalled' && this.onBinding) {
        Promise.resolve(this.onBinding(message.params, message.sessionId)).catch((error) => {
          this.errors.push(error.stack || String(error));
        });
      } else if (message.method === 'Runtime.exceptionThrown') {
        const details = message.params.exceptionDetails;
        this.errors.push(details.exception?.description || details.text);
      } else if (message.method === 'Log.entryAdded') {
        this.logs.push(message.params.entry);
      }
    });
    socket.addEventListener('error', () => {});
    socket.addEventListener('close', () => {
      for (const pending of this.pending.values()) {
        clearTimeout(pending.timer);
        pending.reject(new Error('CDP connection closed'));
      }
      this.pending.clear();
    });
  }

  call(method, params = {}, sessionId) {
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout: ${method}`));
      }, 10000);
      this.pending.set(id, { resolve, reject, timer });
      this.socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }

  async evaluate(expression, sessionId) {
    const result = await this.call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId);
    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
    }
    return result.result.value;
  }
}

async function stopOwned(child, timeout = 5000) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit');
  child.kill('SIGTERM');
  const graceful = await Promise.race([exited.then(() => true), delay(timeout).then(() => false)]);
  if (!graceful) {
    child.kill('SIGKILL');
    await Promise.race([exited, delay(3000)]);
  }
}

async function runLiveYuanbao({ cdp, sessionId, baseUrl, token, sandbox }) {
  const evaluatePage = (expression) => cdp.evaluate(expression, sessionId);
  const fixtureId = 'TEST-' + Math.random().toString(36).slice(2, 10).toUpperCase();
  await writeFile(path.join(sandbox, 'task-input.txt'), `虚构订单验收文本\n订单编号：${fixtureId}\n商品A：3件，每件7元\n商品B：5件，每件11元\n以上均为虚构内容。`, 'utf8');
  await cdp.call('Page.navigate', { url: 'https://yuanbao.tencent.com/' }, sessionId);
  await waitFor('live Yuanbao input', () => evaluatePage('document.readyState === "complete" && !!document.querySelector(".ql-editor[contenteditable=true]")'), 30000);
  const needsLogin = () => evaluatePage('/(?:^|\\n)未登录(?:\\n|$)/.test(document.body.innerText)');
  if (await needsLogin()) {
    if (!headful) throw new Error('LOGIN_REQUIRED: run --live-yuanbao --headful and sign in personally in the isolated Edge window.');
    console.log('LOGIN_REQUIRED: 请在独立 Edge 窗口自行登录；本脚本不会读取既有会话，登录完成后只执行临时测试任务。');
    await waitFor('user sign-in in isolated browser', async () => {
      if (await needsLogin()) { await delay(500); return false; }
      return true;
    }, 600000);
    await waitFor('input available after login', () => evaluatePage('!!document.querySelector(".ql-editor[contenteditable=true]")'), 10000);
    console.log('LOGIN_READY: starting only the synthetic file task.');
  }
  const { frameTree } = await cdp.call('Page.getFrameTree', {}, sessionId);
  const { executionContextId } = await cdp.call('Page.createIsolatedWorld', { frameId: frameTree.frame.id, worldName: 'yb-authorized-test' }, sessionId);
  const evaluate = async (expression) => {
    const response = await cdp.call('Runtime.evaluate', { expression, contextId: executionContextId, awaitPromise: true, returnByValue: true }, sessionId);
    if (response.exceptionDetails) throw new Error(response.exceptionDetails.exception?.description || response.exceptionDetails.text);
    return response.result.value;
  };
  const calls = [];
  await cdp.call('Runtime.addBinding', { name: 'ybRequest', executionContextId }, sessionId);
  cdp.onBinding = async (event) => {
    if (event.name !== 'ybRequest' || event.executionContextId !== executionContextId) return;
    const request = JSON.parse(event.payload);
    assert.ok(request.url.startsWith(baseUrl + '/'), 'Only isolated loopback service is allowed');
    const pathname = new URL(request.url).pathname;
    assert.ok(['/health', '/config', '/exec', '/loop-reset'].includes(pathname));
    let response;
    try {
      const result = await fetch(request.url, {
        method: request.method, body: request.data,
        headers: { 'Content-Type': 'application/json', 'X-Bridge-Token': token },
        signal: AbortSignal.timeout(request.timeout || 130000),
      });
      response = { status: result.status, responseText: await result.text() };
      if (pathname === '/exec') {
        const body = JSON.parse(request.data);
        calls.push({ tool: body.tool, args: body.args, response: JSON.parse(response.responseText) });
        console.log('LIVE TOOL', body.tool, JSON.stringify(body.args), '=>', response.status);
      }
    } catch (error) {
      response = { error: error.message };
    }
    await evaluate(`window.__ybReplies.get(${request.id})?.(${JSON.stringify(response)})`);
  };
  await evaluate(`(() => {
    const store = new Map([['yb_token', 'isolated-test-placeholder'], ['yb_cfg', { baseUrl: ${JSON.stringify(baseUrl)}, agentMode: true }]]);
    window.GM_getValue = (k, d) => store.has(k) ? store.get(k) : d;
    window.GM_setValue = (k, v) => store.set(k, v);
    window.GM_registerMenuCommand = () => {};
    window.__ybReplies = new Map();
    let serial = 0;
    window.GM_xmlhttpRequest = (options) => {
      const id = ++serial;
      window.__ybReplies.set(id, (response) => {
        window.__ybReplies.delete(id);
        if (response.error) options.onerror(); else options.onload(response);
      });
      window.ybRequest(JSON.stringify({ id, method: options.method, url: options.url, data: options.data, timeout: options.timeout }));
    };
  })()`);
  for (const name of ['parser.js', 'agent.js', 'bridge.js']) {
    await evaluate(await readFile(path.join(project, 'userscript', 'src', name), 'utf8'));
  }
  await waitFor('live bridge connected', () => evaluate('!!window.__YB__?.state.serverCfg'), 10000);
  const task = '读取 task-input.txt，提取订单编号并计算两项商品的总金额，写入 task-output.txt。输出文件严格为两行：订单：<实际订单编号> 和 合计：<实际计算的金额>元。必须先读取原文件再写入，完成后报告。';
  await evaluate(`(() => {
    const input = document.querySelector('.ql-editor[contenteditable=true]');
    input.focus(); document.execCommand('insertText', false, ${JSON.stringify(task)});
    document.getElementById('yb-agent-run').click();
  })()`);
  let snapshot;
  let summarySnapshot;
  let previous = '';
  try {
    await waitFor('real model multi-step task', async () => {
      snapshot = await evaluate(`(() => {
        const task = window.__YB__.state.task;
        return { status: task?.status, count: task?.toolCount, busy: window.__YB__.state.busy,
          draft: document.querySelector('.ql-editor')?.innerText,
          panel: document.getElementById('yb-panel')?.innerText,
          reply: Array.from(document.querySelectorAll('.agent-chat__list__item--ai, [data-speaker="ai"]')).slice(-1).map(el => el.innerText).join(''),
          notices: Array.from(document.querySelectorAll('[role="dialog"]')).map(el => el.innerText.slice(0, 1000)) };
      })()`);
      const summary = JSON.stringify(snapshot);
      if (summary !== previous) { console.log('LIVE STATE', summary); previous = summary; }
      return ['completed', 'failed', 'paused', 'cancelled'].includes(snapshot.status) && !snapshot.busy;
    }, 180000);
    assert.equal(snapshot.status, 'completed', 'Real model did not finish the task');
    const content = (await readFile(path.join(sandbox, 'task-output.txt'), 'utf8')).replace(/\r\n/g, '\n').trim();
    assert.equal(content, `订单：${fixtureId}\n合计：76元`);
    assert.ok(calls.some(call => call.tool === 'read_file' && call.args.path.endsWith('task-input.txt')));
    assert.ok(calls.some(call => call.tool === 'write_file' && call.args.path.endsWith('task-output.txt')));
    assert.ok(calls.some(call => call.tool === 'read_file' && call.args.path.endsWith('task-output.txt')));
    console.log('LIVE PASS real Yuanbao read -> calculate -> write -> read-back verified');
    const inputReadsBefore = calls.filter(call => call.tool === 'read_file' && call.args.path.endsWith('task-input.txt')).length;
    await evaluate(`(() => {
      const input = document.querySelector('.ql-editor[contenteditable=true]');
      input.focus(); document.execCommand('selectAll'); document.execCommand('delete');
      document.execCommand('insertText', false, '读取 task-input.txt 并总结');
      document.getElementById('yb-agent-run').click();
    })()`);
    await waitFor('real model summary task', async () => {
      summarySnapshot = await evaluate(`(() => {
        const task = window.__YB__.state.task;
        return { status: task?.status, count: task?.toolCount, busy: window.__YB__.state.busy,
          draft: document.querySelector('.ql-editor')?.innerText,
          panel: document.getElementById('yb-panel')?.innerText,
          reply: Array.from(document.querySelectorAll('.agent-chat__list__item--ai, [data-speaker="ai"]')).slice(-1).map(el => el.innerText).join('') };
      })()`);
      return ['completed', 'failed', 'paused', 'cancelled'].includes(summarySnapshot.status) && !summarySnapshot.busy;
    }, 180000);
    assert.equal(summarySnapshot.status, 'completed', 'Real model did not finish the summary task');
    const inputReadsAfter = calls.filter(call => call.tool === 'read_file' && call.args.path.endsWith('task-input.txt')).length;
    assert.equal(inputReadsAfter, inputReadsBefore + 1);
    assert.ok(summarySnapshot.reply.trim().length > 0, 'Summary reply was empty');
    console.log('LIVE PASS real Yuanbao local read + model summary, no local write');
  } finally {
    const resultDir = await mkdtemp(path.join(os.tmpdir(), 'yb-live-results-'));
    const screenshot = await cdp.call('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false }, sessionId);
    await writeFile(path.join(resultDir, 'live-yuanbao.png'), Buffer.from(screenshot.data, 'base64'));
    await writeFile(path.join(resultDir, 'result.json'), JSON.stringify({ realModelTested: true, fixtureId, calls, snapshot, summarySnapshot }, null, 2));
    console.log('Live evidence:', resultDir);
    await evaluate('window.__YB__.stopTask()');
  }
}

let work;
let server;
let browser;
let cdp;
let serviceLog = '';
let screenshotDir;

try {
  let edge;
  for (const candidate of edgeCandidates) {
    try { await access(candidate); edge = candidate; break; } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  if (!edge) throw new Error('Microsoft Edge not found; set YB_EDGE_PATH to its executable.');
  await access(python);
  const liveRoot = liveYuanbao ? path.join(process.env.LOCALAPPDATA || os.homedir(), 'yb-browser-live') : null;
  if (liveRoot) {
    if (process.argv.includes('--reset-profile')) {
      await rm(path.join(liveRoot, 'edge-profile'), { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
    await mkdir(liveRoot, { recursive: true });
  }
  work = await mkdtemp(path.join(os.tmpdir(), 'yb-browser-smoke-'));
  const sandbox = path.join(work, 'sandbox');
  const stateDir = path.join(work, 'state');
  const profile = liveRoot ? path.join(liveRoot, 'edge-profile') : path.join(work, 'edge-profile');
  await Promise.all([mkdir(sandbox), mkdir(stateDir), mkdir(profile, { recursive: true })]);
  await rm(path.join(profile, 'DevToolsActivePort'), { force: true });
  if (liveRoot) { console.log('LIVE PROFILE (reused for this dedicated test account only):', profile); }
  const port = await reservePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  server = spawn(python, ['-m', 'server.app'], {
    cwd: project,
    env: { ...process.env, YB_PORT: String(port), YB_SANDBOX_ROOTS: sandbox, YB_STATE_DIR: stateDir, PYTHONIOENCODING: 'utf-8' },
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  server.stdout.on('data', (chunk) => { serviceLog = (serviceLog + chunk.toString()).slice(-12000); });
  server.stderr.on('data', (chunk) => { serviceLog = (serviceLog + chunk.toString()).slice(-12000); });
  let serverSpawnError;
  server.on('error', (error) => { serverSpawnError = error; });
  await waitFor('isolated service readiness', async () => {
    if (serverSpawnError) throw serverSpawnError;
    if (server.exitCode !== null) throw new Error('Isolated service exited before readiness.');
    try {
      const response = await fetch(`${baseUrl}/health`, { signal: AbortSignal.timeout(700) });
      return response.ok && (await response.json()).ok;
    } catch (error) {
      if (error.name === 'TimeoutError' || error.cause?.code === 'ECONNREFUSED') return false;
      throw error;
    }
  });
  const token = (await readFile(path.join(stateDir, 'token'), 'utf8')).trim();
  let devtools;
  let browserSpawnError;
  let browserLog = '';
  browser = spawn(edge, [
    ...(headful ? [] : ['--headless=new']), `--user-data-dir=${profile}`, '--remote-debugging-port=0',
    '--remote-debugging-address=127.0.0.1', '--disable-extensions', '--no-first-run',
    '--no-default-browser-check', '--window-size=1280,960', 'about:blank',
  ], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  browser.stderr.on('data', (chunk) => {
    browserLog = (browserLog + chunk.toString()).slice(-10000);
    const match = /DevTools listening on (ws:\/\/[^\s]+)/.exec(browserLog);
    if (match) devtools = match[1];
  });
  browser.stdout.on('data', () => {});
  browser.on('error', (error) => { browserSpawnError = error; });
  await waitFor('isolated Edge CDP endpoint', async () => {
    if (browserSpawnError) throw browserSpawnError;
    if (browser.exitCode !== null) throw new Error('Isolated Edge exited before CDP readiness.');
    if (devtools) return true;
    try {
      const [debugPort, endpoint] = (await readFile(path.join(profile, 'DevToolsActivePort'), 'utf8')).trim().split(/\r?\n/);
      devtools = `ws://127.0.0.1:${debugPort}${endpoint}`;
      return true;
    } catch (error) {
      if (error.code === 'ENOENT') return false;
      throw error;
    }
  });
  const socket = new WebSocket(devtools);
  await Promise.race([once(socket, 'open'), delay(10000).then(() => { throw new Error('CDP WebSocket open timeout'); })]);
  cdp = new CDP(socket);
  const { targetId } = await cdp.call('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await cdp.call('Target.attachToTarget', { targetId, flatten: true });
  const evaluate = (expression) => cdp.evaluate(expression, sessionId);
  await cdp.call('Runtime.enable', {}, sessionId);
  await cdp.call('Page.enable', {}, sessionId);
  await cdp.call('Log.enable', {}, sessionId);
  await cdp.call('Emulation.setDeviceMetricsOverride', { width: 1280, height: 960, deviceScaleFactor: 1, mobile: false }, sessionId);
  if (liveYuanbao) {
    await runLiveYuanbao({ cdp, sessionId, baseUrl, token, sandbox });
  } else {
  await cdp.call('Page.navigate', { url: `${baseUrl}/mock` }, sessionId);
  await waitFor('mock chat rendered', () => evaluate('document.readyState === "complete" && !!document.querySelector("button.send")'));
  await evaluate(`(() => {
    const cfg = {
      baseUrl: ${JSON.stringify(baseUrl)}, agentMode: true, completeQuietMs: 40,
      autoSendDelayMs: 10, hardTimeoutMs: 5000,
      selectors: { chatRoot: '#chat', input: 'textarea', sendButton: 'button.send', message: '.msg', userMessage: '.user', assistantMessage: '.assistant' }
    };
    const store = new Map([['yb_token', ${JSON.stringify(token)}], ['yb_cfg', cfg]]);
    window.GM_getValue = (key, fallback) => store.has(key) ? store.get(key) : fallback;
    window.GM_setValue = (key, value) => store.set(key, value);
    window.GM_registerMenuCommand = () => {};
    window.GM_xmlhttpRequest = (options) => {
      fetch(options.url, {
        method: options.method, headers: options.headers, body: options.data,
        signal: AbortSignal.timeout(options.timeout || 10000)
      }).then(async response => options.onload({ status: response.status, responseText: await response.text() }))
        .catch(error => error.name === 'TimeoutError' ? options.ontimeout() : options.onerror());
    };
    window.__smokeSent = [];
    window.__smokeSilent = false;
    const original = document.querySelector('button.send');
    const send = original.cloneNode(true);
    original.replaceWith(send);
    send.addEventListener('click', () => {
      const input = document.querySelector('textarea');
      const text = input.value;
      if (!text.trim()) return;
      window.__smokeSent.push(text);
      input.value = '';
      const user = document.createElement('div');
      user.className = 'msg user';
      user.textContent = text;
      document.getElementById('chat').appendChild(user);
      if (!window.__smokeSilent) {
        const reply = document.createElement('div');
        reply.className = 'msg assistant';
        reply.textContent = '(smoke stub) 已收到本地桥反馈；文件操作以本地执行记录为准。';
        document.getElementById('chat').appendChild(reply);
      }
    });
    document.querySelector('h3').textContent = '本地 Agent · 独立浏览器验收';
    document.querySelector('p').textContent = '临时沙箱 / 真实文件服务 / 模型为测试 stub，不代表真实元宝模型验证。';
    const favicon = document.createElement('link');
    favicon.rel = 'icon'; favicon.href = 'data:,'; document.head.appendChild(favicon);
  })()`);
  for (const name of ['parser.js', 'agent.js', 'bridge.js']) {
    await evaluate(await readFile(path.join(project, 'userscript', 'src', name), 'utf8'));
  }
  await waitFor('Agent connected', () => evaluate('!!window.__YB__?.state.serverCfg && !!document.getElementById("yb-agent")'));
  const checks = [];
  const pass = (name) => { checks.push(name); console.log(`PASS ${name}`); };

  async function submit(text, { draft, expect = 'completed' } = {}) {
    const before = await evaluate('window.__smokeSent.length');
    await evaluate(`(() => {
      const input = document.querySelector('textarea');
      input.value = ${JSON.stringify(text)};
      input.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('button.send').click();
      ${draft === undefined ? '' : `input.value = ${JSON.stringify(draft)}; input.dispatchEvent(new Event('input', { bubbles: true }));`}
    })()`);
    await waitFor(`task terminal: ${text.slice(0, 30)}`, () => evaluate(`(() => {
      const s = window.__YB__.state;
      return s.task && !s.busy && ['completed', 'failed', 'paused', 'cancelled'].includes(s.task.status);
    })()`));
    const status = await evaluate('window.__YB__.state.task.status');
    assert.equal(status, expect, await evaluate('document.getElementById("yb-agent-result").textContent'));
    if (draft === undefined && status === 'completed') {
      await waitFor('result feedback sent', () => evaluate(`window.__smokeSent.length > ${before} && !window.__YB__.state.autoSending`));
    } else if (draft !== undefined) {
      await waitFor('draft feedback preserved', () => evaluate('!!window.__YB__.state.pendingSend'));
    }
    return evaluate('document.getElementById("yb-agent-result").textContent');
  }

  await writeFile(path.join(sandbox, 'fixture.txt'), '真实目录中的测试文件', 'utf8');
  assert.match(await submit('列出当前目录'), /fixture\.txt/);
  pass('directory listing from real service');
  const filename = `smoke-${Date.now()}.txt`;
  const first = '第一版：真实文件写入\n保留尾随空白  \n';
  const created = await submit(`写入 ${filename}，内容为：${first}`);
  assert.match(created, /读回核验通过/);
  assert.equal(await readFile(path.join(sandbox, filename), 'utf8'), first);
  pass('write followed by exact read-back verification');
  const second = '第二版：覆盖后自动备份';
  await submit(`写入 ${filename}，内容为：${second}`);
  assert.equal(await readFile(path.join(sandbox, filename), 'utf8'), second);
  const backups = await readdir(path.join(sandbox, '.trash'));
  assert.equal(backups.length, 1);
  assert.equal(await readFile(path.join(sandbox, '.trash', backups[0]), 'utf8'), first);
  pass('overwrite with original content retained in .trash');
  assert.match(await submit(`读取 ${filename}`), /第二版：覆盖后自动备份/);
  pass('read file from user-facing chat input');
  const outside = path.join(work, 'outside.txt');
  await submit(`写入 ${outside.replaceAll('\\', '/')}，内容为：不应落盘`, { expect: 'failed' });
  await assert.rejects(access(outside), { code: 'ENOENT' });
  assert.match(await evaluate('document.getElementById("yb-agent-result").textContent'), /path_outside_sandbox/);
  pass('sandbox escape rejected without creating a file');
  const draft = '这是用户新写的草稿，不应被工具回填覆盖';
  await submit('列出当前目录', { draft });
  assert.equal(await evaluate('document.querySelector("textarea").value'), draft);
  pass('new user draft preserved while results remain in panel');
  await evaluate(`(() => {
    window.__smokeSilent = true;
    const input = document.querySelector('textarea');
    input.value = '整理工作区文件并生成报告';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('button.send').click();
  })()`);
  await waitFor('complex task waiting for model', () => evaluate('window.__YB__.state.task?.waiting && window.__smokeSent.at(-1)?.includes("本地 Agent 任务") && !window.__YB__.state.autoSending'));
  const late = path.join(sandbox, 'late-should-not-exist.txt');
  const lateCommand = `[[TOOL]] write_file ${JSON.stringify({ path: late.replaceAll('\\', '/'), content: 'late' })} [[/TOOL]]`;
  await evaluate(`(() => {
    document.getElementById('yb-agent-stop').click();
    const reply = document.createElement('div'); reply.className = 'msg assistant';
    reply.textContent = ${JSON.stringify(lateCommand)};
    document.getElementById('chat').appendChild(reply);
  })()`);
  await waitFor('cancelled task stable', () => evaluate('new Promise(resolve => setTimeout(() => resolve(window.__YB__.state.task.status === "cancelled" && !window.__YB__.state.busy), 200))'));
  await assert.rejects(access(late), { code: 'ENOENT' });
  pass('stop prevents a late assistant write request');
  assert.deepEqual(cdp.errors, [], 'Browser runtime exceptions');
  const expectedDenials = cdp.logs.filter((entry) => entry.level === 'error'
    && entry.source === 'network' && entry.url === `${baseUrl}/exec`
    && entry.text.includes('403 (Forbidden)'));
  assert.equal(expectedDenials.length, 1, 'Exactly one expected sandbox rejection');
  const unexpectedLogs = cdp.logs.filter((entry) => entry.level === 'error'
    && !entry.url?.endsWith('/favicon.ico') && !expectedDenials.includes(entry));
  assert.deepEqual(unexpectedLogs, [], 'Browser error logs');
  pass('no browser runtime exceptions or unexpected console errors');
  await evaluate(`(() => {
    document.querySelectorAll('#chat .msg').forEach(el => el.remove());
    const item = document.createElement('div'); item.className = 'msg assistant';
    item.textContent = '浏览器验收通过：列目录、读写、覆盖备份、沙箱拒绝、草稿保护、停止迟到调用。';
    document.getElementById('chat').appendChild(item);
    document.querySelector('textarea').value = '读取 ' + ${JSON.stringify(filename)};
  })()`);
  screenshotDir = await mkdtemp(path.join(os.tmpdir(), 'yb-browser-smoke-results-'));
  const screenshotPath = path.join(screenshotDir, 'agent-smoke.png');
  const screenshot = await cdp.call('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false }, sessionId);
  await writeFile(screenshotPath, Buffer.from(screenshot.data, 'base64'));
  await writeFile(path.join(screenshotDir, 'result.json'), JSON.stringify({ checks, screenshot: screenshotPath, realModelTested: false, runtimeErrors: cdp.errors.length, unexpectedBrowserErrors: unexpectedLogs.length }, null, 2));
  console.log(`Screenshot: ${screenshotPath}`);
  console.log(`${checks.length} browser checks passed. Model responses were a deterministic test stub, not live Yuanbao.`);
  if (process.argv.includes('--inspect-yuanbao')) {
    const publicTarget = await cdp.call('Target.createTarget', { url: 'about:blank' });
    const publicSession = await cdp.call('Target.attachToTarget', { targetId: publicTarget.targetId, flatten: true });
    await cdp.call('Page.enable', {}, publicSession.sessionId);
    const navigation = await cdp.call('Page.navigate', { url: 'https://yuanbao.tencent.com/' }, publicSession.sessionId);
    if (navigation.errorText) {
      console.log(`Public Yuanbao page unavailable: ${navigation.errorText}`);
    } else {
      try {
        await waitFor('public Yuanbao DOM', () => cdp.evaluate('document.readyState === "complete" && (document.querySelector("textarea, [contenteditable=true], input") || document.body.innerText.length > 20)', publicSession.sessionId), 10000);
        const publicDom = await cdp.evaluate(`(() => {
          const attrs = element => ({ tag: element.tagName, id: element.id, class: String(element.className || ''), type: element.getAttribute('type'), role: element.getAttribute('role'), placeholder: element.getAttribute('placeholder'), label: element.getAttribute('aria-label'), editable: element.getAttribute('contenteditable') });
          return {
            url: location.href, title: document.title,
            inputs: Array.from(document.querySelectorAll('textarea, [contenteditable="true"], input')).slice(0, 15).map(attrs),
            sendCandidates: Array.from(document.querySelectorAll('button[type="submit"], [class*="send"], [aria-label*="发送"], [data-testid*="send"]')).slice(0, 20).map(attrs),
            messageCandidates: Array.from(document.querySelectorAll('[class*="message"], [class*="msg"], [class*="bubble"], [data-role]')).slice(0, 20).map(attrs),
            loginWall: /扫码登录|登录后|立即登录|微信登录/.test(document.body.innerText)
          };
        })()`, publicSession.sessionId);
        await writeFile(path.join(screenshotDir, 'public-dom.json'), JSON.stringify(publicDom, null, 2));
        console.log(`Public Yuanbao DOM (no login, no messages, no bridge injection): ${JSON.stringify(publicDom)}`);
      } catch (error) {
        console.log(`Public Yuanbao DOM inspection unavailable: ${error.message}`);
      }
    }
  }
  }
} catch (error) {
  console.error(error.stack || String(error));
  if (serviceLog) console.error(serviceLog.replace(/值:\s*\S+/g, '值: [redacted]').replace(/Token:\s*\S+/g, 'Token: [redacted]'));
  process.exitCode = 1;
} finally {
  if (cdp?.socket.readyState === WebSocket.OPEN) {
    try { await cdp.call('Browser.close'); } catch (error) {
      if (!String(error.message).includes('connection closed')) console.error(`Browser close: ${error.message}`);
    }
    cdp.socket.close();
  }
  await Promise.all([stopOwned(browser), stopOwned(server)]);
  if (work) {
    try { await rm(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); }
    catch (error) { console.error(`Temporary cleanup failed: ${error.message}`); process.exitCode = 1; }
  }
}
