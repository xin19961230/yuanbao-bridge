// 油猴脚本 DOM 行为测试（jsdom）——验证：只解析助手消息、结果回填、确认流程、循环上限
// 用法：node --test tests/bridge.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const parserSrc = readFileSync(join(root, 'userscript/src/parser.js'), 'utf8');
const bridgeSrc = readFileSync(join(root, 'userscript/src/bridge.js'), 'utf8');

const HTML = `<!doctype html><html><body>
  <div id="chat"></div>
  <textarea></textarea>
  <button class="send">发送</button>
</body></html>`;

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function makeEnv({ responses, confirmResult = true, maxLoop = 8, hardTimeoutMs = 5000, clearOnSend = true } = {}) {
  const dom = new JSDOM(HTML, {
    url: 'https://yuanbao.tencent.com/chat',
    pretendToBeVisual: true,
    runScripts: 'outside-only',
  });
  const win = dom.window;
  const store = new Map([
    ['yb_token', 'TEST-TOKEN-0123456789abcdef'],
    ['yb_cfg', {
      completeQuietMs: 40,
      autoSendDelayMs: 10,
      autoInject: false,
      hardTimeoutMs: hardTimeoutMs,
      selectors: {
        chatRoot: '#chat', input: 'textarea', sendButton: 'button.send',
        message: '.msg', userMessage: '.user', assistantMessage: '',
      },
    }],
  ]);
  const execCalls = [];
  win.GM_getValue = (k, d) => (store.has(k) ? store.get(k) : d);
  win.GM_setValue = (k, v) => { store.set(k, v); };
  win.GM_registerMenuCommand = () => {};
  win.GM_xmlhttpRequest = (opts) => {
    const req = {
      method: opts.method, url: opts.url, headers: opts.headers,
      data: opts.data ? JSON.parse(opts.data) : null,
    };
    if (req.url.endsWith('/exec')) { execCalls.push(req); }
    setTimeout(() => {
      if (req.url.endsWith('/config')) {
        opts.onload({
          status: 200,
          responseText: JSON.stringify({
            ok: true, sandbox_roots: ['C:/sandbox'],
            max_loop_depth: maxLoop, cmd_timeout_ms: 120000,
          }),
        });
      } else if (req.url.endsWith('/exec')) {
        const resp = typeof responses === 'function'
          ? responses(req.data)
          : (responses && responses[req.data.tool]) || { ok: true, result: 'TOOL-OK' };
        opts.onload({ status: 200, responseText: JSON.stringify(resp) });
      } else if (req.url.endsWith('/loop-reset')) {
        opts.onload({ status: 200, responseText: '{"ok":true}' });
      } else {
        opts.onload({ status: 200, responseText: '{"ok":true,"protocol_version":1}' });
      }
    }, 0);
  };
  win.prompt = () => null;
  win.confirm = () => confirmResult;
  Object.defineProperty(win.HTMLElement.prototype, 'offsetParent', {
    get() { return this.ownerDocument.body; }, configurable: true,
  });
  win.__sent = [];
  win.document.querySelector('button.send').addEventListener('click', () => {
    const ta = win.document.querySelector('textarea');
    win.__sent.push(ta.value);
    if (clearOnSend) { ta.value = ''; }
  });
  return { dom, win, store, execCalls };
}

async function boot(env) {
  env.win.eval(parserSrc);
  env.win.eval(bridgeSrc);
  await wait(60);   // DOMContentLoaded + /config 拉取
}

function appendMsg(env, cls, text) {
  const el = env.win.document.createElement('div');
  el.className = 'msg ' + cls;
  el.textContent = text;
  env.win.document.getElementById('chat').appendChild(el);
  return el;
}

test('看门狗：不完整标记超时 → 丢弃并告警，不再执行', async () => {
  const env = makeEnv({ hardTimeoutMs: 200 });
  await boot(env);
  const el = appendMsg(env, 'assistant', '[[TOOL]] read_file {"path": "C:/sandbox');
  await wait(500);   // 静默 40ms 设置 since → 200ms 后看门狗触发丢弃
  assert.equal(env.execCalls.length, 0);
  const panel = env.win.document.getElementById('yb-panel');
  assert.match(panel.textContent, /丢弃/);
  el.textContent = '[[TOOL]] read_file {"path": "C:/sandbox/a.txt"} [[/TOOL]]';
  await wait(300);
  assert.equal(env.execCalls.length, 0);   // 已丢弃，不再补执行
  env.dom.window.close();
});

test('流式：未完成标记不执行，完成后补执行（不丢调用）', async () => {
  const env = makeEnv();
  await boot(env);
  const el = appendMsg(env, 'assistant', '[[TOOL]] list_dir {"path": "C:/sand');
  await wait(350);
  assert.equal(env.execCalls.length, 0);   // 未完成 → 不执行且不标记
  el.textContent = '[[TOOL]] list_dir {"path": "C:/sandbox"} [[/TOOL]]';
  await wait(500);
  assert.equal(env.execCalls.length, 1);   // 完成后补执行
  env.dom.window.close();
});

test('助手消息中的工具调用 → 执行 + 结果回填 + 自动发送', async () => {
  const env = makeEnv();
  await boot(env);
  appendMsg(env, 'assistant', '[[TOOL]] list_dir {"path": "C:/sandbox"} [[/TOOL]]');
  await wait(500);
  assert.equal(env.execCalls.length, 1);
  assert.equal(env.execCalls[0].data.tool, 'list_dir');
  assert.equal(env.execCalls[0].headers['X-Bridge-Token'], 'TEST-TOKEN-0123456789abcdef');
  assert.equal(env.execCalls[0].data.session_id.startsWith('yb-'), true);
  assert.equal(env.win.__sent.length, 1);
  assert.match(env.win.__sent[0], /\[\[TOOL_RESULT\]\]/);
  assert.match(env.win.__sent[0], /TOOL-OK/);
  env.dom.window.close();
});

test('用户气泡中的 [[TOOL]] 不执行（自注入防护）', async () => {
  const env = makeEnv();
  await boot(env);
  appendMsg(env, 'user', '[[TOOL]] list_dir {"path": "C:/sandbox"} [[/TOOL]]');
  await wait(400);
  assert.equal(env.execCalls.length, 0);
  env.dom.window.close();
});

test('含消毒哨兵 ⟦ 的消息被跳过', async () => {
  const env = makeEnv();
  await boot(env);
  appendMsg(env, 'assistant', '⟦TOOL⟧ [[TOOL]] list_dir {"path": "C:/sandbox"} [[/TOOL]]');
  await wait(400);
  assert.equal(env.execCalls.length, 0);
  env.dom.window.close();
});

test('需要确认：点确定 → 带 token 重放并成功回填', async () => {
  const env = makeEnv({
    confirmResult: true,
    responses: (data) => (data.confirm_token
      ? { ok: true, result: 'CONFIRMED-OK' }
      : { ok: false, need_confirm: true, confirm_question: '确认执行？', confirm_token: 'TOK-1' }),
  });
  await boot(env);
  appendMsg(env, 'assistant', '[[TOOL]] run_cmd {"cmd": "git push"} [[/TOOL]]');
  await wait(500);
  assert.equal(env.execCalls.length, 2);
  assert.equal(env.execCalls[1].data.confirm_token, 'TOK-1');
  assert.match(env.win.__sent[0], /CONFIRMED-OK/);
  env.dom.window.close();
});

test('需要确认：点取消 → 回填拒绝信息，不重放', async () => {
  const env = makeEnv({
    confirmResult: false,
    responses: () => ({ ok: false, need_confirm: true, confirm_question: '确认执行？', confirm_token: 'TOK-2' }),
  });
  await boot(env);
  appendMsg(env, 'assistant', '[[TOOL]] run_cmd {"cmd": "git push"} [[/TOOL]]');
  await wait(500);
  assert.equal(env.execCalls.length, 1);
  assert.match(env.win.__sent[0], /用户拒绝执行/);
  env.dom.window.close();
});

test('一键自检：Token/服务/沙箱根/注入状态全部可见', async () => {
  const env = makeEnv();
  await boot(env);
  env.win.__YB__.selfCheck();
  await wait(300);
  const text = env.win.document.getElementById('yb-panel').textContent;
  assert.match(text, /Token 已配置/);
  assert.match(text, /本地服务在线/);
  assert.match(text, /沙箱根.*C:\/sandbox/);
  assert.match(text, /尚未注入提示词/);
  env.dom.window.close();
});

test('注入系统提示词：发送并记录注入状态', async () => {
  const env = makeEnv();
  await boot(env);
  env.win.__YB__.injectBootstrap();
  await wait(400);
  assert.equal(env.win.__sent.length, 1);
  assert.match(env.win.__sent[0], /本地工具桥/);
  assert.match(env.win.__sent[0], /C:\/sandbox/);
  assert.ok(env.win.__YB__.state.bootstrapInjectedAt > 0);
  env.dom.window.close();
});

test('发送校验：文本未被清空 → 浮层警告"发送可能未成功"', async () => {
  const env = makeEnv({ clearOnSend: false });
  await boot(env);
  appendMsg(env, 'assistant', '[[TOOL]] list_dir {"path": "C:/sandbox"} [[/TOOL]]');
  await wait(2600);
  const text = env.win.document.getElementById('yb-panel').textContent;
  assert.match(text, /发送可能未成功/);
  env.dom.window.close();
});

test('执行去重：同一调用重渲染成新元素不重复执行（30s 窗口）', async () => {
  const env = makeEnv();
  await boot(env);
  appendMsg(env, 'assistant', '[[TOOL]] list_dir {"path": "C:/sandbox"} [[/TOOL]]');
  await wait(450);
  assert.equal(env.execCalls.length, 1);
  // 模拟虚拟列表重建：新 DOM 元素、相同内容
  appendMsg(env, 'assistant', '[[TOOL]] list_dir {"path": "C:/sandbox"} [[/TOOL]]');
  await wait(450);
  assert.equal(env.execCalls.length, 1);   // 去重生效
  env.dom.window.close();
});

test('手动发送后去重表清空：同一调用可再次执行', async () => {
  const env = makeEnv();
  await boot(env);
  appendMsg(env, 'assistant', '[[TOOL]] list_dir {"path": "C:/sandbox"} [[/TOOL]]');
  await wait(450);
  assert.equal(env.execCalls.length, 1);
  // 用户手动点发送（模拟再次提问）
  env.win.document.querySelector('button.send').click();
  await wait(50);
  appendMsg(env, 'assistant', '[[TOOL]] list_dir {"path": "C:/sandbox"} [[/TOOL]]');
  await wait(450);
  assert.equal(env.execCalls.length, 2);   // 手动后允许重复
  env.dom.window.close();
});

test('确认流程递归上限：服务端反复要确认 → 3 次后中止', async () => {
  const env = makeEnv({
    confirmResult: true,
    responses: () => ({ ok: false, need_confirm: true, confirm_question: '确认？', confirm_token: 'T' }),
  });
  await boot(env);
  appendMsg(env, 'assistant', '[[TOOL]] run_cmd {"cmd": "git push"} [[/TOOL]]');
  await wait(600);
  assert.equal(env.execCalls.length, 3);   // 初始 + 2 次确认重试
  assert.match(env.win.__sent[0], /重试次数超限/);
  env.dom.window.close();
});

test('工具失败 → 回填 [error] 内容', async () => {
  const env = makeEnv({ responses: { read_file: { ok: false, error: '[not_found] file not found' } } });
  await boot(env);
  appendMsg(env, 'assistant', '[[TOOL]] read_file {"path": "C:/sandbox/no.txt"} [[/TOOL]]');
  await wait(500);
  assert.match(env.win.__sent[0], /\[error\].*not_found/);
  env.dom.window.close();
});

test('循环上限：超过 maxLoop 后硬停并显示"继续"', async () => {
  const env = makeEnv({ maxLoop: 1 });
  await boot(env);
  appendMsg(env, 'assistant', '[[TOOL]] list_dir {"path": "C:/sandbox"} [[/TOOL]]');
  await wait(450);
  assert.equal(env.win.__sent.length, 1);
  // 第二轮助手消息（不同的调用，避免被 30s 去重跳过）→ 计数超限，不再自动发送
  appendMsg(env, 'assistant', '[[TOOL]] list_dir {"path": "C:/sandbox2"} [[/TOOL]]');
  await wait(450);
  assert.equal(env.execCalls.length, 2);
  assert.equal(env.win.__sent.length, 1);   // 未发送
  const panel = env.win.document.getElementById('yb-panel');
  assert.match(panel.textContent, /循环上限/);
  env.dom.window.close();
});

test('本地服务不可达 → 回填桥接错误', async () => {
  const env = makeEnv();
  await boot(env);
  // 服务端全部返回 403 token_invalid
  env.win.GM_xmlhttpRequest = (opts) => {
    setTimeout(() => opts.onload({ status: 403, responseText: '{"ok":false,"code":"token_invalid","error":"bad"}' }), 0);
  };
  appendMsg(env, 'assistant', '[[TOOL]] list_dir {"path": "C:/sandbox"} [[/TOOL]]');
  await wait(500);
  const panel = env.win.document.getElementById('yb-panel');
  assert.match(panel.textContent, /桥接错误|token_invalid/);
  env.dom.window.close();
});
