/*!
 * Yuanbao Bridge — DOM 适配与桥接层（RFC v2 §1.1 / §3.7）
 *
 * 依赖：window.YBParser（parser.js，构建顺序在前）。
 * 说明：元宝 DOM 结构未公开，选择器集中在 CONFIG.selectors，改版只需改配置。
 */
(function () {
  'use strict';

  var P = (typeof window !== 'undefined') ? window.YBParser : null;
  var A = (typeof window !== 'undefined') ? window.YBAgent : null;
  if (!P || !A) { console.warn('[YB] parser/agent module missing'); return; }

  // ---------------------------------------------------------------------
  // 配置（选择器集中管理，改版只改这里）
  // ---------------------------------------------------------------------
  var DEFAULTS = {
    baseUrl: 'http://127.0.0.1:8765',
    maxLoop: 8,            // 与 RFC §1.1 一致；可从 /config 拉取覆盖
    autoInject: false,
    agentMode: true,
    workspaceIndex: 0,
    autoSendDelayMs: 1200, // 自动回填发送间隔（风控缓冲，盲区3）
    completeQuietMs: 1500, // 完成检测静默窗口
    hardTimeoutMs: 90000,  // 单轮完成硬超时
    selectors: {
      chatRoot: '[class*="chat"], [class*="conversation"], main',
      input: '.ql-editor[contenteditable="true"], textarea, [contenteditable="true"]',
      sendButton: '#yuanbao-send-btn, button[type="submit"], [class*="send"]',
      stopButton: '#yuanbao-send-btn[class*="SendButton_sendStop__"], button[aria-label*="停止"], button[aria-label*="Stop"], [data-testid="stop-button"], .agent-chat__inputbox__stop',
      message: '.agent-chat__list__item, .agent-chat__bubble__content, [data-speaker], [class*="message"], [class*="msg"], [class*="bubble"]',
      assistantMessage: '.agent-chat__list__item--ai, .agent-chat__bubble--ai, [data-speaker="ai"], [data-role="assistant"], .assistant',
      userMessage: '.agent-chat__list__item--human, .agent-chat__bubble--human, [data-speaker="human"], [class*="user"], [class*="mine"], [data-role="user"]'
    }
  };

  function loadCfg() {
    var saved = {};
    try { saved = GM_getValue('yb_cfg', {}) || {}; } catch (e) { saved = {}; }
    var cfg = JSON.parse(JSON.stringify(DEFAULTS));
    Object.keys(saved).forEach(function (k) {
      if (k === 'selectors') {
        Object.keys(saved.selectors || {}).forEach(function (sk) { cfg.selectors[sk] = saved.selectors[sk]; });
      } else if (saved[k] !== undefined) { cfg[k] = saved[k]; }
    });
    return cfg;
  }

  function saveCfg(cfg) { try { GM_setValue('yb_cfg', cfg); } catch (e) { /* 存储失败不致命 */ } }

  var CFG = loadCfg();
  var SESSION_ID = 'yb-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
  var state = {
    serverCfg: null,
    loopCount: 0,
    processed: new WeakSet(),
    busy: false,
    lastMutation: 0,
    started: false,
    autoSending: false,
    incompleteSince: new WeakMap(),
    watchdogTimer: null,
    recentExec: new Map(),
    bootstrapInjectedAt: 0,
    task: null,
    turn: 0,
    sessionId: SESSION_ID,
    pendingSend: null,
    outbound: null,
    route: location.href
  };
  var EXEC_DEDUPE_MS = 30000;

  // ---------------------------------------------------------------------
  // 浮层面板
  // ---------------------------------------------------------------------
  var panel = null;
  function ui(text, opts) {
    if (!panel) {
      panel = document.createElement('div');
      panel.id = 'yb-panel';
      var host = document.getElementById('yb-agent');
      panel.style.cssText = host
        ? 'padding:8px 0;white-space:pre-wrap;font:12px/1.5 sans-serif'
        : 'position:fixed;right:14px;bottom:14px;z-index:2147483647;max-width:340px;padding:10px;background:#20242b;color:#eee;white-space:pre-wrap;font:12px/1.5 sans-serif';
      (host || document.body).appendChild(panel);
    }
    panel.textContent = text;
    panel.style.display = 'block';
    if (opts && opts.continue) {
      var btn = document.createElement('button');
      btn.textContent = '继续';
      btn.style.cssText = 'margin-left:8px;padding:2px 10px;cursor:pointer';
      btn.onclick = opts.continue;
      panel.appendChild(btn);
    }
    if (opts && opts.autoHideMs) {
      var t = opts.autoHideMs;
      setTimeout(function () { if (panel.textContent.indexOf(text.slice(0, 12)) !== -1) { panel.style.display = 'none'; } }, t);
    }
  }

  // ---------------------------------------------------------------------
  // Token / HTTP（RFC §2.2 / §3.7）
  // ---------------------------------------------------------------------
  function getToken(forcePrompt) {
    var tok = null;
    try { tok = GM_getValue('yb_token', null); } catch (e) { tok = null; }
    if (!tok || forcePrompt) {
      tok = window.prompt('请粘贴本地服务启动时打印的 Bridge Token：', '');
      if (tok && tok.trim()) {
        tok = tok.trim();
        try { GM_setValue('yb_token', tok); } catch (e) { /* 下次再问 */ }
        return tok;
      }
      return null;
    }
    return tok;
  }

  function request(method, path, body) {
    return new Promise(function (resolve, reject) {
      if (!/^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d{1,5})?$/.test(CFG.baseUrl)) {
        reject(new Error('服务地址必须是本机回环 HTTP 地址，未发送 Token'));
        return;
      }
      var token = getToken(false);
      if (!token) { reject(new Error('NO_TOKEN')); return; }
      GM_xmlhttpRequest({
        method: method,
        url: CFG.baseUrl + path,
        headers: { 'Content-Type': 'application/json', 'X-Bridge-Token': token },
        data: body ? JSON.stringify(body) : undefined,
        timeout: (state.serverCfg && state.serverCfg.cmd_timeout_ms ? state.serverCfg.cmd_timeout_ms : 120000) + 10000,
        onload: function (res) {
          var data;
          try { data = JSON.parse(res.responseText); } catch (e) { reject(new Error('BAD_JSON')); return; }
          if (res.status >= 200 && res.status < 300) { resolve(data); }
          else {
            var err = new Error(((data && data.code) || ('HTTP_' + res.status))
              + (data && data.error ? ': ' + data.error : ''));
            reject(err);
          }
        },
        onerror: function () { reject(new Error('NETWORK')); },
        ontimeout: function () { reject(new Error('TIMEOUT')); }
      });
    });
  }

  function fetchConfig() {
    return request('GET', '/config').then(function (cfg) {
      if (!cfg.ok || !Array.isArray(cfg.sandbox_roots) || !cfg.sandbox_roots.length) {
        throw new Error('本地服务没有可用工作区');
      }
      state.serverCfg = cfg;
      if (typeof cfg.max_loop_depth === 'number') { CFG.maxLoop = cfg.max_loop_depth; }
      renderWorkspaces();
      return cfg;
    });
  }

  // ---------------------------------------------------------------------
  // DOM 注入（RFC §3.7：原生 setter + input 事件，React 受控组件必需）
  // ---------------------------------------------------------------------
  function findInput() {
    var els = document.querySelectorAll(CFG.selectors.input);
    for (var i = els.length - 1; i >= 0; i--) {
      var el = els[i];
      if (el.offsetParent !== null || el.getClientRects().length > 0) { return el; }
    }
    return null;
  }

  function findSendButton() {
    var els = document.querySelectorAll(CFG.selectors.sendButton);
    for (var i = els.length - 1; i >= 0; i--) {
      var el = els[i];
      if (!el.disabled && el.getAttribute('aria-disabled') !== 'true'
        && !/disabled|SendButton_sendStop__/i.test(el.className || '')
        && (el.offsetParent !== null || el.getClientRects().length > 0)) { return el; }
    }
    return null;
  }

  function setInputValue(el, text) {
    if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') {
      var proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      var setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
      setter.call(el, text);
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    } else {
      el.focus();
      var selection = window.getSelection();
      var range = document.createRange();
      range.selectNodeContents(el);
      selection.removeAllRanges();
      selection.addRange(range);
      var inserted = typeof document.execCommand === 'function'
        && document.execCommand(text ? 'insertText' : 'delete', false, text || null);
      if (!inserted) {
        el.textContent = text;
        el.dispatchEvent(new InputEvent('input', { bubbles: true, data: text, inputType: 'insertText' }));
      }
    }
  }

  function clickSend(el) {
    var btn = findSendButton();
    if (btn) { btn.click(); return true; }
    // 兜底：回车
    el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true }));
    return true;
  }

  function normalizeText(value) {
    return String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
  }

  function sendMessage(text, manual, task) {
    var el = findInput();
    if (!el) { ui('找不到输入框，请在 Agent 面板查看结果并手动发送。'); return false; }
    var current = inputText(el);
    var owned = task && normalizeText(current) === normalizeText(task.text);
    if (current.trim() && !owned) {
      showPendingSend(text, manual, task, '输入框有草稿，未覆盖。');
      return false;
    }
    if (!manual && state.loopCount >= CFG.maxLoop) {
      showPendingSend(text, manual, task, '已达循环上限（' + CFG.maxLoop + '）。');
      return false;
    }
    if (!manual) { state.loopCount += 1; }
    var turn = state.turn;
    var route = location.href;
    state.outbound = { text: text, task: task, turn: turn };
    setInputValue(el, text);
    state.autoSending = true;
    setTimeout(function () {
      if (turn !== state.turn || route !== location.href || (task && !isCurrentTask(task))) {
        state.autoSending = false;
        return;
      }
      if (normalizeText(inputText(el)) !== normalizeText(text)) {
        state.autoSending = false;
        ui('输入已变化，未自动发送；结果仍保留在面板。');
        return;
      }
      if (task) {
        markHistory();
        task.canReceive = true;
        armReplyTimeout(task);
      }
      clickSend(el);
      state.autoSending = false;
      setTimeout(function () {
        if (turn !== state.turn) { return; }
        var cur = findInput();
        if (cur && normalizeText(inputText(cur)) === normalizeText(text)) {
          ui('发送可能未成功：文本仍留在输入框。请手动点击发送。');
        } else if (state.outbound && state.outbound.text === text) { state.outbound = null; }
      }, 1800);
    }, 120);
    return true;
  }

  function inputText(el) {
    if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') { return el.value; }
    function editableText(node) {
      if (node.nodeType === 3) { return node.data; }
      if (node.nodeType !== 1) { return ''; }
      if (node.tagName === 'BR') { return '\n'; }
      if (node.childNodes.length === 1 && node.firstChild.nodeName === 'BR') { return ''; }
      var text = '';
      var previousBlock = false;
      Array.prototype.forEach.call(node.childNodes, function (child, i) {
        var block = child.nodeType === 1 && /^(P|DIV|LI|PRE|H[1-6])$/.test(child.tagName);
        if (i > 0 && (block || previousBlock)) { text += '\n'; }
        text += editableText(child);
        previousBlock = block;
      });
      return text;
    }
    return editableText(el);
  }

  function showPendingSend(text, manual, task, reason) {
    state.pendingSend = { text: text, manual: manual, task: task, turn: state.turn };
    ui(reason + ' 结果已保留；清空草稿后点击继续。', {
      continue: function () {
        var pending = state.pendingSend;
        if (!pending || pending.turn !== state.turn) { return; }
        state.loopCount = 0;
        request('POST', '/loop-reset', { session_id: state.sessionId }).then(function () {
          if (pending.turn !== state.turn) { return; }
          state.pendingSend = null;
          sendMessage(pending.text, pending.manual, pending.task);
        }).catch(function (e) { ui('恢复失败: ' + e.message); });
      }
    });
  }

  function renderAgentPanel() {
    var host = document.createElement('section');
    host.id = 'yb-agent';
    host.setAttribute('aria-label', '本地 Agent');
    host.style.cssText = 'position:fixed;right:16px;bottom:16px;z-index:2147483647;width:min(370px,calc(100vw - 32px));box-sizing:border-box;padding:12px;border:1px solid #536078;border-radius:10px;background:#20242b;color:#f4f6fa;font:13px/1.5 sans-serif;box-shadow:0 4px 20px #0004';
    var title = document.createElement('strong');
    title.textContent = 'Yuanbao Bridge · 本地 Agent';
    host.appendChild(title);
    var mode = document.createElement('label');
    mode.style.cssText = 'display:block;margin:8px 0';
    var toggle = document.createElement('input');
    toggle.type = 'checkbox';
    toggle.id = 'yb-agent-mode';
    toggle.checked = CFG.agentMode;
    toggle.onchange = function () {
      stopTask();
      CFG.agentMode = toggle.checked;
      saveCfg(CFG);
      ui(CFG.agentMode ? 'Agent 模式开启：明确的本地任务由桥接器执行，闲聊保持原样。' : 'Agent 模式关闭：使用原有工具标记模式。');
    };
    mode.appendChild(toggle);
    mode.appendChild(document.createTextNode(' 接管本地文件任务'));
    host.appendChild(mode);
    var select = document.createElement('select');
    select.id = 'yb-workspace';
    select.setAttribute('aria-label', '当前工作区');
    select.style.cssText = 'width:100%;box-sizing:border-box;margin-bottom:8px;padding:5px';
    select.onchange = function () {
      stopTask();
      CFG.workspaceIndex = Number(select.value);
      saveCfg(CFG);
      ui('工作区已切换；只允许操作服务端已授权的目录。');
    };
    host.appendChild(select);
    function button(label, id, action) {
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.id = id;
      btn.textContent = label;
      btn.style.cssText = 'padding:4px 9px;margin-right:6px;cursor:pointer';
      btn.onclick = action;
      host.appendChild(btn);
    }
    button('执行输入框任务', 'yb-agent-run', function () {
      var input = findInput();
      if (!input || !inputText(input).trim()) { ui('请先在元宝输入框中填写文件任务。'); return; }
      startTask(inputText(input));
    });
    button('停止', 'yb-agent-stop', stopTask);
    button('自检', 'yb-agent-check', selfCheck);
    var details = document.createElement('details');
    details.open = true;
    details.style.cssText = 'margin-top:8px';
    var summary = document.createElement('summary');
    summary.textContent = '本地执行记录（以真实结果为准）';
    details.appendChild(summary);
    var result = document.createElement('pre');
    result.id = 'yb-agent-result';
    result.setAttribute('aria-live', 'polite');
    result.style.cssText = 'max-height:230px;overflow:auto;white-space:pre-wrap;overflow-wrap:anywhere;font:12px/1.5 monospace;margin:6px 0';
    details.appendChild(result);
    host.appendChild(details);
    document.body.appendChild(host);
  }

  function renderWorkspaces() {
    var select = document.getElementById('yb-workspace');
    if (!select || !state.serverCfg) { return; }
    var roots = state.serverCfg.sandbox_roots;
    if (!Number.isInteger(CFG.workspaceIndex) || !roots[CFG.workspaceIndex]) { CFG.workspaceIndex = 0; }
    select.textContent = '';
    roots.forEach(function (root, i) {
      var option = document.createElement('option');
      option.value = String(i);
      option.textContent = root;
      select.appendChild(option);
    });
    select.value = String(CFG.workspaceIndex);
  }

  function taskLog(text) {
    var output = document.getElementById('yb-agent-result');
    if (!output) { return; }
    var entry = document.createElement('div');
    entry.textContent = text;
    output.appendChild(entry);
    while (output.children.length > 24) { output.firstChild.remove(); }
    output.scrollTop = output.scrollHeight;
  }

  function markHistory() {
    document.querySelectorAll(CFG.selectors.message).forEach(function (el) { state.processed.add(el); });
  }

  function isCurrentTask(task) {
    return state.task === task && task.turn === state.turn && task.route === location.href && task.status !== 'cancelled';
  }

  function stopTask() {
    state.turn += 1;
    state.pendingSend = null;
    state.outbound = null;
    state.autoSending = false;
    if (state.task) { clearTimeout(state.task.responseTimer); }
    if (state.task && state.task.status !== 'completed' && state.task.status !== 'failed') {
      state.task.status = 'cancelled';
      state.task.waiting = false;
    }
    markHistory();
    ui('已停止后续调用与回填；已提交的本地操作不会回滚，运行中的命令仍受服务端超时限制。');
  }

  function startTask(text) {
    if (isGenerating()) { ui('元宝仍在生成回复，请先停止生成或等待结束，再执行本地任务。'); return Promise.resolve(false); }
    if (state.busy) { ui('本地操作尚未结束，请稍候再开始新任务。'); return Promise.resolve(false); }
    state.route = location.href;
    stopTask();
    var task = {
      id: 'task-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 7),
      text: text,
      route: location.href,
      replyIndex: 1,
      turn: state.turn,
      status: 'connecting',
      root: '',
      waiting: false,
      toolCount: 0,
      repairs: 0,
      lastCall: null,
      lastPayload: null,
      requiresTool: true,
      origin: location.origin,
      sentCount: 0,
      replies: 0,
      lastSentAt: 0,
      adoptedRoute: false,
      phase: 'local',
      onModelText: null
    };
    task.replyId = task.id + '-1';
    state.task = task;
    state.busy = true;
    state.loopCount = 0;
    state.recentExec.clear();
    state.sessionId = SESSION_ID + '-' + task.id;
    taskLog('任务：' + text);
    ui('正在连接本地服务…');
    return fetchConfig().then(function (cfg) {
      if (!isCurrentTask(task)) { return false; }
      task.root = cfg.sandbox_roots[CFG.workspaceIndex];
      var input = findInput();
      if (input && normalizeText(inputText(input)) === normalizeText(text)) { setInputValue(input, ''); }
      var summary = A.planSummaryTask(text, task.root);
      if (summary) { return runSummaryTask(task, summary); }
      var plan = A.planLocalTask(text, task.root);
      if (plan) {
        task.requiresTool = false;
        return executeTaskCall(task, plan).then(function (payload) {
          if (!isCurrentTask(task)) { return false; }
          if (!plan.needsModel || !payload.ok) {
            task.status = payload.ok ? 'completed' : 'failed';
            task.waiting = false;
            queueTaskMessage(task, A.buildResultPrompt(task, plan, payload, CFG.maxLoop - task.toolCount)
              + '\n本地桥已结束本任务；仅根据上述真实结果答复，不再调用工具。');
            ui(payload.ok ? '本地任务已完成，真实结果见执行记录。' : '本地任务失败，原因见执行记录。');
          } else {
            task.status = 'waiting';
            task.waiting = true;
            queueTaskMessage(task, A.buildTaskPrompt(task, cfg, Object.assign({}, plan, payload)));
          }
          return true;
        });
      }
      var transform = A.planTransformTask(text, task.root);
      if (transform) { return runTransformTask(task, transform); }
      return executeTaskCall(task, { tool: 'list_dir', args: { path: task.root } }).then(function (payload) {
        if (!isCurrentTask(task)) { return false; }
        task.status = payload.ok ? 'waiting' : 'failed';
        task.waiting = payload.ok;
        queueTaskMessage(task, A.buildTaskPrompt(task, cfg, Object.assign({}, task.lastCall, payload)));
        return payload.ok;
      });
    }).catch(function (e) {
      if (!isCurrentTask(task)) { return false; }
      task.status = 'failed';
      task.waiting = false;
      var input = findInput();
      if (input && !inputText(input)) { setInputValue(input, text); }
      taskLog('任务失败: ' + e.message);
      ui('连接失败/任务未完成: ' + e.message + '；未自动重试写入。');
      return false;
    }).finally(function () { state.busy = false; });
  }

  function executeTaskCall(task, call) {
    if (!isCurrentTask(task)) { return Promise.reject(new Error('任务已停止')); }
    if (task.toolCount >= CFG.maxLoop) {
      task.status = 'paused';
      task.waiting = false;
      ui('已达工具循环上限，任务暂停；请检查记录后开始下一条任务。');
      return Promise.resolve({ ok: false, error: 'tool_call_limit' });
    }
    task.status = 'executing';
    task.waiting = false;
    task.toolCount += 1;
    task.lastCall = call;
    ui('正在执行: ' + call.tool + '（' + task.toolCount + '/' + CFG.maxLoop + '）');
    taskLog(call.tool + ' ' + JSON.stringify(call.args));
    return execTool(call.tool, call.args, null, 0, task).then(function (payload) {
      if (!isCurrentTask(task)) { return payload; }
      if (call.tool === 'write_file' && payload.ok) {
        if (task.toolCount >= CFG.maxLoop) {
          return { ok: false, error: '写入已提交，但达到工具上限，未读回核验；请勿重复写入。' };
        }
        task.toolCount += 1;
        return execTool('read_file', { path: call.args.path }, null, 0, task).then(function (verify) {
          if (!verify.ok) { return { ok: false, error: '写入已提交，读回核验失败: ' + verify.error }; }
          if (verify.result !== call.args.content) {
            return { ok: false, error: '写入已提交，读回核验失败：内容不一致或读取被截断，请检查文件；不要盲目重写。' };
          }
          return { ok: true, result: payload.result + '\n读回核验通过（内容完全一致）' };
        });
      }
      return payload;
    }).then(function (payload) {
      if (!isCurrentTask(task)) { return payload; }
      task.lastPayload = payload;
      taskLog((payload.ok ? '成功: ' : '失败: ') + String(payload.ok ? payload.result : payload.error));
      return payload;
    });
  }

  function armReplyTimeout(task) {
    if (!task.waiting) { return; }
    clearTimeout(task.responseTimer);
    task.responseTimer = setTimeout(function () {
      if (isCurrentTask(task) && task.waiting && !state.busy) {
        task.status = 'paused';
        task.waiting = false;
        taskLog('等待模型回复超时，已暂停，未重试本地操作。');
        ui('等待模型回复超时，任务已暂停；请检查发送状态和当前会话。');
      }
    }, CFG.hardTimeoutMs);
  }

  function runSummaryTask(task, plan) {
    return executeTaskCall(task, { tool: 'read_file', args: { path: plan.readPath } }).then(function (payload) {
      if (!isCurrentTask(task)) { return false; }
      if (!payload.ok) {
        task.status = 'failed';
        task.waiting = false;
        queueTaskMessage(task, A.buildResultPrompt(task, { tool: 'read_file', args: { path: plan.readPath } },
          payload, CFG.maxLoop - task.toolCount) + '\n本地桥已结束本任务；不要声称输入文件已读取。');
        ui('读取输入文件失败，任务结束。');
        return false;
      }
      if (typeof payload.result !== 'string' || payload.result.length > 32000) {
        task.status = 'failed';
        task.waiting = false;
        taskLog('输入文件过大或无法作为文本发送给云端模型。');
        ui('输入文件过大或无法作为文本发送，任务结束。');
        return false;
      }
      task.phase = 'model';
      task.waiting = true;
      task.requiresTool = false;
      task.onModelText = function (reply) {
        var text = String(reply || '').split('\n').filter(function (line) {
          return !/任务关联号/.test(line);
        }).join('\n').trim();
        if (!text) {
          task.status = 'paused';
          task.waiting = false;
          taskLog('模型未返回总结正文。');
          ui('模型未返回总结正文，任务暂停。');
          return;
        }
        task.status = 'completed';
        task.waiting = false;
        taskLog('元宝总结已生成；文件内容由本地桥读取，未修改任何本地文件。');
        ui('总结已生成，见对话回复；未修改任何本地文件。');
      };
      queueTaskMessage(task, A.buildSummaryPrompt(task, plan, payload.result));
      ui('已读取输入文件，正在请求元宝总结…');
      return true;
    });
  }

  function runTransformTask(task, plan) {
    return executeTaskCall(task, { tool: 'read_file', args: { path: plan.readPath } }).then(function (payload) {
      if (!isCurrentTask(task)) { return false; }
      var readCall = { tool: 'read_file', args: { path: plan.readPath } };
      if (!payload.ok) {
        task.status = 'failed';
        task.waiting = false;
        queueTaskMessage(task, A.buildResultPrompt(task, readCall, payload, CFG.maxLoop - task.toolCount)
          + '\n本地桥已结束本任务；不要声称输入文件已读取。');
        ui('读取输入文件失败，任务结束。');
        return false;
      }
      if (typeof payload.result !== 'string' || payload.result.length > 32000) {
        task.status = 'failed';
        task.waiting = false;
        taskLog('输入文件过大或无法作为文本发送给云端模型。');
        ui('输入文件过大或无法作为文本发送，任务结束。');
        return false;
      }
      task.phase = 'model';
      task.waiting = true;
      task.requiresTool = false;
      task.onModelText = function (reply) {
        var content = A.extractModelContent(reply, plan.instruction, plan.format);
        if (!content) {
          task.status = 'paused';
          task.waiting = false;
          taskLog('模型未返回可写入内容。');
          ui('模型未返回可写入内容，任务暂停。');
          return;
        }
        return executeTaskCall(task, { tool: 'write_file', args: { path: plan.outPath, content: content } })
          .then(function (writePayload) {
            if (!isCurrentTask(task)) { return; }
            task.status = writePayload.ok ? 'completed' : 'failed';
            task.waiting = false;
            taskLog('已向模型请求输出并本地写入，结果以读回核验为准。');
            queueTaskMessage(task, A.buildResultPrompt(task, { tool: 'write_file', args: { path: plan.outPath } },
              writePayload, CFG.maxLoop - task.toolCount) + '\n本地桥已结束本任务；仅根据上述真实结果答复。');
            ui(writePayload.ok ? '本地处理完成，读回核验通过。' : '写入失败，详见执行记录。');
          });
      };
      queueTaskMessage(task, A.buildContentPrompt(task, plan, payload.result));
      ui('已读取输入文件，正在请求元宝生成输出内容…');
      return true;
    });
  }

  function queueTaskMessage(task, text) {
    task.canReceive = false;
    var turn = state.turn;
    setTimeout(function () {
      if (!isCurrentTask(task) || turn !== state.turn) { return; }
      if (sendMessage(text, false, task)) {
        task.sentCount += 1;
        task.lastSentAt = Date.now();
      }
    }, CFG.autoSendDelayMs);
  }

  // ---------------------------------------------------------------------
  // 系统提示词（RFC §2.4）
  // ---------------------------------------------------------------------
  function buildBootstrap() {
    return A.buildTaskPrompt({
      id: 'bootstrap',
      text: '本地工具桥已准备好。收到具体本地任务后使用工具；当前只需确认理解调用格式，不要执行示例。',
      root: state.serverCfg.sandbox_roots[CFG.workspaceIndex]
    }, state.serverCfg, null);
  }

  function injectBootstrap() {
    return fetchConfig().then(function () {
      var ok = sendMessage(buildBootstrap(), true);
      if (ok) {
        state.bootstrapInjectedAt = Date.now();
        ui('本地工具说明已提交发送；这不是云端系统指令。推荐直接使用 Agent 模式，无需每会话手动注入。');
      }
      return ok;
    }).catch(function (e) { ui('本地服务连接失败，未发送工具说明: ' + e.message); return false; });
  }

  // ---------------------------------------------------------------------
  // 一键自检：把"为什么没生效"直接显示出来
  // ---------------------------------------------------------------------
  function selfCheck() {
    var lines = ['—— Yuanbao Bridge 自检 ——'];
    var tok = null;
    try { tok = GM_getValue('yb_token', null); } catch (e) { tok = null; }
    lines.push(tok ? '✅ Token 已配置' : '❌ Token 未配置（菜单→设置 Bridge Token）');
    var input = findInput();
    var btn = findSendButton();
    lines.push(input ? '✅ 输入框已定位' : '❌ 输入框未找到（改 DEFAULTS.selectors.input）');
    lines.push(btn ? '✅ 发送按钮已定位' : '⚠ 发送按钮未找到（将尝试回车兜底）');
    lines.push('Agent 模式: ' + (CFG.agentMode ? '开启（无需手动注入）' : '关闭'));
    lines.push(state.bootstrapInjectedAt
      ? ('本页已提交工具说明（' + new Date(state.bootstrapInjectedAt).toLocaleTimeString() + '，未验证模型是否遵循）')
      : '本页尚未注入提示词（Agent 模式无需此步骤）');
    return request('GET', '/health').then(function (h) {
      lines.push('✅ 本地服务在线（协议 v' + h.protocol_version + '）');
      return request('GET', '/config').then(function (c) {
        lines.push('✅ 沙箱根: ' + ((c.sandbox_roots || []).join(' ; ') || '(未配置)'));
        ui(lines.join('\n'), { autoHideMs: 20000 });
      });
    }).catch(function (e) {
      lines.push('❌ 本地服务不可达: ' + e.message + '（先启动 server，确认 ' + CFG.baseUrl + '）');
      ui(lines.join('\n'), { autoHideMs: 20000 });
    });
  }

  // ---------------------------------------------------------------------
  // 工具调用处理（confirm → exec → 回填）
  // ---------------------------------------------------------------------
  function execTool(tool, args, confirmToken, depth, task, context) {
    depth = depth || 0;
    context = context || { turn: state.turn, route: location.href };
    function active() {
      return context.turn === state.turn && context.route === location.href && (!task || isCurrentTask(task));
    }
    if (!active()) { return Promise.reject(new Error('任务已停止或会话已变化')); }
    return request('POST', '/exec', {
      tool: tool,
      args: args,
      confirm_token: confirmToken || null,
      session_id: state.sessionId
    }).then(function (resp) {
      if (!active()) { return { ok: false, error: '任务已停止或会话已变化' }; }
      if (resp && resp.need_confirm) {
        if (depth >= 2) { return { ok: false, error: '确认重试次数超限，已中止' }; }
        var yes = window.confirm(resp.confirm_question || '确认执行该命令？');
        if (!yes) {
          if (task) { task.userDenied = true; }
          return { ok: false, error: '用户拒绝执行' };
        }
        return execTool(tool, args, resp.confirm_token, depth + 1, task, context);
      }
      return resp;
    });
  }

  function injectResult(payload) {
    var turn = state.turn;
    var route = location.href;
    var body = payload.ok ? String(payload.result) : ('[error] ' + String(payload.error || 'unknown'));
    var text = '[[TOOL_RESULT]]\n' + P.sanitizeResult(body) + '\n[/TOOL_RESULT]';
    setTimeout(function () { if (turn === state.turn && route === location.href) { sendMessage(text, false); } }, CFG.autoSendDelayMs);
  }

  function execSignature(tool, args, text) {
    try { return tool + '|' + JSON.stringify(args); }
    catch (e) { return tool + '|' + String(text).slice(0, 300); }
  }

  function handleTaskReply(el, text, parsed) {
    var task = state.task;
    if (!task || !isCurrentTask(task) || !task.waiting || !task.canReceive) { return false; }
    if (task.phase === 'model') {
      if (parsed.kind === 'incomplete') { return false; }
      clearTimeout(task.responseTimer);
      task.replies += 1;
      task.phase = 'local';
      task.waiting = false;
      task.canReceive = false;
      var handler = task.onModelText;
      task.onModelText = null;
      if (handler) {
        state.busy = true;
        Promise.resolve().then(function () { return handler(text); }).catch(function (e) {
          if (!isCurrentTask(task)) { return; }
          task.status = 'failed';
          taskLog('模型内容写入失败: ' + e.message);
          ui('模型内容写入失败: ' + e.message);
        }).then(function () { state.busy = false; });
      }
      return true;
    }
    if (parsed.kind === 'tool') {
      var requestId = parsed.args._request_id;
      if (requestId && requestId !== task.replyId) { return true; }
      if (!requestId) { parsed = { kind: 'error', reason: 'missing_request_id' }; }
    }
    clearTimeout(task.responseTimer);
    task.replies += 1;
    if (parsed.kind === 'none' && !task.requiresTool) {
      task.status = 'completed';
      task.waiting = false;
      ui('模型回复已完成；文件操作以本地执行记录为准。');
      return true;
    }
    if (parsed.kind !== 'tool') {
      if (task.repairs >= 1) {
        task.status = 'paused';
        task.waiting = false;
        taskLog('元宝未调用工具，已暂停；未将文字回复视为文件操作成功。');
        ui('元宝未调用工具，已暂停；可用“读取 路径”“写入 路径，内容为：正文”直接操作。');
        return true;
      }
      task.repairs += 1;
      queueTaskMessage(task, A.buildTaskPrompt(task, state.serverCfg,
        Object.assign({}, task.lastCall, task.lastPayload))
        + '\n上轮未产生可执行调用。若需要本地操作，请输出一个完整工具标记；不能完成就明确说明，不要声称文件已修改。');
      ui('未收到完整工具调用，正在纠正一次；再次无调用将暂停。');
      return true;
    }
    if (task.toolCount >= CFG.maxLoop) {
      task.status = 'paused';
      task.waiting = false;
      ui('已达工具循环上限，未执行本轮操作。请检查记录后开始下一条任务。');
      return true;
    }
    var call = { tool: parsed.tool, args: Object.assign({}, parsed.args) };
    delete call.args._request_id;
    task.replyIndex += 1;
    task.replyId = task.id + '-' + task.replyIndex;
    state.busy = true;
    executeTaskCall(task, call).then(function (payload) {
      if (!isCurrentTask(task)) { return; }
      task.status = task.userDenied ? 'paused' : 'waiting';
      task.waiting = !task.userDenied;
      task.requiresTool = !payload.ok;
      queueTaskMessage(task, A.buildResultPrompt(task, call, payload, CFG.maxLoop - task.toolCount));
      ui(task.userDenied ? '用户已拒绝，任务暂停。' : (payload.ok ? '工具执行完成，等待模型继续。' : '工具失败，已回填明确错误。'));
    }).catch(function (e) {
      if (!isCurrentTask(task)) { return; }
      task.status = 'failed';
      task.waiting = false;
      taskLog('桥接错误: ' + e.message + '；请求结果可能不确定，未自动重试。');
      ui('桥接错误: ' + e.message + '；未自动重试写入，请检查实际文件。');
    }).finally(function () { state.busy = false; });
    return true;
  }

  function handleAssistantMessage(el, text) {
    var parsed = P.parseToolCall(text);
    if (CFG.agentMode) { return handleTaskReply(el, text, parsed); }
    if (parsed.kind === 'tool') {
      var turn = state.turn;
      var route = location.href;
      var now = Date.now();
      state.recentExec.forEach(function (ts, k) {
        if (now - ts > EXEC_DEDUPE_MS) { state.recentExec.delete(k); }
      });
      var sig = execSignature(parsed.tool, parsed.args || {}, text);
      var last = state.recentExec.get(sig);
      if (last && now - last < EXEC_DEDUPE_MS) {
        return true;   // 重复渲染的同一调用，静默跳过
      }
      state.recentExec.set(sig, now);
      ui('调用工具: ' + parsed.tool);
      state.busy = true;   // P1-7：执行期间串行化
      execTool(parsed.tool, parsed.args || {}).then(function (resp) {
        if (turn !== state.turn || route !== location.href) { return; }
        injectResult(resp || { ok: false, error: 'empty response' });
        ui('工具 ' + parsed.tool + ' ' + ((resp && resp.ok) ? '完成' : '失败'));
      }).catch(function (e) {
        if (turn !== state.turn || route !== location.href) { return; }
        injectResult({ ok: false, error: '本地服务不可达/被拒: ' + e.message });
        if (e.message === 'NO_TOKEN' || e.message === 'token_invalid') { getToken(true); }
        ui('桥接错误: ' + e.message);
      }).then(function () {
        state.busy = false;
      });
      return true;
    }
    if (parsed.kind === 'incomplete') {
      // 流式中途：等待完成信号看门狗，不在这里动作
      return false;
    }
    if (parsed.kind === 'error') {
      ui('工具标记解析失败(' + parsed.reason + ')，已忽略。', { autoHideMs: 5000 });
      return true;
    }
    return false;
  }

  // ---------------------------------------------------------------------
  // 观察者（完成信号 = 发送按钮可用 + 静默窗口）
  // ---------------------------------------------------------------------
  function adoptFirstSendRoute(task) {
    if (!CFG.agentMode || !task || task.status === 'cancelled'
      || task.sentCount === 0 || task.replies > 0 || task.lastSentAt === 0) { return false; }
    if (location.origin !== task.origin || Date.now() - task.lastSentAt > 60000) { return false; }
    var body = document.body;
    if (!body) { return false; }
    var bodyText = body.innerText || body.textContent || '';
    if (bodyText.indexOf(task.id) === -1) { return false; }
    task.adoptedRoute = true;
    state.route = location.href;
    task.route = location.href;
    taskLog('首次发送已建立新会话，继续本任务。');
    return true;
  }

  function scanMessages() {
    if (location.href !== state.route) {
      if (!adoptFirstSendRoute(state.task)) {
        state.route = location.href;
        state.bootstrapInjectedAt = 0;
        stopTask();
        ui('会话地址已变化，已停止旧任务；请在当前会话重新发起任务。');
        return;
      }
    }
    if (state.busy || isGenerating()) { return; }
    if (CFG.agentMode && (!state.task || !state.task.waiting)) { return; }
    var nodes = document.querySelectorAll(CFG.selectors.message);
    for (var i = nodes.length - 1; i >= 0; i--) {
      var el = nodes[i];
      if (state.processed.has(el)) { continue; }
      var text = (el.innerText || el.textContent || '').trim();
      if (!text || (!CFG.agentMode && text.indexOf(P.START) === -1)) { continue; }
      if (el.querySelector && el.querySelector(CFG.selectors.message)) { continue; }
      if (text.indexOf('[[TOOL_RESULT]]') !== -1
        || text.indexOf('【系统提示：本地工具桥') !== -1
        || text.indexOf('⟦') !== -1) {
        state.processed.add(el);
        continue;
      }
      if (CFG.selectors.userMessage && el.closest(CFG.selectors.userMessage)) {
        state.processed.add(el);
        continue;
      }
      if (CFG.selectors.assistantMessage && !el.closest(CFG.selectors.assistantMessage)) { continue; }
      // P1-3：未完成（流式中途）不标记；看门狗超时则丢弃并告警
      var parsed = P.parseToolCall(text);
      if (parsed.kind === 'incomplete') {
        var since = state.incompleteSince.get(el);
        if (!since) {
          state.incompleteSince.set(el, Date.now());
          if (state.watchdogTimer) { clearTimeout(state.watchdogTimer); }
          state.watchdogTimer = setTimeout(scanMessages, CFG.hardTimeoutMs);
        } else if (Date.now() - since >= CFG.hardTimeoutMs) {
          state.processed.add(el);
          ui('工具标记不完整且超时，已丢弃该轮。', { autoHideMs: 8000 });
        } else {
          if (state.watchdogTimer) { clearTimeout(state.watchdogTimer); }
          state.watchdogTimer = setTimeout(scanMessages, CFG.hardTimeoutMs - (Date.now() - since));
        }
        continue;
      }
      // 标记避免重复
      state.processed.add(el);
      if (handleAssistantMessage(el, text)) { return; }
    }
  }

  function isGenerating() {
    if (!CFG.selectors.stopButton) { return false; }
    return Array.prototype.some.call(document.querySelectorAll(CFG.selectors.stopButton), function (el) {
      return !el.disabled && (el.offsetParent !== null || el.getClientRects().length > 0);
    });
  }

  function armObserver() {
    var timer = null;
    function schedule() {
      if (timer) { clearTimeout(timer); }
      timer = setTimeout(check, CFG.completeQuietMs);
    }
    function check() {
      // 完成检测：静默窗口内无新变更
      if (Date.now() - state.lastMutation >= CFG.completeQuietMs) { scanMessages(); }
      else { timer = setTimeout(check, 400); }
    }
    var mo = new MutationObserver(function (records) {
      if (records.every(function (record) {
        var el = record.target.nodeType === 1 ? record.target : record.target.parentElement;
        return el && el.closest('#yb-agent');
      })) { return; }
      state.lastMutation = Date.now();
      schedule();
    });
    mo.observe(document.body, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['disabled', 'aria-busy', 'aria-disabled', 'class'] });
    window.addEventListener('popstate', scanMessages);
    window.addEventListener('hashchange', scanMessages);
  }

  function armManualSendReset() {
    function onManualSend(e) {
      if (state.autoSending || (e.target.closest && e.target.closest('#yb-agent'))) { return; }
      var input = findInput();
      var text = input ? inputText(input) : '';
      if (state.outbound && state.outbound.turn === state.turn && state.outbound.text === text) {
        if (state.outbound.task && isCurrentTask(state.outbound.task)) {
          state.outbound.task.canReceive = true;
          markHistory();
          armReplyTimeout(state.outbound.task);
        }
        state.outbound = null;
        return;
      }
      if (CFG.agentMode && A.isLocalTask(text)) {
        e.preventDefault();
        e.stopImmediatePropagation();
        startTask(text);
        return;
      }
      stopTask();
      state.loopCount = 0;
      state.recentExec.clear();
      state.sessionId = SESSION_ID + '-' + state.turn;
    }
    document.addEventListener('keydown', function (e) {
      var input = findInput();
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229
        && input && (e.target === input || input.contains(e.target))) { onManualSend(e); }
    }, true);
    document.addEventListener('click', function (e) {
      var btn = e.target && e.target.closest ? e.target.closest(CFG.selectors.sendButton) : null;
      if (btn) { onManualSend(e); }
    }, true);
    document.addEventListener('submit', function (e) {
      var input = findInput();
      if (input && e.target.contains(input)) { onManualSend(e); }
    }, true);
  }

  // ---------------------------------------------------------------------
  // 菜单与启动
  // ---------------------------------------------------------------------
  function registerMenus() {
    GM_registerMenuCommand('设置 Bridge Token', function () { getToken(true); });
    GM_registerMenuCommand('注入系统提示词并发送', function () { injectBootstrap(); });
    GM_registerMenuCommand((CFG.autoInject ? '关闭' : '开启') + '自动注入', function () {
      CFG.autoInject = !CFG.autoInject; saveCfg(CFG);
      ui('自动注入已' + (CFG.autoInject ? '开启' : '关闭'));
    });
    GM_registerMenuCommand('查看连接状态', function () {
      request('GET', '/health').then(function (h) {
        ui('服务在线 · 协议 v' + h.protocol_version);
      }).catch(function (e) { ui('服务不可达: ' + e.message); });
    });
    GM_registerMenuCommand('一键自检', function () { selfCheck(); });
    GM_registerMenuCommand('设置服务地址', function () {
      var u = window.prompt('本地服务地址（含端口，例如 http://127.0.0.1:8765）：', CFG.baseUrl);
      if (u && u.trim()) {
        var next = u.trim().replace(/\/+$/, '');
        if (!/^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d{1,5})?$/.test(next)) {
          ui('仅允许 http://127.0.0.1 或 http://localhost 的本机服务地址。');
          return;
        }
        CFG.baseUrl = next;
        saveCfg(CFG);
        ui('服务地址已更新: ' + CFG.baseUrl);
      }
    });
    GM_registerMenuCommand('调试：打印候选元素', function () {
      ['chatRoot', 'message', 'input', 'sendButton'].forEach(function (k) {
        var els = document.querySelectorAll(CFG.selectors[k]);
        console.log('[YB] selector:', k, '=>', CFG.selectors[k], '| count:', els.length,
          '| last:', Array.prototype.slice.call(els).slice(-5));
      });
      ui('候选元素已输出到控制台（F12），用于校准 selectors。', { autoHideMs: 6000 });
    });
  }

  function start() {
    if (state.started) { return; }
    state.started = true;
    renderAgentPanel();
    registerMenus();
    try {
      Object.keys(CFG.selectors).forEach(function (key) {
        if (CFG.selectors[key]) { document.querySelector(CFG.selectors[key]); }
      });
    } catch (e) { ui('选择器配置无效，已停止自动操作: ' + e.message); return; }
    markHistory();
    armManualSendReset();
    fetchConfig().then(function () {
      if (CFG.autoInject && !CFG.agentMode) { setTimeout(injectBootstrap, 2500); }
      ui('本地 Agent 就绪：直接输入“列出当前目录”或“读取 文件名”，无需先注入提示词。');
    }).catch(function (e) { ui('本地服务未连接: ' + e.message + '；请启动服务并设置 Token。'); });
    armObserver();
  }

  window.__YB__ = { selfCheck: selfCheck, injectBootstrap: injectBootstrap, startTask: startTask, stopTask: stopTask, state: state };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start);
  } else {
    start();
  }
}());
