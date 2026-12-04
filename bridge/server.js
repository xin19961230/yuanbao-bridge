import crypto from 'node:crypto';
import http from 'node:http';
import { URL } from 'node:url';
import { TaskManager, HttpError } from './agent/task.js';
import { TOOLS, executeTool } from './tools.js';
import { listSnapshots, rollbackSnapshot } from './snapshot.js';
import { audit } from './audit.js';

const MAX_BODY = 2 * 1024 * 1024;

function sendJson(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(text) });
  res.end(text);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(new HttpError(413, 'TOO_LARGE', 'request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!chunks.length) { resolve({}); return; }
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { reject(new HttpError(400, 'BAD_REQUEST', 'invalid JSON')); }
    });
    req.on('error', reject);
  });
}

function tokenMatches(provided, expected) {
  if (!provided || !expected) return false;
  const a = Buffer.from(String(provided));
  const b = Buffer.from(String(expected));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function checkAuth(req, { token, port }) {
  const host = req.headers.host;
  const allowed = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
  if (!allowed.has(host)) throw new HttpError(403, 'BAD_HOST', 'host header not allowed');
  const auth = req.headers.authorization || '';
  const provided = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  if (!tokenMatches(provided, token)) throw new HttpError(401, 'UNAUTHORIZED', 'invalid bridge token');
  if (req.headers['x-yba'] !== '1') throw new HttpError(403, 'BAD_REQUEST', 'missing X-YBA header');
}

function taskManagerStats(manager) {
  const tasks = [...manager.tasks.values()];
  return {
    activeTasks: tasks.filter((task) => ['queued', 'queued_model', 'planning', 'waiting_model', 'waiting_user', 'waiting_approval', 'running_tool'].includes(task.state)).length,
    waitingModel: tasks.filter((task) => task.state === 'waiting_model' || task.state === 'queued_model').length,
    pendingApprovals: 0
  };
}

export function createBridgeServer({ config, stateDir, protectedRoots, manager }) {
  const taskManager = manager || new TaskManager({ config, stateDir, protectedRoots });
  let actualPort = config.port;
  const server = http.createServer(async (req, res) => {
    try {
      checkAuth(req, { token: config.token, port: actualPort });
      const url = new URL(req.url, 'http://127.0.0.1');
      const parts = url.pathname.split('/').filter(Boolean);
      const method = req.method || 'GET';

      if (method === 'GET' && url.pathname === '/health') {
        sendJson(res, 200, {
          ok: true,
          version: config.version || '4.2.0',
          agentEnabled: true,
          ...taskManagerStats(taskManager),
          workspace: taskManager.config.defaultWorkspace,
          workspaceEpoch: taskManager.workspaceEpoch,
          riskMode: taskManager.config.risk.mode
        });
        return;
      }
      if (method === 'GET' && url.pathname === '/tools') {
        sendJson(res, 200, { ok: true, tools: Object.entries(TOOLS).map(([name, tool]) => ({ name, desc: tool.desc })) });
        return;
      }
      if (method === 'GET' && url.pathname === '/agent/tasks') {
        sendJson(res, 200, { ok: true, tasks: [...taskManager.tasks.values()].slice(-20).map((task) => taskManager.summary(task)).reverse() });
        return;
      }
      if (method === 'POST' && url.pathname === '/agent/tasks') {
        const body = await readBody(req);
        const task = taskManager.createTask(body);
        sendJson(res, 200, { ok: true, taskId: task.id, state: task.state });
        return;
      }
      if (parts[0] === 'agent' && parts[1] === 'tasks' && parts[2]) {
        const taskId = parts[2];
        if (method === 'GET' && parts.length === 3) {
          const task = taskManager.tasks.get(taskId);
          if (!task) throw new HttpError(404, 'TASK_NOT_FOUND', 'task not found');
          sendJson(res, 200, { ok: true, task: taskManager.summary(task) });
          return;
        }
        if (method === 'GET' && parts[3] === 'events') {
          const cursor = Number(url.searchParams.get('cursor') || 0);
          const wait = Math.max(0, Math.min(10, Number(url.searchParams.get('wait') || 0)));
          const result = await taskManager.waitForEvents(taskId, cursor, wait * 1000);
          sendJson(res, 200, { ok: true, ...result });
          return;
        }
        if (method === 'GET' && parts[3] === 'model-request') {
          const wait = Math.max(0, Math.min(10, Number(url.searchParams.get('wait') || 0)));
          const deadline = Date.now() + wait * 1000;
          for (;;) {
            const request = taskManager.getModelRequest(taskId);
            if (request) { sendJson(res, 200, request); return; }
            const task = taskManager.tasks.get(taskId);
            if (!task) throw new HttpError(404, 'TASK_NOT_FOUND', 'task not found');
            if (['completed', 'failed', 'paused', 'cancelled', 'interrupted'].includes(task.state)) {
              sendJson(res, 200, { state: task.state, requestId: null });
              return;
            }
            if (Date.now() >= deadline) { res.writeHead(204); res.end(); return; }
            await new Promise((resolve) => setTimeout(resolve, 150));
          }
        }
        if (method === 'POST' && parts[3] === 'model-reply') {
          const body = await readBody(req);
          const result = taskManager.submitModelReply(taskId, body);
          sendJson(res, 200, result);
          return;
        }
        if (method === 'POST' && parts[3] === 'heartbeat') {
          taskManager.heartbeat(taskId);
          sendJson(res, 200, { ok: true });
          return;
        }
        if (method === 'POST' && parts[3] === 'cancel') {
          taskManager.cancel(taskId);
          sendJson(res, 200, { ok: true });
          return;
        }
        if (method === 'POST' && parts[3] === 'resume') {
          const body = await readBody(req);
          const task = taskManager.resume(taskId, body);
          sendJson(res, 200, { ok: true, state: task.state });
          return;
        }
      }
      if (method === 'POST' && url.pathname === '/workspaces/select') {
        const body = await readBody(req);
        const workspace = body.workspace;
        if (typeof workspace !== 'string' || !workspace.trim()) throw new HttpError(400, 'BAD_REQUEST', 'workspace is required');
        taskManager.config.defaultWorkspace = workspace;
        taskManager.workspaceEpoch += 1;
        sendJson(res, 200, { ok: true, workspace, workspaceEpoch: taskManager.workspaceEpoch });
        return;
      }
      if (method === 'GET' && url.pathname === '/snapshots') {
        sendJson(res, 200, { ok: true, snapshots: listSnapshots(stateDir, 20) });
        return;
      }
      if (method === 'POST' && url.pathname === '/rollback') {
        const body = await readBody(req);
        const record = rollbackSnapshot(stateDir, body.snapshotId);
        audit(stateDir, 'rollback', { snapshotId: body.snapshotId, path: record.path });
        sendJson(res, 200, { ok: true, path: record.path });
        return;
      }
      if (method === 'POST' && url.pathname === '/cancel') {
        for (const task of taskManager.tasks.values()) {
          if (!['completed', 'failed', 'cancelled', 'interrupted'].includes(task.state)) taskManager.cancel(task.id);
        }
        sendJson(res, 200, { ok: true });
        return;
      }
      if (method === 'POST' && url.pathname === '/exec') {
        const body = await readBody(req);
        if (typeof body.tool !== 'string') throw new HttpError(400, 'BAD_REQUEST', 'tool is required');
        const workspace = body.workspace || taskManager.config.defaultWorkspace;
        const result = await executeTool(body.tool, body.args || {}, {
          workspace,
          stateDir,
          mode: taskManager.config.risk.mode,
          protectedRoots,
          taskId: 'exec',
          limits: taskManager.config.limits,
          allowStateShell: taskManager.config.risk.allowStateShell,
          shellLock: taskManager.shellLock
        });
        sendJson(res, 200, { ok: true, result });
        return;
      }
      throw new HttpError(404, 'NOT_FOUND', 'endpoint not found');
    } catch (error) {
      if (error instanceof HttpError) {
        sendJson(res, error.status, { ok: false, code: error.code, error: error.message });
        return;
      }
      sendJson(res, 500, { ok: false, code: 'INTERNAL', error: error.message });
    }
  });
  server.on('listening', () => {
    actualPort = server.address().port;
  });
  server.on('close', () => taskManager.close());
  return { server, manager: taskManager, get port() { return actualPort; } };
}
