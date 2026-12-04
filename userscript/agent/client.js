(function () {
  'use strict';

  var CFG = {
    baseUrl: GM_getValue('yba_base_url', 'http://127.0.0.1:8766'),
    sessionId: GM_getValue('yba_session_id', ''),
    taskId: GM_getValue('yba_task_id', '')
  };
  if (!CFG.sessionId) {
    CFG.sessionId = 's-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
    GM_setValue('yba_session_id', CFG.sessionId);
  }

  function getToken(force) {
    var token = GM_getValue('yba_token', '');
    if (!token || force) {
      token = window.prompt('请粘贴 Node 桥启动时打印的 Token：', '');
      if (token && token.trim()) {
        token = token.trim();
        GM_setValue('yba_token', token);
        return token;
      }
      return '';
    }
    return token;
  }

  function request(method, path, body, timeoutMs) {
    return new Promise(function (resolve, reject) {
      var token = getToken(false);
      if (!token) { reject(new Error('NO_TOKEN')); return; }
      GM_xmlhttpRequest({
        method: method,
        url: GM_getValue('yba_base_url', CFG.baseUrl) + path,
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer ' + token,
          'X-YBA': '1',
          'X-YBA-Session': CFG.sessionId
        },
        data: body === undefined ? undefined : JSON.stringify(body),
        timeout: timeoutMs || 15000,
        onload: function (response) {
          var data = null;
          try { data = response.responseText ? JSON.parse(response.responseText) : null; } catch (e) { data = null; }
          if (response.status >= 200 && response.status < 300) { resolve(data || {}); return; }
          var error = new Error((data && data.error) || ('HTTP_' + response.status));
          error.code = data && data.code;
          error.status = response.status;
          reject(error);
        },
        onerror: function () { reject(new Error('NETWORK')); },
        ontimeout: function () { reject(new Error('TIMEOUT')); }
      });
    });
  }

  function newClientTaskId() {
    return 'yba-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
  }

  window.YBAClient = {
    cfg: CFG,
    request: request,
    newClientTaskId: newClientTaskId,
    health: function () { return request('GET', '/health'); },
    startTask: function (payload) { return request('POST', '/agent/tasks', payload); },
    getTask: function (taskId) { return request('GET', '/agent/tasks/' + encodeURIComponent(taskId)); },
    getModelRequest: function (taskId, wait) {
      return request('GET', '/agent/tasks/' + encodeURIComponent(taskId) + '/model-request?wait=' + (wait || 0), undefined, 15000);
    },
    modelReply: function (taskId, payload) { return request('POST', '/agent/tasks/' + encodeURIComponent(taskId) + '/model-reply', payload); },
    heartbeat: function (taskId) { return request('POST', '/agent/tasks/' + encodeURIComponent(taskId) + '/heartbeat', {}); },
    events: function (taskId, cursor, wait) {
      return request('GET', '/agent/tasks/' + encodeURIComponent(taskId) + '/events?cursor=' + (cursor || 0) + '&wait=' + (wait || 0), undefined, 15000);
    },
    cancel: function (taskId) { return request('POST', '/agent/tasks/' + encodeURIComponent(taskId) + '/cancel', {}); },
    resume: function (taskId, payload) { return request('POST', '/agent/tasks/' + encodeURIComponent(taskId) + '/resume', payload || {}); },
    selectWorkspace: function (workspace) { return request('POST', '/workspaces/select', { workspace: workspace }); },
    snapshots: function () { return request('GET', '/snapshots'); },
    rollback: function (snapshotId) { return request('POST', '/rollback', { snapshotId: snapshotId }); },
    getToken: getToken
  };
}());
