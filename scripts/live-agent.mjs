import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { loadConfig, protectedRoots } from '../bridge/config.js';
import { createBridgeServer } from '../bridge/server.js';

const edgeCandidates = [
  process.env.YB_EDGE_PATH,
  path.join(process.env['PROGRAMFILES(X86)'] || 'C:/Program Files (x86)', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
  path.join(process.env.PROGRAMFILES || 'C:/Program Files', 'Microsoft', 'Edge', 'Application', 'msedge.exe')
].filter(Boolean);
const profile = path.join(process.env.LOCALAPPDATA || os.homedir(), 'yb-browser-live', 'edge-profile');
const userscriptSource = await readFile(new URL('../userscript/dist/yuanbao-local-agent.user.js', import.meta.url), 'utf8');

async function waitFor(label, check, timeout = 120000) {
  const until = Date.now() + timeout;
  while (Date.now() < until) {
    const value = await check();
    if (value) return value;
    await delay(250);
  }
  throw new Error(`Timed out: ${label}`);
}

class CDP {
  constructor(socket) {
    this.socket = socket;
    this.nextId = 0;
    this.pending = new Map();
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
        Promise.resolve(this.onBinding(message.params)).catch(() => {});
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
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`CDP timeout: ${method}`)); }, 15000);
      this.pending.set(id, { resolve, reject, timer });
      this.socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }
  async evaluate(expression, sessionId) {
    const result = await this.call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId);
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
    return result.result.value;
  }
}

let browser;
let socket;
let cdp;
let bridge;
let work;
try {
  let edge;
  for (const candidate of edgeCandidates) {
    try { await access(candidate); edge = candidate; break; } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  if (!edge) throw new Error('Edge not found');
  await access(profile);
  work = await mkdtemp(path.join(os.tmpdir(), 'yba-live-agent-'));
  const workspace = path.join(work, 'workspace');
  const stateDir = path.join(work, 'state');
  await import('node:fs/promises').then(({ mkdir }) => mkdir(workspace).then(() => mkdir(stateDir)));
  const fixtureId = 'TEST-' + Math.random().toString(36).slice(2, 10).toUpperCase();
  await writeFile(path.join(workspace, 'task-input.txt'), `虚构订单验收文本\n订单编号：${fixtureId}\n商品A：3件，每件7元\n商品B：5件，每件11元\n以上均为虚构内容。`, 'utf8');
  await writeFile(path.join(workspace, 'demo.ts'), 'const foo = 1;\nexport default foo;\n', 'utf8');
  await writeFile(path.join(workspace, 'demo.js'), 'console.log("SHELL_OK");\n', 'utf8');

  const { config, token } = loadConfig({ stateDir });
  config.defaultWorkspace = workspace;
  config.port = 0;
  config.limits = { ...config.limits, modelReplyTimeoutMs: 120000, heartbeatTimeoutMs: 120000 };
  bridge = createBridgeServer({ config, stateDir, protectedRoots: protectedRoots(stateDir) });
  await new Promise((resolve) => bridge.server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${bridge.server.address().port}`;
  const headers = { authorization: `Bearer ${token}`, 'x-yba': '1', 'content-type': 'application/json' };
  async function call(method, route, body) {
    const response = await fetch(`${baseUrl}${route}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  }

  await rm(path.join(profile, 'DevToolsActivePort'), { force: true });
  browser = spawn(edge, [
    '--headless=new', `--user-data-dir=${profile}`, '--remote-debugging-port=0',
    '--remote-debugging-address=127.0.0.1', '--disable-extensions', '--no-first-run',
    '--no-default-browser-check', '--window-size=1280,960', 'about:blank'
  ], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let devtools;
  let log = '';
  browser.stderr.on('data', (chunk) => {
    log += chunk.toString();
    const match = /DevTools listening on (ws:\/\/[^\s]+)/.exec(log);
    if (match) devtools = match[1];
  });
  await waitFor('CDP endpoint', async () => {
    if (devtools) return true;
    try {
      const [port, endpoint] = (await readFile(path.join(profile, 'DevToolsActivePort'), 'utf8')).trim().split(/\r?\n/);
      devtools = `ws://127.0.0.1:${port}${endpoint}`;
      return true;
    } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
  });
  socket = new WebSocket(devtools);
  await Promise.race([once(socket, 'open'), delay(10000).then(() => { throw new Error('CDP open timeout'); })]);
  cdp = new CDP(socket);
  const { targetId } = await cdp.call('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await cdp.call('Target.attachToTarget', { targetId, flatten: true });
  const evaluate = (expression) => cdp.evaluate(expression, sessionId);
  await cdp.call('Runtime.enable', {}, sessionId);
  await cdp.call('Page.enable', {}, sessionId);
  await cdp.call('Page.navigate', { url: 'https://yuanbao.tencent.com/' }, sessionId);
  await waitFor('Yuanbao input', () => evaluate('document.readyState === "complete" && !!document.querySelector(".ql-editor[contenteditable=true]")'), 30000);
  const loggedOut = await evaluate('/(?:^|\\n)未登录(?:\\n|$)/.test(document.body.innerText)');
  if (loggedOut) throw new Error('LOGIN_REQUIRED: sign in in the dedicated profile first');

  await cdp.call('Runtime.addBinding', { name: 'ybaRequest' }, sessionId);
  cdp.onBinding = async (params) => {
    if (params.name !== 'ybaRequest') return;
    const request = JSON.parse(params.payload);
    let response;
    try {
      const result = await fetch(request.url, {
        method: request.method,
        headers: request.headers,
        body: request.data,
        signal: AbortSignal.timeout(request.timeout || 15000)
      });
      response = { status: result.status, responseText: await result.text() };
    } catch (error) {
      response = { error: error.message };
    }
    await evaluate(`(() => {
      const callback = window.__ybaReplies && window.__ybaReplies.get(${request.id});
      if (callback) callback(${JSON.stringify(response)});
    })()`);
  };

  await evaluate(`(() => {
    const store = new Map([
      ['yba_token', ${JSON.stringify(token)}],
      ['yba_base_url', ${JSON.stringify(baseUrl)}],
      ['yba_workspace', ${JSON.stringify(workspace)}],
      ['yba_agent_mode', true]
    ]);
    window.GM_getValue = (key, fallback) => store.has(key) ? store.get(key) : fallback;
    window.GM_setValue = (key, value) => store.set(key, value);
    window.GM_registerMenuCommand = () => {};
    window.__ybaReplies = new Map();
    let serial = 0;
    window.GM_xmlhttpRequest = (options) => {
      const id = ++serial;
      window.__ybaReplies.set(id, (response) => {
        window.__ybaReplies.delete(id);
        if (response.error) options.onerror();
        else options.onload(response);
      });
      window.ybaRequest(JSON.stringify({
        id,
        method: options.method,
        url: options.url,
        headers: options.headers,
        data: options.data,
        timeout: options.timeout
      }));
    };
  })()`);
  await evaluate(userscriptSource);
  await waitFor('local agent panel', () => evaluate('!!document.getElementById("yba-agent-panel")'), 10000);

  async function submitTask(text) {
    const before = await call('GET', '/agent/tasks');
    const beforeIds = new Set((before.body.tasks || []).map((task) => task.id));
    await evaluate(`(() => {
      const input = document.querySelector('.ql-editor[contenteditable=true]');
      window.YBADom.setInputValue(input, ${JSON.stringify(text)});
    })()`);
    await delay(500);
    await evaluate(`(() => { document.getElementById('yuanbao-send-btn').click(); })()`);
    let task = null;
    try {
      await waitFor('task created', async () => {
        const response = await call('GET', '/agent/tasks');
        task = (response.body.tasks || []).find((item) => !beforeIds.has(item.id) && item.text === text);
        return task || null;
      }, 20000);
    } catch (error) {
      const diag = await evaluate(`(() => ({
        input: document.querySelector('.ql-editor[contenteditable=true]')?.innerText || '',
        panel: document.getElementById('yba-agent-events')?.innerText || '',
        status: document.getElementById('yba-agent-status')?.innerText || '',
        state: window.__YBA__?.state || null
      }))()`);
      console.error('DEBUG submit', JSON.stringify(diag));
      throw error;
    }
    await waitFor('task terminal', async () => {
      const response = await call('GET', `/agent/tasks/${task.id}`);
      if (['completed', 'failed', 'paused', 'cancelled', 'interrupted'].includes(response.body.task.state)) {
        task = response.body.task;
        return task;
      }
      return null;
    }, 180000);
    const events = await call('GET', `/agent/tasks/${task.id}/events?cursor=0&wait=0`);
    return { task, events: events.body.events, panel: await evaluate('document.getElementById("yba-agent-events")?.innerText || ""') };
  }

  const transformText = '读取 task-input.txt，提取订单编号并计算两项商品的总金额，写入 task-output.txt。输出文件严格为两行：订单：<实际订单编号> 和 合计：<实际计算的金额>元。必须先读取原文件再写入，完成后报告。';
  const transform = await submitTask(transformText);
  if (transform.task.state !== 'completed') throw new Error(`transform did not complete: ${JSON.stringify(transform.task)} panel=${transform.panel}`);
  const transformOutput = (await readFile(path.join(workspace, 'task-output.txt'), 'utf8')).replace(/\r\n/g, '\n').trim();
  if (transformOutput !== `订单：${fixtureId}\n合计：76元`) throw new Error(`transform output mismatch: ${JSON.stringify(transformOutput)}`);
  console.log('LIVE PASS transform', JSON.stringify({ fixtureId, state: transform.task.state, steps: transform.task.step }));

  const openText = '找到 demo.ts 里的 foo 改成 bar';
  const open = await submitTask(openText);
  if (open.task.state !== 'completed') throw new Error(`open loop did not complete: ${JSON.stringify(open.task)} events=${JSON.stringify(open.events)} panel=${open.panel}`);
  const demo = await readFile(path.join(workspace, 'demo.ts'), 'utf8');
  if (!demo.includes('bar') || demo.includes('foo')) throw new Error(`open loop edit mismatch: ${JSON.stringify(demo)}`);
  console.log('LIVE PASS open loop', JSON.stringify({ state: open.task.state, steps: open.task.step }));

  const shell = await submitTask('运行 node demo.js');
  if (shell.task.state !== 'completed' || !String(shell.task.result).includes('SHELL_OK')) {
    throw new Error(`shell task did not complete: ${JSON.stringify(shell.task)} events=${JSON.stringify(shell.events)} panel=${shell.panel}`);
  }
  console.log('LIVE PASS shell', JSON.stringify({ state: shell.task.state, result: shell.task.result }));

  const screenshotDir = await mkdtemp(path.join(os.tmpdir(), 'yb-live-agent-results-'));
  const shot = await cdp.call('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false }, sessionId);
  await writeFile(path.join(screenshotDir, 'live-agent.png'), Buffer.from(shot.data, 'base64'));
  await writeFile(path.join(screenshotDir, 'result.json'), JSON.stringify({
    realModelTested: true,
    fixtureId,
    transform: { task: transform.task, output: transformOutput, events: transform.events },
    openLoop: { task: open.task, file: demo, events: open.events },
    shell: { task: shell.task, events: shell.events }
  }, null, 2));
  console.log('Evidence:', screenshotDir);
} finally {
  if (cdp?.socket.readyState === WebSocket.OPEN) {
    try { await cdp.call('Browser.close'); } catch {}
    cdp.socket.close();
  }
  if (browser && browser.exitCode === null) {
    browser.kill('SIGTERM');
    await Promise.race([once(browser, 'exit'), delay(3000)]);
    if (browser.exitCode === null) browser.kill('SIGKILL');
  }
  if (bridge) await new Promise((resolve) => bridge.server.close(resolve));
  if (work) await rm(work, { recursive: true, force: true, maxRetries: 5 }).catch(() => {});
}
