(function () {
  'use strict';

  var panel = null;
  var events = null;
  var statusLine = null;
  var taskLine = null;

  function ensure() {
    if (panel) return;
    panel = document.createElement('section');
    panel.id = 'yba-agent-panel';
    panel.setAttribute('aria-label', 'Yuanbao Local Agent');
    var title = document.createElement('strong');
    title.textContent = 'Yuanbao Local Agent';
    panel.appendChild(title);
    statusLine = document.createElement('div');
    statusLine.id = 'yba-agent-status';
    statusLine.textContent = '未连接';
    statusLine.style.margin = '6px 0';
    panel.appendChild(statusLine);
    taskLine = document.createElement('div');
    taskLine.id = 'yba-agent-task';
    taskLine.style.cssText = 'font-size:12px;color:#b8c0cc;margin-bottom:6px;white-space:pre-wrap';
    panel.appendChild(taskLine);
    var controls = document.createElement('div');
    panel.appendChild(controls);
    function button(label, action) {
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = label;
      btn.onclick = action;
      controls.appendChild(btn);
    }
    button('停止', function () {
      var taskId = GM_getValue('yba_task_id', '');
      if (taskId) window.YBAClient.cancel(taskId).catch(function (error) { log('停止失败: ' + error.message); });
    });
    button('重试', function () {
      var taskId = GM_getValue('yba_task_id', '');
      if (!taskId) return;
      var answer = window.prompt('如需回答 Agent 的问题，请填写；否则留空：', '');
      var payload = answer && answer.trim() ? { answer: answer.trim() } : {};
      window.YBAClient.resume(taskId, payload).then(function () {
        log('已请求重试');
        if (window.__YBA__) window.__YBA__.runRelay(taskId);
      }).catch(function (error) { log('重试失败: ' + error.message); });
    });
    button('显示原始协议', function () {
      document.documentElement.classList.toggle('yba-show-raw');
    });
    button('工作区', function () {
      var value = window.prompt('输入已授权的工作区绝对路径：', GM_getValue('yba_workspace', ''));
      if (!value || !value.trim()) return;
      window.YBAClient.selectWorkspace(value.trim()).then(function (data) {
        GM_setValue('yba_workspace', value.trim());
        log('工作区已切换: ' + (data.workspace || value.trim()));
      }).catch(function (error) { log('切换失败: ' + error.message); });
    });
    button('自检', function () {
      window.YBAClient.health().then(function (data) {
        setStatus('在线 · ' + data.riskMode + ' · 任务 ' + data.activeTasks + ' · 工作区 ' + data.workspace);
        log('健康检查通过 v' + data.version);
      }).catch(function (error) {
        setStatus('离线: ' + error.message);
        log('健康检查失败: ' + error.message);
      });
    });
    events = document.createElement('div');
    events.id = 'yba-agent-events';
    panel.appendChild(events);
    document.body.appendChild(panel);
  }

  function setStatus(text) {
    ensure();
    statusLine.textContent = text;
  }

  function setTask(text) {
    ensure();
    taskLine.textContent = text || '';
  }

  function log(text) {
    ensure();
    var line = document.createElement('div');
    line.textContent = '[' + new Date().toLocaleTimeString() + '] ' + text;
    events.appendChild(line);
    while (events.children.length > 40) events.removeChild(events.firstChild);
    events.scrollTop = events.scrollHeight;
  }

  function renderEvents(list) {
    ensure();
    if (!list || !list.length) return;
    for (var i = 0; i < list.length; i++) {
      var event = list[i];
      var payload = event.payload || {};
      var text = event.type;
      if (event.type === 'task.classified') text += ' · ' + payload.workflow;
      else if (event.type === 'model.request') text += ' · 等待元宝（第 ' + (payload.step || 0) + ' 步）';
      else if (event.type === 'tool.started') text += ' · ' + payload.tool;
      else if (event.type === 'tool.finished') text += ' · ' + payload.tool + (payload.ok ? ' 完成' : ' 失败: ' + payload.error);
      else if (event.type === 'task.paused') text += ' · ' + (payload.message || '');
      else if (event.type === 'task.completed') text += ' · ' + (payload.summary || '');
      else if (event.type === 'task.failed') text += ' · ' + (payload.error || '');
      else if (event.type === 'task.waiting_user') text += ' · ' + (payload.question || '');
      log(text);
    }
  }

  window.YBAPanel = { ensure: ensure, setStatus: setStatus, setTask: setTask, log: log, renderEvents: renderEvents };
}());
