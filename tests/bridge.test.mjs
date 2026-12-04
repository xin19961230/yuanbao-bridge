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
const agentSrc = readFileSync(join(root, 'userscript/src/agent.js'), 'utf8');

const HTML = `<!doctype html><html><body>
  <div id="chat"></div>
  <textarea></textarea>
  <button class="send">发送</button>
</body></html>`;

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function makeEnv({ responses, confirmResult = true, maxLoop = 8, hardTimeoutMs = 5000, clearOnSend = true, agentMode = false } = {}) {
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
      agentMode,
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
  env.win.eval(agentSrc);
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

function appendTool(env, tool, args, requestId = env.win.__YB__.state.task.replyId) {
  return appendMsg(env, 'assistant', '[[TOOL]] ' + tool + ' '
    + JSON.stringify({ ...args, _request_id: requestId }) + ' [[/TOOL]]');
}

function submitTask(env, text) {
  const ta = env.win.document.querySelector('textarea');
  ta.value = text;
  ta.dispatchEvent(new env.win.Event('input', { bubbles: true }));
  env.win.document.querySelector('button.send').click();
}

test('真实元宝控件形态：Quill 输入和 DIV 发送按钮可完成文件任务', async () => {
  const env = makeEnv({ agentMode: true });
  const win = env.win;
  const input = win.document.createElement('div');
  input.className = 'ql-editor ql-blank';
  input.setAttribute('contenteditable', 'true');
  win.document.querySelector('textarea').replaceWith(input);
  const button = win.document.createElement('div');
  button.id = 'yuanbao-send-btn';
  button.className = 'SendButton_disabled__abc';
  button.textContent = '发送';
  win.document.querySelector('button.send').replaceWith(button);
  const cfg = env.store.get('yb_cfg');
  cfg.selectors.input = '.ql-editor[contenteditable="true"]';
  cfg.selectors.sendButton = '#yuanbao-send-btn';
  input.addEventListener('input', () => { button.className = input.textContent ? '' : 'SendButton_disabled__abc'; });
  button.addEventListener('click', () => {
    win.__sent.push(input.textContent);
    input.textContent = '';
    input.dispatchEvent(new win.Event('input', { bubbles: true }));
  });
  await boot(env);
  input.textContent = '列出当前目录';
  input.dispatchEvent(new win.Event('input', { bubbles: true }));
  button.click();
  await wait(400);
  assert.equal(env.execCalls.length, 1);
  assert.match(win.__sent[0], /TOOL-OK/);
  assert.equal(input.textContent, '');
  env.dom.window.close();
});

test('Agent：明确列目录任务不依赖模型输出工具标记', async () => {
  const env = makeEnv({ agentMode: true, responses: { list_dir: { ok: true, result: 'FILE demo.txt' } } });
  await boot(env);
  submitTask(env, '列出当前目录');
  await wait(500);
  assert.equal(env.execCalls.length, 1);
  assert.equal(env.execCalls[0].data.tool, 'list_dir');
  assert.equal(env.execCalls[0].data.args.path, 'C:/sandbox');
  assert.equal(env.win.__sent.length, 1);
  assert.match(env.win.__sent[0], /demo\.txt/);
  assert.match(env.win.document.getElementById('yb-agent-result').textContent, /demo\.txt/);
  appendMsg(env, 'assistant', '我无法访问你电脑上的文件。');
  await wait(200);
  assert.equal(env.execCalls.length, 1);
  assert.equal(env.win.__YB__.state.task.status, 'completed');
  env.dom.window.close();
});

test('Agent：写入保留用户正文尾随空白和换行', async () => {
  const body = '第一行\n第二行  \n';
  const env = makeEnv({ agentMode: true, responses: (req) => req.tool === 'write_file'
    ? { ok: true, result: 'written' } : { ok: true, result: body } });
  await boot(env);
  submitTask(env, '写入 demo.txt，内容为：' + body);
  await wait(400);
  assert.equal(env.execCalls[0].data.args.content, body);
  assert.equal(env.win.__YB__.state.task.status, 'completed');
  env.dom.window.close();
});

test('Agent：写入后读回核验，成功不依赖模型口头声明', async () => {
  const env = makeEnv({ agentMode: true, responses: (req) => req.tool === 'write_file'
    ? { ok: true, result: 'written: demo.txt' }
    : { ok: true, result: '你好，Agent' } });
  await boot(env);
  submitTask(env, '写入 demo.txt，内容为：你好，Agent');
  await wait(500);
  assert.deepEqual(env.execCalls.map((c) => c.data.tool), ['write_file', 'read_file']);
  assert.equal(env.execCalls[0].data.args.content, '你好，Agent');
  assert.equal(env.execCalls[1].data.args.path, 'C:/sandbox/demo.txt');
  assert.match(env.win.document.getElementById('yb-agent-result').textContent, /读回核验通过/);
  assert.equal(env.win.__YB__.state.task.status, 'completed');
  env.dom.window.close();
});

test('Agent：读回内容不一致时明确失败而非假成功', async () => {
  const env = makeEnv({ agentMode: true, responses: (req) => req.tool === 'write_file'
    ? { ok: true, result: 'written' } : { ok: true, result: '其他内容' } });
  await boot(env);
  submitTask(env, '写入 demo.txt，内容为：预期内容');
  await wait(500);
  assert.equal(env.win.__YB__.state.task.status, 'failed');
  assert.match(env.win.document.getElementById('yb-agent-result').textContent, /核验失败/);
  env.dom.window.close();
});

test('Agent：闲聊不执行本地工具，历史消息也不执行', async () => {
  const env = makeEnv({ agentMode: true });
  appendMsg(env, 'assistant', '[[TOOL]] write_file {"path":"C:/sandbox/a.txt","content":"old"} [[/TOOL]]');
  await boot(env);
  submitTask(env, '你好');
  await wait(250);
  assert.equal(env.execCalls.length, 0);
  assert.deepEqual(env.win.__sent, ['你好']);
  env.dom.window.close();
});

test('Agent：复杂任务的读取→写入→核验→结束闭环', async () => {
  const env = makeEnv({ agentMode: true, responses: (req) => ({
    ok: true, result: req.tool === 'list_dir' ? 'FILE source.txt'
      : req.tool === 'write_file' ? 'written: output.txt'
      : req.args.path.endsWith('output.txt') ? '摘要正文' : '原始文档'
  }) });
  await boot(env);
  submitTask(env, '读取工作区文档并生成摘要文件');
  await wait(280);
  appendTool(env, 'read_file', { path: 'C:/sandbox/source.txt' });
  await wait(300);
  assert.equal(env.execCalls.at(-1).data.tool, 'read_file');
  appendTool(env, 'write_file', { path: 'C:/sandbox/output.txt', content: '摘要正文' });
  await wait(350);
  assert.deepEqual(env.execCalls.map((c) => c.data.tool), ['list_dir', 'read_file', 'write_file', 'read_file']);
  assert.match(env.win.__sent.at(-1), /读回核验通过/);
  appendMsg(env, 'assistant', '摘要文件已创建。');
  await wait(160);
  assert.equal(env.win.__YB__.state.task.status, 'completed');
  env.dom.window.close();
});

test('Agent：生成停止按钮出现期间不提前执行完整标记', async () => {
  const env = makeEnv({ agentMode: true });
  await boot(env);
  submitTask(env, '整理当前目录文件');
  await wait(280);
  const stop = env.win.document.createElement('button');
  stop.setAttribute('aria-label', '停止生成');
  env.win.document.body.appendChild(stop);
  const msg = appendTool(env, 'read_file', { path: 'C:/sandbox/a.txt' });
  await wait(180);
  assert.equal(env.execCalls.length, 1);
  stop.remove();
  msg.textContent += '\n';
  await wait(250);
  assert.equal(env.execCalls.length, 2);
  env.dom.window.close();
});

test('元宝发送控件仅切换停止 class 时也能恢复扫描', async () => {
  const env = makeEnv({ agentMode: true });
  await boot(env);
  submitTask(env, '整理当前目录文件');
  await wait(280);
  const send = env.win.document.querySelector('button.send');
  send.id = 'yuanbao-send-btn';
  send.className = 'send SendButton_sendStop__abc';
  appendTool(env, 'read_file', { path: 'C:/sandbox/a.txt' });
  await wait(180);
  assert.equal(env.execCalls.length, 1);
  send.className = 'send';
  await wait(220);
  assert.equal(env.execCalls.length, 2);
  env.dom.window.close();
});

test('Agent：读取并总结由本地读取、模型只输出正文', async () => {
  const env = makeEnv({ agentMode: true, responses: { read_file: { ok: true, result: '正文内容：虚构数据 42' } } });
  await boot(env);
  submitTask(env, '读取 doc.txt 并总结');
  await wait(280);
  assert.deepEqual(env.execCalls.map((c) => c.data.tool), ['read_file']);
  assert.match(env.win.__sent[0], /<<<FILE/);
  assert.match(env.win.__sent[0], /虚构数据 42/);
  appendMsg(env, 'assistant', '总结：文档包含一项虚构数据，数值为 42。');
  await wait(220);
  assert.equal(env.win.__YB__.state.task.status, 'completed');
  assert.equal(env.execCalls.length, 1);
  assert.match(env.win.document.getElementById('yb-agent-result').textContent, /未修改任何本地文件/);
  env.dom.window.close();
});

test('Agent：读取-模型处理-写入闭环，不依赖模型输出工具标记', async () => {
  const output = '订单：TEST-42\n合计：76元';
  const env = makeEnv({ agentMode: true, responses: (req) => req.tool === 'read_file'
    ? { ok: true, result: req.args.path.endsWith('out.txt') ? output : '虚构订单文本\n商品A：3件' }
    : { ok: true, result: 'written' } });
  await boot(env);
  submitTask(env, '读取 in.txt，提取订单编号并计算合计，写入 out.txt');
  await wait(280);
  assert.equal(env.execCalls[0].data.tool, 'read_file');
  assert.equal(env.execCalls[0].data.args.path, 'C:/sandbox/in.txt');
  assert.match(env.win.__sent[0], /<<<FILE/);
  assert.match(env.win.__sent[0], /虚构订单文本/);
  assert.equal(env.win.__YB__.state.task.phase, 'model');
  appendMsg(env, 'assistant', '处理完成：\n**订单：TEST-42**\n- 合计：76元\n多余解释');
  await wait(400);
  assert.deepEqual(env.execCalls.map((c) => c.data.tool), ['read_file', 'write_file', 'read_file']);
  assert.equal(env.execCalls[1].data.args.path, 'C:/sandbox/out.txt');
  assert.equal(env.execCalls[1].data.args.content, output);
  assert.match(env.win.document.getElementById('yb-agent-result').textContent, /读回核验通过/);
  assert.equal(env.win.__YB__.state.task.status, 'completed');
  env.dom.window.close();
});

test('Agent：模型未给出可写入内容时暂停而非假成功', async () => {
  const env = makeEnv({ agentMode: true, responses: (req) => req.tool === 'read_file'
    ? { ok: true, result: '源内容' } : { ok: true, result: 'written' } });
  await boot(env);
  submitTask(env, '读取 in.txt，总结后写入 out.txt');
  await wait(280);
  appendMsg(env, 'assistant', '```\n   \n```');
  await wait(200);
  assert.equal(env.win.__YB__.state.task.status, 'paused');
  assert.equal(env.execCalls.length, 1);
  env.dom.window.close();
});

test('Agent：首次发送建立新会话时接续任务', async () => {
  const env = makeEnv({ agentMode: true });
  await boot(env);
  submitTask(env, '整理当前目录文件');
  await wait(280);
  const task = env.win.__YB__.state.task;
  const sent = env.win.__sent.at(-1);
  assert.ok(sent.includes(task.id));
  appendMsg(env, 'user', sent);
  env.win.history.pushState({}, '', '/chat/auto-created');
  await wait(150);
  assert.equal(env.win.__YB__.state.task, task);
  assert.equal(task.status, 'waiting');
  assert.equal(task.adoptedRoute, true);
  assert.equal(env.win.__YB__.state.route, env.win.location.href);
  appendTool(env, 'read_file', { path: 'C:/sandbox/a.txt' });
  await wait(250);
  assert.equal(env.execCalls.length, 2);
  env.dom.window.close();
});

test('Agent：没有本轮任务标识的地址变化仍中止旧任务', async () => {
  const env = makeEnv({ agentMode: true });
  await boot(env);
  submitTask(env, '整理当前目录文件');
  await wait(280);
  const task = env.win.__YB__.state.task;
  env.win.history.pushState({}, '', '/chat/unrelated');
  appendMsg(env, 'assistant', '普通新会话内容');
  await wait(150);
  assert.equal(task.status, 'cancelled');
  assert.equal(task.adoptedRoute, false);
  env.dom.window.close();
});

test('Agent：已收到模型回复后的地址变化不再接续', async () => {
  const env = makeEnv({ agentMode: true });
  await boot(env);
  submitTask(env, '整理当前目录文件');
  await wait(280);
  const task = env.win.__YB__.state.task;
  appendMsg(env, 'user', env.win.__sent.at(-1));
  appendMsg(env, 'assistant', '我先看看目录内容');
  await wait(120);
  env.win.history.pushState({}, '', '/chat/next');
  appendMsg(env, 'assistant', '新会话');
  await wait(150);
  assert.equal(task.status, 'cancelled');
  env.dom.window.close();
});

test('Agent：用户消息嵌套结构不被当作助手调用', async () => {
  const env = makeEnv({ agentMode: true });
  await boot(env);
  submitTask(env, '整理当前目录文件');
  await wait(280);
  const wrapper = env.win.document.createElement('div');
  wrapper.className = 'msg';
  const user = env.win.document.createElement('div');
  user.className = 'msg user';
  user.textContent = '[[TOOL]] write_file {"path":"C:/sandbox/a.txt","content":"bad"} [[/TOOL]]';
  wrapper.appendChild(user);
  env.win.document.getElementById('chat').appendChild(wrapper);
  await wait(200);
  assert.equal(env.execCalls.length, 1);
  env.dom.window.close();
});

test('Agent：新会话地址变化后不执行旧任务的迟到工具', async () => {
  const env = makeEnv({ agentMode: true });
  await boot(env);
  submitTask(env, '整理当前目录文件');
  await wait(280);
  env.win.history.pushState({}, '', '/chat/new');
  appendMsg(env, 'assistant', '[[TOOL]] write_file {"path":"C:/sandbox/a.txt","content":"late"} [[/TOOL]]');
  await wait(200);
  assert.equal(env.execCalls.length, 1);
  assert.equal(env.win.__YB__.state.task.status, 'cancelled');
  env.dom.window.close();
});

test('Agent：旧任务或旧轮次的关联 ID 不得执行', async () => {
  const env = makeEnv({ agentMode: true });
  await boot(env);
  submitTask(env, '整理当前目录文件');
  await wait(280);
  const oldId = env.win.__YB__.state.task.replyId;
  env.win.__YB__.stopTask();
  submitTask(env, '整理工作区文档文件');
  await wait(280);
  appendTool(env, 'write_file', { path: 'C:/sandbox/stale.txt', content: 'bad' }, oldId);
  await wait(180);
  assert.equal(env.execCalls.length, 2);
  appendTool(env, 'read_file', { path: 'C:/sandbox/a.txt' });
  await wait(220);
  assert.equal(env.execCalls.length, 3);
  assert.equal(env.execCalls[2].data.args._request_id, undefined);
  env.dom.window.close();
});

test('Agent：相同参数的读取可在后续轮次再次执行，旧轮重渲染不重复', async () => {
  const env = makeEnv({ agentMode: true });
  await boot(env);
  submitTask(env, '整理当前目录文件');
  await wait(280);
  const firstId = env.win.__YB__.state.task.replyId;
  appendTool(env, 'read_file', { path: 'C:/sandbox/a.txt' });
  await wait(220);
  appendTool(env, 'read_file', { path: 'C:/sandbox/a.txt' }, firstId);
  await wait(150);
  assert.equal(env.execCalls.length, 2);
  appendTool(env, 'read_file', { path: 'C:/sandbox/a.txt' });
  await wait(220);
  assert.equal(env.execCalls.length, 3);
  assert.equal(env.win.__YB__.state.task.waiting, true);
  env.dom.window.close();
});

test('Agent：连接中切换路由不会执行或向新会话发送', async () => {
  const env = makeEnv({ agentMode: true });
  await boot(env);
  submitTask(env, '读取 demo.txt');
  env.win.history.pushState({}, '', '/chat/other');
  await wait(220);
  assert.equal(env.execCalls.length, 0);
  assert.equal(env.win.__sent.length, 0);
  env.dom.window.close();
});

test('Agent：缺少关联 ID 的工具不能执行', async () => {
  const env = makeEnv({ agentMode: true });
  await boot(env);
  submitTask(env, '整理当前目录文件');
  await wait(280);
  appendMsg(env, 'assistant', '[[TOOL]] write_file {"path":"C:/sandbox/a.txt","content":"bad"} [[/TOOL]]');
  await wait(220);
  assert.equal(env.execCalls.length, 1);
  assert.match(env.win.__sent.at(-1), /_request_id/);
  env.dom.window.close();
});

test('Agent：达到上限时不执行第九次工具操作', async () => {
  const env = makeEnv({ agentMode: true, maxLoop: 1 });
  await boot(env);
  submitTask(env, '整理当前目录文件');
  await wait(280);
  appendTool(env, 'write_file', { path: 'C:/sandbox/a.txt', content: 'too late' });
  await wait(200);
  assert.equal(env.execCalls.length, 1);
  assert.equal(env.win.__YB__.state.task.status, 'paused');
  env.dom.window.close();
});

test('Agent：复杂任务先提供真实目录结果，未调用工具最多纠正一次', async () => {
  const env = makeEnv({ agentMode: true });
  await boot(env);
  submitTask(env, '查找工作区中的配置文件并修改端口');
  await wait(400);
  assert.equal(env.execCalls[0].data.tool, 'list_dir');
  assert.match(env.win.__sent[0], /TOOL-OK/);
  appendMsg(env, 'assistant', '我不知道如何访问本地文件。');
  await wait(350);
  assert.equal(env.win.__sent.length, 2);
  appendMsg(env, 'assistant', '还是无法访问。');
  await wait(350);
  assert.equal(env.win.__sent.length, 2);
  assert.equal(env.win.__YB__.state.task.status, 'paused');
  assert.match(env.win.document.getElementById('yb-panel').textContent, /未调用工具/);
  env.dom.window.close();
});

test('Agent：读取后总结先真实读文件，随后交给模型', async () => {
  const env = makeEnv({ agentMode: true, responses: { read_file: { ok: true, result: '这里是文档正文' } } });
  await boot(env);
  submitTask(env, '读取 README.md 并总结');
  await wait(400);
  assert.equal(env.execCalls[0].data.tool, 'read_file');
  assert.equal(env.execCalls[0].data.args.path, 'C:/sandbox/README.md');
  assert.match(env.win.__sent[0], /这里是文档正文/);
  appendMsg(env, 'assistant', '文档总结：这是一段正文。');
  await wait(200);
  assert.equal(env.win.__YB__.state.task.status, 'completed');
  env.dom.window.close();
});

test('Agent：用户输入新草稿时不覆盖，结果留在面板', async () => {
  const env = makeEnv({ agentMode: true });
  await boot(env);
  submitTask(env, '列出当前目录');
  env.win.document.querySelector('textarea').value = '不要覆盖我的草稿';
  await wait(400);
  assert.equal(env.win.__sent.length, 0);
  assert.equal(env.win.document.querySelector('textarea').value, '不要覆盖我的草稿');
  assert.match(env.win.document.getElementById('yb-agent-result').textContent, /TOOL-OK/);
  env.dom.window.close();
});

test('Agent：停止后不再回填或执行迟到的助手调用', async () => {
  const env = makeEnv({ agentMode: true });
  await boot(env);
  submitTask(env, '整理工作区文件并生成报告');
  await wait(350);
  env.win.__YB__.stopTask();
  const sent = env.win.__sent.length;
  appendMsg(env, 'assistant', '[[TOOL]] write_file {"path":"C:/sandbox/a.txt","content":"late"} [[/TOOL]]');
  await wait(250);
  assert.equal(env.execCalls.length, 1);
  assert.equal(env.win.__sent.length, sent);
  assert.equal(env.win.__YB__.state.task.status, 'cancelled');
  env.dom.window.close();
});

test('Agent：草稿清空后继续只回填已保存结果，不重跑工具', async () => {
  const env = makeEnv({ agentMode: true });
  await boot(env);
  submitTask(env, '整理当前目录文件');
  env.win.document.querySelector('textarea').value = '我的草稿';
  await wait(220);
  assert.equal(env.execCalls.length, 1);
  env.win.document.querySelector('textarea').value = '';
  env.win.document.querySelector('#yb-panel button').click();
  await wait(220);
  assert.equal(env.execCalls.length, 1);
  assert.equal(env.win.__sent.length, 1);
  assert.equal(env.win.__YB__.state.task.canReceive, true);
  appendTool(env, 'read_file', { path: 'C:/sandbox/a.txt' });
  await wait(220);
  assert.equal(env.execCalls.length, 2);
  env.dom.window.close();
});

test('Agent：手动补发桥接消息不会被当成新任务取消', async () => {
  const env = makeEnv({ agentMode: true, clearOnSend: false });
  await boot(env);
  submitTask(env, '整理当前目录文件');
  await wait(300);
  const task = env.win.__YB__.state.task;
  env.win.document.querySelector('button.send').click();
  assert.equal(env.win.__YB__.state.task, task);
  assert.equal(task.status, 'waiting');
  assert.equal(task.canReceive, true);
  env.dom.window.close();
});

test('旧模式：停止期间返回的请求不再回填', async () => {
  const env = makeEnv();
  await boot(env);
  const original = env.win.GM_xmlhttpRequest;
  let complete;
  env.win.GM_xmlhttpRequest = (opts) => {
    if (opts.url.endsWith('/exec')) { complete = opts.onload; }
    else { original(opts); }
  };
  appendMsg(env, 'assistant', '[[TOOL]] list_dir {"path":"C:/sandbox"} [[/TOOL]]');
  await wait(100);
  assert.equal(typeof complete, 'function');
  env.win.__YB__.stopTask();
  complete({ status: 200, responseText: '{"ok":true,"result":"late"}' });
  await wait(220);
  assert.equal(env.win.__sent.length, 0);
  env.dom.window.close();
});

test('Quill 多段正文与空段落保留换行后再写入核验', async () => {
  const content = '第一行\n第二行\n\n';
  const env = makeEnv({ agentMode: true, responses: (req) => ({ ok: true, result: req.tool === 'write_file' ? 'written' : content }) });
  const win = env.win;
  const input = win.document.createElement('div');
  input.setAttribute('contenteditable', 'true');
  win.document.querySelector('textarea').replaceWith(input);
  env.store.get('yb_cfg').selectors.input = '[contenteditable="true"]';
  await boot(env);
  input.innerHTML = '<p>写入 lines.txt，内容为：第一行</p><p><strong>第二行</strong></p><p><br></p><p><br></p>';
  win.document.getElementById('yb-agent-run').click();
  await wait(80);
  assert.equal(env.execCalls[0].data.args.content, content);
  assert.equal(env.win.__YB__.state.task.status, 'completed');
  env.dom.window.close();
});

test('旧模式：停止后返回的确认挑战不弹框也不重发', async () => {
  const env = makeEnv();
  await boot(env);
  const original = env.win.GM_xmlhttpRequest;
  let complete;
  let requests = 0;
  let confirms = 0;
  env.win.confirm = () => { confirms += 1; return true; };
  env.win.GM_xmlhttpRequest = (opts) => {
    if (opts.url.endsWith('/exec')) { requests += 1; complete = opts.onload; }
    else { original(opts); }
  };
  appendMsg(env, 'assistant', '[[TOOL]] run_cmd {"cmd":"git push"} [[/TOOL]]');
  await wait(100);
  env.win.__YB__.stopTask();
  complete({ status: 200, responseText: '{"ok":false,"need_confirm":true,"confirm_token":"late","confirm_question":"确认？"}' });
  await wait(180);
  assert.equal(confirms, 0);
  assert.equal(requests, 1);
  assert.equal(env.win.__sent.length, 0);
  env.dom.window.close();
});

test('Agent：用户拒绝确认后迟到工具不执行', async () => {
  const env = makeEnv({ agentMode: true, confirmResult: false, responses: (req) => req.tool === 'run_cmd'
    ? { ok: false, need_confirm: true, confirm_token: 'token', confirm_question: '运行？' }
    : { ok: true, result: '目录' } });
  await boot(env);
  submitTask(env, '整理当前目录文件');
  await wait(280);
  appendTool(env, 'run_cmd', { cmd: 'python C:/sandbox/a.py' });
  await wait(220);
  assert.equal(env.win.__YB__.state.task.status, 'paused');
  appendTool(env, 'write_file', { path: 'C:/sandbox/a.txt', content: 'bad' });
  await wait(150);
  assert.equal(env.execCalls.length, 2);
  env.dom.window.close();
});

test('Agent：服务不可达时保留任务原文，不发送假连接提示', async () => {
  const env = makeEnv({ agentMode: true });
  await boot(env);
  env.win.GM_xmlhttpRequest = (opts) => setTimeout(() => opts.onerror(), 0);
  submitTask(env, '读取 demo.txt');
  await wait(250);
  assert.equal(env.win.__sent.length, 0);
  assert.equal(env.win.document.querySelector('textarea').value, '读取 demo.txt');
  assert.match(env.win.document.getElementById('yb-panel').textContent, /NETWORK|连接失败/);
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
