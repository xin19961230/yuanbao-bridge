import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { access, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const edgeCandidates = [
  process.env.YB_EDGE_PATH,
  path.join(process.env['PROGRAMFILES(X86)'] || 'C:/Program Files (x86)', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
  path.join(process.env.PROGRAMFILES || 'C:/Program Files', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
].filter(Boolean);
const profile = path.join(process.env.LOCALAPPDATA || os.homedir(), 'yb-browser-live', 'edge-profile');

function balancedJsonObjects(text) {
  const objects = [];
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== '{') continue;
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let j = i; j < text.length; j++) {
      const ch = text[j];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') inString = true;
      else if (ch === '{') depth++;
      else if (ch === '}') {
        depth--;
        if (depth === 0) {
          try { objects.push(JSON.parse(text.slice(i, j + 1))); } catch {}
          i = j;
          break;
        }
      }
    }
  }
  return objects;
}

async function waitFor(label, check, timeout = 30000) {
  const until = Date.now() + timeout;
  while (Date.now() < until) {
    const result = await check();
    if (result) return result;
    await delay(200);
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
      if (!message.id) return;
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      clearTimeout(pending.timer);
      if (message.error) pending.reject(new Error(JSON.stringify(message.error)));
      else pending.resolve(message.result);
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
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`CDP timeout: ${method}`)); }, 10000);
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
try {
  let edge;
  for (const candidate of edgeCandidates) {
    try { await access(candidate); edge = candidate; break; } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  if (!edge) throw new Error('Edge not found');
  await access(profile);
  await import('node:fs/promises').then(({ rm }) => rm(path.join(profile, 'DevToolsActivePort'), { force: true }));
  browser = spawn(edge, [
    '--headless=new', `--user-data-dir=${profile}`, '--remote-debugging-port=0',
    '--remote-debugging-address=127.0.0.1', '--disable-extensions', '--no-first-run',
    '--no-default-browser-check', '--window-size=1280,960', 'about:blank',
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
  if (loggedOut) throw new Error('LOGIN_REQUIRED: run with a logged-in dedicated profile');

  const mode = (process.argv[2] || 'read').toLowerCase();
  const cases = {
    read: {
      requestId: 'mr-probe-read',
      task: '读取工作区里的 demo.txt 并总结',
      expected: ['read_file', 'list_files'],
      example: '{"request_id":"mr-probe-read","action":"tool","tool":"read_file","args":{"path":"demo.txt"},"note":"读取输入文件"}'
    },
    search: {
      requestId: 'mr-probe-search',
      task: '在工作区找到 foo 的定义位置',
      expected: ['grep_search', 'glob_files', 'list_files'],
      example: '{"request_id":"mr-probe-search","action":"tool","tool":"grep_search","args":{"query":"foo","path":"."},"note":"定位定义"}'
    },
    edit: {
      requestId: 'mr-probe-edit',
      task: '把 demo.txt 里的 foo 改成 bar',
      expected: ['edit_file', 'write_file'],
      example: '{"request_id":"mr-probe-edit","action":"tool","tool":"edit_file","args":{"path":"demo.txt","edits_ref":"E1"},"note":"替换"}'
    }
  };
  const probe = cases[mode];
  if (!probe) throw new Error(`Unknown probe mode: ${mode}`);
  const prompt = `【本地 Agent 控制器 · 第 1/20 步】
任务：${probe.task}
当前工作区：C:\\Users\\Public\\Documents\\yb-probe
可用工具（只允许这些）：
- list_files {"path":"."}
- read_file {"path":"demo.txt","start_line":1,"end_line":200}
- grep_search {"query":"foo","path":"."}
- edit_file {"path":"demo.txt","edits_ref":"E1"}
- write_file {"path":"out.txt","content_ref":"C1"}
- run_shell {"command":"git status","cwd":"."}
请只输出一个 JSON 对象，不要输出 [[TOOL]] 标记，不要使用你自己的沙箱工具，不要添加 Markdown 代码围栏：
${probe.example}
若任务已完成，输出 {"request_id":"${probe.requestId}","action":"finish","summary":"..."}。`;
  console.log('PROBE MODE', mode);
  const notes = path.join(os.tmpdir(), `yb-action-probe-${Date.now()}`);
  await writeFile(path.join(os.tmpdir(), 'yb-probe-marker.txt'), notes).catch(() => {});
  const before = await evaluate(`(() => {
    const input = document.querySelector('.ql-editor[contenteditable=true]');
    return { len: input ? (input.innerText || input.textContent || '').length : -1, text: input ? (input.innerText || '').slice(0, 120) : '' };
  })()`);
  console.log('DIAG before-send', JSON.stringify(before));
  const filled = await evaluate(`(() => {
    const input = document.querySelector('.ql-editor[contenteditable=true]');
    input.focus();
    const selection = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(input);
    selection.removeAllRanges();
    selection.addRange(range);
    const inserted = document.execCommand('insertText', false, ${JSON.stringify(prompt)});
    if (!inserted || !(input.innerText || '').includes('本地 Agent 控制器')) {
      input.textContent = ${JSON.stringify(prompt)};
      input.dispatchEvent(new InputEvent('input', { bubbles: true, data: ${JSON.stringify(prompt)}, inputType: 'insertText' }));
    }
    return { inserted, len: (input.innerText || input.textContent || '').length };
  })()`);
  console.log('DIAG filled', JSON.stringify(filled));
  await delay(500);
  console.log('DIAG send-button', JSON.stringify(await evaluate(`(() => {
    const btn = document.getElementById('yuanbao-send-btn');
    return { className: btn ? btn.className : null, ariaDisabled: btn ? btn.getAttribute('aria-disabled') : null };
  })()`)));
  await evaluate(`(() => { document.getElementById('yuanbao-send-btn').click(); })()`);
  await delay(1000);
  let afterSend = await evaluate(`(() => {
    const input = document.querySelector('.ql-editor[contenteditable=true]');
    const text = input ? (input.innerText || input.textContent || '') : '';
    return { inputLen: text.trim().length, rawLen: text.length, className: document.getElementById('yuanbao-send-btn')?.className || null };
  })()`);
  if (afterSend.inputLen > 0) {
    await evaluate(`(() => {
      const input = document.querySelector('.ql-editor[contenteditable=true]');
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true }));
    })()`);
    await delay(1000);
    afterSend = await evaluate(`(() => {
      const input = document.querySelector('.ql-editor[contenteditable=true]');
      const text = input ? (input.innerText || input.textContent || '') : '';
      return { inputLen: text.trim().length, rawLen: text.length, className: document.getElementById('yuanbao-send-btn')?.className || null };
    })()`);
  }
  console.log('DIAG after-click', JSON.stringify(afterSend));
  if (afterSend.inputLen > 0) throw new Error('SEND_FAILED: input not cleared after click/Enter');
  await delay(1500);
  console.log('DIAG after-send', JSON.stringify(await evaluate(`(() => {
    const input = document.querySelector('.ql-editor[contenteditable=true]');
    const items = Array.from(document.querySelectorAll('.agent-chat__list__item--ai, [data-speaker="ai"]'));
    return {
      url: location.href,
      inputLen: input ? (input.innerText || input.textContent || '').length : -1,
      assistantCount: items.length,
      lastText: items.length ? (items[items.length - 1].innerText || '').slice(0, 300) : '',
      stop: !!document.querySelector('#yuanbao-send-btn[class*="SendButton_sendStop__"]'),
      toolCards: Array.from(document.querySelectorAll('[class*="tool" i], [class*="Tool"], [class*="running" i]')).filter(el => el.getClientRects().length).length,
      body: document.body.innerText.slice(0, 500)
    };
  })()`)));
  let previous = '';
  let lastText = '';
  const started = Date.now();
  let stableSince = 0;
  let lastDiag = 0;
  while (Date.now() - started < 180000) {
    const snapshot = await evaluate(`(() => {
      const items = Array.from(document.querySelectorAll('.agent-chat__list__item--ai, [data-speaker="ai"]'));
      const last = items.length ? items[items.length - 1] : null;
      const stop = document.querySelector('#yuanbao-send-btn[class*="SendButton_sendStop__"]');
      const toolCards = Array.from(document.querySelectorAll('[class*="tool" i], [class*="Tool"], [class*="running" i]')).filter(el => el.getClientRects().length).length;
      return { text: last ? (last.innerText || last.textContent || '') : '', generating: !!stop, assistantCount: items.length, toolCards };
    })()`);
    if (snapshot.text !== previous) { previous = snapshot.text; stableSince = Date.now(); }
    lastText = snapshot.text;
    if (Date.now() - lastDiag > 5000) {
      lastDiag = Date.now();
      console.log('DIAG', JSON.stringify({ elapsed: Math.round((Date.now() - started) / 1000), assistants: snapshot.assistantCount, generating: snapshot.generating, toolCards: snapshot.toolCards, textLen: snapshot.text.length, text: snapshot.text.slice(0, 200) }));
    }
    if (lastText && !snapshot.generating && Date.now() - stableSince > 1800) break;
    if (lastText.includes('"request_id"') && !snapshot.generating && Date.now() - stableSince > 1000) break;
    await delay(300);
  }
  console.log('--- ACTION PROBE REPLY ---');
  console.log(lastText || '(empty)');
  console.log('--- END ---');
  const screenshotDir = await mkdtemp(path.join(os.tmpdir(), 'yb-action-probe-'));
  const screenshot = await cdp.call('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false }, sessionId);
  await writeFile(path.join(screenshotDir, 'probe.png'), Buffer.from(screenshot.data, 'base64'));
  console.log('Screenshot:', path.join(screenshotDir, 'probe.png'));
  const objects = balancedJsonObjects(lastText);
  const parsed = objects.find((obj) => obj && obj.request_id === probe.requestId);
  const valid = parsed
    && ['tool', 'finish', 'ask_user'].includes(parsed.action)
    && (parsed.action !== 'tool' || (probe.expected.includes(parsed.tool) && parsed.args && typeof parsed.args === 'object'));
  if (valid) {
    console.log('PROBE_RESULT OK', JSON.stringify(parsed));
  } else {
    console.log('PROBE_RESULT FAIL', JSON.stringify({ expected: probe.expected, requestId: probe.requestId, objects }));
    process.exitCode = 1;
  }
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
}
