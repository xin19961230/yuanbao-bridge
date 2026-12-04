(function () {
  'use strict';

  var D = window.YBADom;
  var C = window.YBAClient;
  var P = window.YBAPanel;
  var TERMINAL = ['completed', 'failed', 'paused', 'cancelled', 'interrupted'];
  var ACTIVE = ['queued', 'queued_model', 'planning', 'waiting_model', 'waiting_user', 'waiting_approval', 'running_tool'];
  var state = { internalSending: false, running: false, taskId: '', cursor: 0, heartbeat: null, stop: false };

  function delay(ms) { return new Promise(function (resolve) { setTimeout(resolve, ms); }); }

  function agentMode() { return GM_getValue('yba_agent_mode', true); }
  function allMessages() { return GM_getValue('yba_all_messages', false); }

  function isAgentTask(text) {
    if (allMessages()) return true;
    if (/^\/agent\b/i.test(text)) return true;
    if (/[A-Za-z]:[\\/]/.test(text)) return true;
    if (/(找到|搜索|查找).*(改成|修改|替换)/.test(text)) return true;
    if (!/(列出|读取|写入|搜索|查找|修改|替换|修复|运行|执行|整理|总结)/.test(text)) return false;
    return /(文件|目录|工作区|路径|代码|函数|变量|测试|报错|bug|\.[A-Za-z0-9]{1,8}\b|src[\\/])/i.test(text);
  }

  function clearPending() {
    GM_setValue('yba_pending_task', null);
    GM_setValue('yba_task_id', '');
    state.taskId = '';
  }

  function rememberPending(pending) {
    GM_setValue('yba_pending_task', pending);
    if (pending && pending.taskId) GM_setValue('yba_task_id', pending.taskId);
  }

  async function startTaskFromText(text) {
    if (state.running) {
      P.log('已有任务运行；请先停止或等待完成。');
      return;
    }
    var workspace = GM_getValue('yba_workspace', '');
    var pending = GM_getValue('yba_pending_task', null);
    var reuse = pending && pending.text === text && pending.workspace === workspace;
    var clientTaskId = reuse ? pending.clientTaskId : C.newClientTaskId();
    rememberPending({ clientTaskId: clientTaskId, text: text, workspace: workspace, at: Date.now() });
    P.setStatus('正在创建任务…');
    P.setTask(text);
    try {
      var created = await C.startTask({ clientTaskId: clientTaskId, text: text, workspace: workspace || undefined });
      var taskId = created.taskId;
      rememberPending({ clientTaskId: clientTaskId, text: text, workspace: workspace, taskId: taskId, at: Date.now() });
      var input = D.findInput();
      if (input && D.normalize(D.inputText(input)) === D.normalize(text)) D.setInputValue(input, '');
      runRelay(taskId);
    } catch (error) {
      P.setStatus('创建失败: ' + error.message);
      P.log('任务创建失败，输入未清空: ' + error.message);
      var current = D.findInput();
      if (current && !D.inputText(current).trim()) D.setInputValue(current, text);
      if (error.code === 'BAD_REQUEST' || error.code === 'TASK_STATE_CONFLICT' || error.code === 'BUSY') clearPending();
    }
  }

  function startHeartbeat(taskId) {
    stopHeartbeat();
    function beat() { C.heartbeat(taskId).catch(function () {}); }
    beat();
    state.heartbeat = setInterval(beat, 10000);
    document.addEventListener('visibilitychange', function () { if (!document.hidden) beat(); });
  }

  function stopHeartbeat() {
    if (state.heartbeat) clearInterval(state.heartbeat);
    state.heartbeat = null;
  }

  async function postReply(taskId, request, payload) {
    var body = {
      requestId: request.requestId,
      leaseToken: request.leaseToken,
      domComplete: true
    };
    Object.keys(payload || {}).forEach(function (key) { body[key] = payload[key]; });
    try {
      await C.modelReply(taskId, body);
    } catch (error) {
      if (error.code === 'MODEL_REPLY_STALE') return;
      throw error;
    }
  }

  async function waitOrNew(taskId, request, anchor, marker) {
    var cancel = { cancelled: false };
    var newRequest = null;
    var timer = setInterval(async function () {
      try {
        var next = await C.getModelRequest(taskId, 0);
        if (next && next.requestId && next.requestId !== request.requestId) {
          newRequest = next;
          cancel.cancelled = true;
          D.stopGenerating();
        }
      } catch (error) { /* the main wait will surface errors */ }
    }, 2000);
    var deadline = Number(request.deadline) ? Math.min(Number(request.deadline) - 10000, Date.now() + 110000) : Date.now() + 110000;
    var result = await D.waitReply(anchor, marker, { deadline: deadline, signal: cancel });
    clearInterval(timer);
    if (newRequest) return { newRequest: newRequest };
    return result;
  }

  async function handleModelRequest(taskId, request) {
    var marker = '【YBA-INTERNAL:' + taskId + ':' + request.requestId + '】';
    P.log('收到模型请求，正在发送内部提示…');
    var input = D.findInput();
    var draft = input ? D.inputText(input) : '';
    if (input && D.normalize(draft)) D.setInputValue(input, '');
    state.internalSending = true;
    var sent = await D.sendInternal(request.prompt, marker);
    state.internalSending = false;
    if (draft && D.normalize(draft)) {
      setTimeout(function () {
        var current = D.findInput();
        if (current && !D.inputText(current).trim()) D.setInputValue(current, draft);
      }, 1800);
    }
    if (!sent.ok) {
      if (draft) { var restore = D.findInput(); if (restore && !D.inputText(restore).trim()) D.setInputValue(restore, draft); }
      await postReply(taskId, request, { sendFailed: true });
      P.log('内部提示发送失败: ' + sent.reason + (sent.current ? ' current=' + sent.current : '') + (sent.expected ? ' expected=' + sent.expected : ''));
      return;
    }
    P.log('内部提示已发送，等待元宝回复…');
    var anchor = sent.anchor;
    if (!anchor) { await delay(1000); anchor = D.findAnchor(marker); }
    D.foldInternal(marker, taskId);
    if (!anchor) {
      await postReply(taskId, request, { anchorLost: true, reason: 'anchor_missing' });
      P.log('未找到回复锚点，已请求重试。');
      return;
    }
    var outcome = await waitOrNew(taskId, request, anchor, marker);
    if (outcome.newRequest) return;
    if (outcome.timeout || outcome.cancelled) {
      await postReply(taskId, request, { clientTimeout: true });
      P.log('等待元宝回复超时，已请求重试。');
      return;
    }
    if (outcome.anchorLost) {
      await postReply(taskId, request, { anchorLost: true, reason: outcome.reason });
      P.log('回复区间丢失: ' + outcome.reason);
      return;
    }
    await postReply(taskId, request, { text: outcome.text, domComplete: true });
  }

  async function runRelay(taskId) {
    if (state.running) return;
    state.running = true;
    state.stop = false;
    state.taskId = taskId;
    state.cursor = 0;
    P.setStatus('任务运行中');
    startHeartbeat(taskId);
    try {
      while (!state.stop) {
        var request = await C.getModelRequest(taskId, 10);
        if (request && request.requestId) {
          await handleModelRequest(taskId, request);
          continue;
        }
        if (request && request.state && TERMINAL.indexOf(request.state) !== -1) {
          finish(taskId, request.state);
          break;
        }
        var events = await C.events(taskId, state.cursor, 10);
        if (events.events && events.events.length) {
          state.cursor = events.nextCursor;
          P.renderEvents(events.events);
        }
        if (events.state && TERMINAL.indexOf(events.state) !== -1) {
          finish(taskId, events.state);
          break;
        }
      }
    } catch (error) {
      P.setStatus('中继错误: ' + error.message);
      P.log('中继错误: ' + error.message);
    } finally {
      state.running = false;
      stopHeartbeat();
    }
  }

  function finish(taskId, finalState) {
    P.setStatus('任务结束: ' + finalState);
    if (finalState !== 'paused' && finalState !== 'waiting_user') clearPending();
    P.log('任务状态: ' + finalState);
  }

  async function resumePending() {
    var pending = GM_getValue('yba_pending_task', null);
    if (!pending) return;
    if (pending.taskId) {
      try {
        var data = await C.getTask(pending.taskId);
        if (ACTIVE.indexOf(data.task.state) !== -1) { runRelay(pending.taskId); return; }
        if (data.task.state === 'paused' || data.task.state === 'waiting_user') {
          state.taskId = pending.taskId;
          P.setStatus('任务已暂停，可点击“重试”继续');
          return;
        }
        if (TERMINAL.indexOf(data.task.state) !== -1) clearPending();
      } catch (error) {
        P.log('恢复任务失败: ' + error.message);
      }
    } else if (pending.text) {
      var input = D.findInput();
      if (input && !D.inputText(input).trim()) D.setInputValue(input, pending.text);
    }
  }

  function interceptSend(event) {
    if (state.internalSending || !agentMode()) return;
    var text = '';
    if (event.type === 'keydown') {
      if (event.key !== 'Enter' || event.shiftKey || event.isComposing || event.keyCode === 229) return;
      var input = D.findInput();
      if (!input || (event.target !== input && !input.contains(event.target))) return;
      text = D.inputText(input);
    } else if (event.type === 'click') {
      var button = event.target && event.target.closest
        ? event.target.closest('#yuanbao-send-btn, [class*="SendButton_sendButton"], button[type="submit"], [class*="send"]')
        : null;
      if (!button) return;
      var el = D.findInput();
      text = el ? D.inputText(el) : '';
    } else if (event.type === 'submit') {
      var current = D.findInput();
      if (!current || !event.target.contains(current)) return;
      text = D.inputText(current);
    }
    if (!text.trim() || !isAgentTask(text)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    startTaskFromText(text);
  }

  function registerMenus() {
    GM_registerMenuCommand('设置 Bridge Token', function () { C.getToken(true); });
    GM_registerMenuCommand('设置 Node 桥地址', function () {
      var value = window.prompt('Node 桥地址（默认 http://127.0.0.1:8766）：', GM_getValue('yba_base_url', 'http://127.0.0.1:8766'));
      if (value && value.trim()) { GM_setValue('yba_base_url', value.trim().replace(/\/+$/, '')); location.reload(); }
    });
    GM_registerMenuCommand((agentMode() ? '关闭' : '开启') + ' Agent 模式', function () {
      GM_setValue('yba_agent_mode', !agentMode());
      P.log('Agent 模式: ' + (agentMode() ? '开启' : '关闭'));
      location.reload();
    });
    GM_registerMenuCommand((allMessages() ? '关闭' : '开启') + ' 所有消息交给 Agent', function () {
      GM_setValue('yba_all_messages', !allMessages());
      P.log('所有消息交给 Agent: ' + (allMessages() ? '开启' : '关闭'));
    });
    GM_registerMenuCommand('显示/隐藏原始协议', function () { document.documentElement.classList.toggle('yba-show-raw'); });
    GM_registerMenuCommand('自检', function () {
      C.health().then(function (data) { P.setStatus('在线 · ' + data.riskMode + ' · 工作区 ' + data.workspace); })
        .catch(function (error) { P.setStatus('离线: ' + error.message); });
    });
  }

  function start() {
    D.installStyles();
    P.ensure();
    registerMenus();
    document.addEventListener('click', interceptSend, true);
    document.addEventListener('keydown', interceptSend, true);
    document.addEventListener('submit', interceptSend, true);
    P.setStatus('本地 Agent 就绪（Node 桥 ' + C.cfg.baseUrl + '）');
    C.health().then(function (data) {
      P.setStatus('在线 · ' + data.riskMode + ' · 工作区 ' + data.workspace);
      resumePending();
    }).catch(function (error) {
      P.setStatus('Node 桥离线: ' + error.message);
    });
  }

  window.__YBA__ = { state: state, startTaskFromText: startTaskFromText, runRelay: runRelay, isAgentTask: isAgentTask };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
}());
