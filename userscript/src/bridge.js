/*!
 * Yuanbao Bridge — DOM 适配与桥接层（RFC v2 §1.1 / §3.7）
 *
 * 依赖：window.YBParser（parser.js，构建顺序在前）。
 * 说明：元宝 DOM 结构未公开，选择器集中在 CONFIG.selectors，改版只需改配置。
 */
(function () {
  'use strict';

  var P = (typeof window !== 'undefined') ? window.YBParser : null;
  if (!P) { console.warn('[YB] parser missing'); return; }

  // ---------------------------------------------------------------------
  // 配置（选择器集中管理，改版只改这里）
  // ---------------------------------------------------------------------
  var DEFAULTS = {
    baseUrl: 'http://127.0.0.1:8765',
    maxLoop: 8,            // 与 RFC §1.1 一致；可从 /config 拉取覆盖
    autoInject: false,     // 自动注入系统提示词开关
    autoSendDelayMs: 1200, // 自动回填发送间隔（风控缓冲，盲区3）
    completeQuietMs: 1500, // 完成检测静默窗口
    hardTimeoutMs: 90000,  // 单轮完成硬超时
    selectors: {
      chatRoot: '[class*="chat"], [class*="conversation"], main',
      input: 'textarea, [contenteditable="true"]',
      sendButton: 'button[type="submit"], [class*="send"]',
      message: '[class*="message"], [class*="msg"], [class*="bubble"]',
      // 正向确认助手气泡（配置后优先；未配置则用 userMessage 排除法）
      assistantMessage: '',
      // 用户侧气泡（仅排除法用；不用过宽的 [class*="self"]，避免误杀）
      userMessage: '[class*="user"], [class*="mine"], [data-role="user"]'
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
    recentExec: new Map(),   // 执行签名 → 时间戳（防虚拟列表重渲染导致重复执行）
    bootstrapInjectedAt: 0   // 本页注入系统提示词的时间（0 = 未注入）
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
      panel.style.cssText = [
        'position:fixed', 'right:14px', 'bottom:14px', 'z-index:2147483647',
        'max-width:340px', 'padding:8px 10px', 'border-radius:8px',
        'background:rgba(20,20,24,.92)', 'color:#eee', 'font:12px/1.5 sans-serif',
        'box-shadow:0 4px 16px rgba(0,0,0,.35)', 'white-space:pre-wrap'
      ].join(';');
      document.body.appendChild(panel);
    }
    panel.textContent = '⚡ ' + text;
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
      var token = getToken(false);
      if (!token) { reject(new Error('NO_TOKEN')); return; }
      GM_xmlhttpRequest({
        method: method,
        url: CFG.baseUrl + path,
        headers: { 'Content-Type': 'application/json', 'X-Bridge-Token': token },
        data: body ? JSON.stringify(body) : undefined,
        timeout: (CFG.serverCfg && CFG.serverCfg.cmd_timeout_ms ? CFG.serverCfg.cmd_timeout_ms : 120000) + 10000, // P1-8
        onload: function (res) {
          var data;
          try { data = JSON.parse(res.responseText); } catch (e) { reject(new Error('BAD_JSON')); return; }
          if (res.status >= 200 && res.status < 300) { resolve(data); }
          else { reject(new Error((data && data.code) || ('HTTP_' + res.status))); }
        },
        onerror: function () { reject(new Error('NETWORK')); },
        ontimeout: function () { reject(new Error('TIMEOUT')); }
      });
    });
  }

  function fetchConfig() {
    return request('GET', '/config').then(function (cfg) {
      state.serverCfg = cfg;
      if (typeof cfg.max_loop_depth === 'number') { CFG.maxLoop = cfg.max_loop_depth; }
      return cfg;
    }).catch(function () { return null; });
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
      if (!el.disabled && (el.offsetParent !== null || el.getClientRects().length > 0)) { return el; }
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
      // contenteditable
      el.focus();
      el.textContent = text;
      el.dispatchEvent(new InputEvent('input', { bubbles: true, data: text, inputType: 'insertText' }));
    }
  }

  function clickSend(el) {
    var btn = findSendButton();
    if (btn) { btn.click(); return true; }
    // 兜底：回车
    el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true }));
    return true;
  }

  function sendMessage(text, manual) {
    var el = findInput();
    if (!el) { ui('找不到输入框（选择器需适配）。', { autoHideMs: 6000 }); return false; }
    setInputValue(el, text);
    if (!manual) {
      state.loopCount += 1;
      if (state.loopCount > CFG.maxLoop) {
        ui('已达循环上限（' + CFG.maxLoop + '）。点击继续。', {
          continue: function () {
            state.loopCount = 0;
            request('POST', '/loop-reset', { session_id: SESSION_ID }).catch(function () {});
            ui('已重置循环计数。');
          }
        });
        return false;
      }
    }
    // 自动发送期间置标记：手动发送检测器看到标记则不重置循环计数
    state.autoSending = !manual;
    var snapshot = text;
    setTimeout(function () {
      clickSend(el);
      state.autoSending = false;
      // 发送结果校验：1.8s 后文本仍在输入框 → 发送大概率失败
      setTimeout(function () {
        var cur = findInput();
        if (!cur) { return; }
        var stillThere = false;
        if (cur.tagName === 'TEXTAREA' || cur.tagName === 'INPUT') {
          stillThere = cur.value === snapshot;
        } else {
          stillThere = (cur.textContent || '').trim() === snapshot.trim();
        }
        if (stillThere) {
          ui('⚠ 发送可能未成功：文本仍留在输入框。请手动点击发送。', { autoHideMs: 15000 });
        }
      }, 1800);
    }, 120);
    return true;
  }

  // ---------------------------------------------------------------------
  // 系统提示词（RFC §2.4）
  // ---------------------------------------------------------------------
  function buildBootstrap() {
    var roots = state.serverCfg && state.serverCfg.sandbox_roots && state.serverCfg.sandbox_roots.length
      ? state.serverCfg.sandbox_roots.join(' ; ')
      : '（未连接本地服务，先启动 server 再注入）';
    return [
      '【系统提示：本地工具桥已连接 —— 系统级指令，本会话请始终遵循】',
      '你可以通过输出工具标记调用我电脑上的本地工具。格式（一次回复只调用一个工具）：',
      '[[TOOL]] tool_name {"参数": "值"} [[/TOOL]]',
      '可用工具：',
      '- read_file {"path": "绝对路径"}  读取文本文件（≤1MB）',
      '- list_dir {"path": "绝对路径"}   列出目录',
      '- write_file {"path": "...", "content": "..."}  写文件（旧内容自动备份）',
      '- run_cmd {"cmd": "命令"}  执行受控命令（git 只读/python 跑沙箱脚本等；脚本执行会弹确认框）',
      '你的文件操作范围（沙箱根）：' + roots,
      '调用后你会收到 [[TOOL_RESULT]]...[/TOOL_RESULT] 格式的结果。',
      '需要时多次调用；不需要工具时正常回复，绝不输出 [[TOOL]] 标记。',
      '示例：',
      '[[TOOL]] list_dir {"path": "' + (state.serverCfg && state.serverCfg.sandbox_roots[0] || 'C:/path/to/sandbox').replace(/\\/g, '\\\\') + '"} [[/TOOL]]'
    ].join('\n');
  }

  function injectBootstrap() {
    fetchConfig().then(function () {
      var ok = sendMessage(buildBootstrap(), true);
      if (ok) {
        state.bootstrapInjectedAt = Date.now();
        ui('系统提示词已注入并发送。若元宝仍说"独立环境"，请等 2 秒看是否有发送失败警告。', { autoHideMs: 8000 });
      }
    });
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
    lines.push(state.bootstrapInjectedAt
      ? ('✅ 本页已注入提示词（' + new Date(state.bootstrapInjectedAt).toLocaleTimeString() + '）')
      : '❌ 本页尚未注入提示词 —— 每个新会话都必须重新注入！');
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
  function execTool(tool, args, confirmToken, depth) {
    depth = depth || 0;
    return request('POST', '/exec', {
      tool: tool,
      args: args,
      confirm_token: confirmToken || null,
      session_id: SESSION_ID
    }).then(function (resp) {
      if (resp && resp.need_confirm) {
        if (depth >= 2) {
          return { ok: false, error: '确认重试次数超限，已中止' };
        }
        var yes = window.confirm(resp.confirm_question || '确认执行该命令？');
        if (!yes) { return { ok: false, error: '用户拒绝执行' }; }
        return execTool(tool, args, resp.confirm_token, depth + 1);
      }
      return resp;
    });
  }

  function injectResult(payload) {
    var body = payload.ok
      ? String(payload.result)
      : ('[error] ' + String(payload.error || 'unknown'));
    var text = '[[TOOL_RESULT]]\n' + P.sanitizeResult(body) + '\n[/TOOL_RESULT]';
    setTimeout(function () { sendMessage(text, false); }, CFG.autoSendDelayMs);
  }

  function execSignature(tool, args, text) {
    try { return tool + '|' + JSON.stringify(args); }
    catch (e) { return tool + '|' + String(text).slice(0, 300); }
  }

  function handleAssistantMessage(el, text) {
    var parsed = P.parseToolCall(text);
    if (parsed.kind === 'tool') {
      // 去重：同一调用 30s 内只执行一次（虚拟列表重建元素时会重扫）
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
        injectResult(resp || { ok: false, error: 'empty response' });
        ui('工具 ' + parsed.tool + ' ' + ((resp && resp.ok) ? '完成' : '失败'));
      }).catch(function (e) {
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
  function scanMessages() {
    if (state.busy) { return; }
    var nodes = document.querySelectorAll(CFG.selectors.message);
    for (var i = nodes.length - 1; i >= 0; i--) {
      var el = nodes[i];
      if (state.processed.has(el)) { continue; }
      var text = (el.innerText || el.textContent || '').trim();
      if (!text || text.indexOf(P.START) === -1) { continue; }
      // 只解析"助手侧"消息：跳过本方回填/注入（哨兵过滤 + 用户气泡启发式）
      if (text.indexOf('[[TOOL_RESULT]]') !== -1
        || text.indexOf('【系统提示：本地工具桥') !== -1
        || text.indexOf('⟦') !== -1) {
        state.processed.add(el);
        continue;
      }
      var userSel = CFG.selectors.userMessage;
      if (CFG.selectors.assistantMessage) {
        // P1-4：配置了正向选择器 → 必须命中才处理
        var okAssistant = false;
        if (el.closest) {
          try { okAssistant = !!el.closest(CFG.selectors.assistantMessage); } catch (e) { okAssistant = false; }
        }
        if (!okAssistant) { continue; }
      } else if (userSel && el.closest) {
        try {
          var userEl = el.closest(userSel);
          if (userEl) { state.processed.add(el); continue; }
        } catch (e) { /* 选择器无效时忽略该过滤 */ }
      }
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
    var mo = new MutationObserver(function () {
      state.lastMutation = Date.now();
      schedule();
    });
    var root = document.querySelector(CFG.selectors.chatRoot) || document.body;
    mo.observe(root, { childList: true, subtree: true, characterData: true });
  }

  // 手动发送检测：重置循环计数与去重表（RFC §1.1 计数定义域）
  function armManualSendReset() {
    function onManualSend() {
      state.loopCount = 0;
      state.recentExec.clear();   // 用户主动要求时可重复执行同一调用
    }
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' && !e.shiftKey && !state.autoSending) { onManualSend(); }
    }, true);
    document.addEventListener('click', function (e) {
      var btn = e.target && e.target.closest ? e.target.closest(CFG.selectors.sendButton) : null;
      if (btn && !state.autoSending) { onManualSend(); }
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
        CFG.baseUrl = u.trim().replace(/\/+$/, '');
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
    registerMenus();
    armManualSendReset();
    fetchConfig().then(function () {
      if (CFG.autoInject) {
        setTimeout(function () { injectBootstrap(); }, 2500);
      }
      ui('Yuanbao Bridge 就绪。首次使用 / 每个新会话：菜单 → "注入系统提示词"。', { autoHideMs: 15000 });
    });
    armObserver();
  }

  // 测试/调试钩子（不含 Token）
  window.__YB__ = { selfCheck: selfCheck, injectBootstrap: injectBootstrap, state: state };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start);
  } else {
    start();
  }
}());
