import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { audit } from '../audit.js';
import { resolveWorkspace } from '../config.js';
import { WorkspaceShellLock } from '../shell-lock.js';
import { executeTool, ToolError } from '../tools.js';
import {
  balancedJsonObjects,
  buildActionPrompt,
  buildRepairPrompt,
  buildSummaryPrompt,
  buildTransformPrompt,
  classifyTask,
  extractContent,
  parsePayloads,
  validateAction
} from './prompt.js';

const TERMINAL = new Set(['completed', 'failed', 'cancelled', 'interrupted']);
const ACTIVE = new Set(['queued', 'queued_model', 'planning', 'waiting_model', 'waiting_user', 'waiting_approval', 'running_tool']);

export class HttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function newId(prefix) {
  return `${prefix}-${crypto.randomUUID()}`;
}

function textHash(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

function nowIso() {
  return new Date().toISOString();
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function truncateObservation(value, maxChars) {
  if (typeof value === 'string') {
    return value.length > maxChars ? `${value.slice(0, maxChars)}\n[...truncated...]` : value;
  }
  const text = JSON.stringify(value);
  if (text.length <= maxChars) return value;
  return { truncated: true, preview: text.slice(0, maxChars) };
}

export class TaskManager {
  constructor({ config, stateDir, protectedRoots, workspaceEpoch = 1 }) {
    this.config = config;
    this.stateDir = stateDir;
    this.protectedRoots = protectedRoots;
    this.workspaceEpoch = workspaceEpoch;
    this.tasks = new Map();
    this.clientTasks = new Map();
    this.modelChannel = null;
    this.channelWaiters = [];
    this.shellLock = new WorkspaceShellLock({ waitMs: 120000 });
    this.tasksDir = path.join(stateDir, 'tasks');
    fs.mkdirSync(this.tasksDir, { recursive: true });
    this.loadIndex();
    this.heartbeatTimer = setInterval(() => this.sweepHeartbeats(), 10000);
    this.heartbeatTimer.unref?.();
  }

  close() {
    clearInterval(this.heartbeatTimer);
    for (const task of this.tasks.values()) {
      if (ACTIVE.has(task.state)) this.rejectPending(task, new Error('bridge stopped'));
    }
  }

  indexPath() {
    return path.join(this.tasksDir, 'index.jsonl');
  }

  loadIndex() {
    const file = this.indexPath();
    if (!fs.existsSync(file)) return;
    for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const entry = JSON.parse(line);
        if (!entry.clientTaskId || !entry.taskId) continue;
        this.clientTasks.set(entry.clientTaskId, entry.taskId);
        if (!this.tasks.has(entry.taskId)) {
          this.tasks.set(entry.taskId, {
            id: entry.taskId,
            clientTaskId: entry.clientTaskId,
            sessionId: entry.sessionId || 'anon',
            text: entry.text || '',
            workspace: entry.workspace || '',
            workspaceEpoch: entry.workspaceEpoch || 1,
            state: 'interrupted',
            step: 0,
            createdAt: entry.createdAt || nowIso(),
            updatedAt: entry.updatedAt || nowIso(),
            lastSeen: 0,
            observations: [],
            events: [],
            seq: 0,
            eventWaiters: [],
            workflow: null,
            error: 'bridge restarted before task finished',
            result: null,
            pendingRequestId: null,
            replyCountThisStep: 0,
            timeoutCountThisStep: 0,
            repairCount: 0,
            lastToolError: null,
            lastToolErrorCount: 0,
            cancelled: false,
            pauseReason: null,
            limits: this.config.limits,
            riskMode: this.config.risk.mode,
            running: false
          });
        }
      } catch {}
    }
  }

  appendIndex(task) {
    fs.appendFileSync(this.indexPath(), `${JSON.stringify({
      clientTaskId: task.clientTaskId,
      taskId: task.id,
      sessionId: task.sessionId,
      text: task.text,
      workspace: task.workspace,
      workspaceEpoch: task.workspaceEpoch,
      createdAt: task.createdAt,
      updatedAt: task.updatedAt
    })}\n`, 'utf8');
  }

  emit(task, type, payload = {}) {
    task.seq += 1;
    const event = { seq: task.seq, taskId: task.id, type, at: nowIso(), payload };
    task.events.push(event);
    task.updatedAt = event.at;
    try {
      fs.appendFileSync(path.join(this.tasksDir, `${task.id}.jsonl`), `${JSON.stringify(event)}\n`, 'utf8');
    } catch {}
    const waiters = task.eventWaiters.splice(0);
    for (const waiter of waiters) {
      clearTimeout(waiter.timer);
      waiter.resolve(event);
    }
    return event;
  }

  summary(task) {
    return {
      id: task.id,
      clientTaskId: task.clientTaskId,
      text: task.text,
      workspace: task.workspace,
      state: task.state,
      workflow: task.workflow?.kind || null,
      step: task.step,
      error: task.error,
      result: task.result,
      createdAt: task.createdAt,
      updatedAt: task.updatedAt
    };
  }

  createTask({ clientTaskId, text, workspace, sessionId = 'anon' }) {
    if (typeof text !== 'string' || !text.trim()) throw new HttpError(400, 'BAD_REQUEST', 'text is required');
    if (!clientTaskId) clientTaskId = newId('client');
    const existingId = this.clientTasks.get(clientTaskId);
    if (existingId) {
      const existing = this.tasks.get(existingId);
      if (!existing) throw new HttpError(409, 'TASK_STATE_CONFLICT', 'task index is inconsistent');
      if (existing.text !== text || (workspace && existing.workspace !== path.resolve(workspace))) {
        throw new HttpError(409, 'TASK_STATE_CONFLICT', 'clientTaskId reused with different task');
      }
      return existing;
    }
    const active = [...this.tasks.values()].filter((task) => ACTIVE.has(task.state)).length;
    if (active >= this.config.limits.maxActiveTasks) {
      throw new HttpError(429, 'BUSY', 'too many active tasks');
    }
    const resolvedWorkspace = resolveWorkspace(this.config, workspace);
    const task = {
      id: newId('t'),
      clientTaskId,
      sessionId: String(sessionId || 'anon'),
      text,
      workspace: resolvedWorkspace,
      workspaceEpoch: this.workspaceEpoch,
      state: 'queued',
      step: 0,
      createdAt: nowIso(),
      updatedAt: nowIso(),
      lastSeen: Date.now(),
      observations: [],
      events: [],
      seq: 0,
      eventWaiters: [],
      workflow: null,
      error: null,
      result: null,
      pendingRequestId: null,
      replyCountThisStep: 0,
      timeoutCountThisStep: 0,
      repairCount: 0,
      lastToolError: null,
      lastToolErrorCount: 0,
      cancelled: false,
      pauseReason: null,
      limits: this.config.limits,
      riskMode: this.config.risk.mode,
      running: false,
      abortController: new AbortController()
    };
    this.tasks.set(task.id, task);
    this.clientTasks.set(clientTaskId, task.id);
    this.appendIndex(task);
    audit(this.stateDir, 'task_created', { taskId: task.id, clientTaskId, workspace: task.workspace, text: task.text.slice(0, 200) });
    this.emit(task, 'task.created', { text: task.text, workspace: task.workspace, workflow: null });
    setImmediate(() => this.run(task));
    return task;
  }

  contextFor(task) {
    return {
      workspace: task.workspace,
      stateDir: this.stateDir,
      mode: this.config.risk.mode,
      protectedRoots: this.protectedRoots,
      taskId: task.id,
      limits: this.config.limits,
      allowStateShell: this.config.risk.allowStateShell,
      shellLock: this.shellLock,
      signal: task.abortController.signal
    };
  }

  async run(task) {
    if (task.running || TERMINAL.has(task.state) || task.cancelled) return;
    task.running = true;
    try {
      if (!task.workflow) {
        task.workflow = classifyTask(task.text);
        this.emit(task, 'task.classified', { workflow: task.workflow.kind });
      }
      task.state = 'planning';
      this.emit(task, 'state.changed', { state: task.state, step: task.step });
      switch (task.workflow.kind) {
        case 'list':
        case 'read':
        case 'write':
        case 'shell':
          await this.runDirect(task);
          break;
        case 'summary':
          await this.runSummary(task);
          break;
        case 'transform':
          await this.runTransform(task);
          break;
        default:
          if (!this.config.agent.openLoop) {
            throw new HttpError(409, 'TASK_STATE_CONFLICT', 'open task needs agent.openLoop=true');
          }
          await this.runOpen(task);
      }
    } catch (error) {
      if (task.cancelled) {
        task.state = 'cancelled';
      } else if (error && (error.code === 'MODEL_TIMEOUT' || error.code === 'INVALID_MODEL_ACTION' || error.code === 'TASK_STATE_CONFLICT')) {
        this.pause(task, error.code, error.message);
      } else {
        task.state = 'failed';
        task.error = `${error.code || 'INTERNAL'}: ${error.message}`;
        this.emit(task, 'task.failed', { error: task.error });
        audit(this.stateDir, 'task_failed', { taskId: task.id, error: task.error });
      }
    } finally {
      task.running = false;
      if (TERMINAL.has(task.state)) this.releaseChannel(task);
    }
  }

  pause(task, code, message) {
    task.state = 'paused';
    task.pauseReason = { code, message };
    task.error = message;
    this.rejectPending(task, new Error(message));
    this.emit(task, 'task.paused', { code, message, step: task.step });
    audit(this.stateDir, 'task_paused', { taskId: task.id, code, message });
  }

  complete(task, summary) {
    task.state = 'completed';
    task.result = summary;
    this.rejectPending(task, new Error('task completed'));
    this.emit(task, 'task.completed', { summary });
    audit(this.stateDir, 'task_completed', { taskId: task.id, steps: task.step, summary: String(summary).slice(0, 300) });
  }

  async runDirect(task) {
    const workflow = task.workflow;
    let toolName;
    let args;
    if (workflow.kind === 'list') { toolName = 'list_files'; args = { path: workflow.path }; }
    else if (workflow.kind === 'read') { toolName = 'read_file'; args = { path: workflow.path }; }
    else if (workflow.kind === 'write') { toolName = 'write_file'; args = { path: workflow.path, content: workflow.content, mode: 'overwrite' }; }
    else { toolName = 'run_shell'; args = { command: workflow.command, cwd: '.' }; }
    const observation = await this.executeToolStep(task, toolName, args);
    if (!observation.ok) {
      task.state = 'failed';
      task.error = observation.error;
      this.emit(task, 'task.failed', { error: observation.error });
      return;
    }
    this.complete(task, observationText(observation));
  }

  async runSummary(task) {
    const read = await this.executeToolStep(task, 'read_file', { path: task.workflow.path, max_chars: 20000 });
    if (!read.ok) throw new HttpError(400, read.code || 'NOT_FOUND', read.error);
    const requestId = this.newRequestId(task);
    const prompt = buildSummaryPrompt(task, requestId, task.workflow, stripLineNumbers(read.result.raw ?? read.result.content ?? ''));
    const reply = await this.requestModel(task, prompt, requestId);
    const content = extractContent(reply);
    if (!content) throw new HttpError(400, 'MODEL_EMPTY_REPLY', 'model returned no summary');
    this.complete(task, content);
  }

  async runTransform(task) {
    const plan = task.workflow;
    const read = await this.executeToolStep(task, 'read_file', { path: plan.readPath, max_chars: 32000 });
    if (!read.ok) throw new HttpError(400, read.code || 'NOT_FOUND', read.error);
    const requestId = this.newRequestId(task);
    const prompt = buildTransformPrompt(task, requestId, plan, stripLineNumbers(read.result.raw ?? read.result.content ?? ''));
    const reply = await this.requestModel(task, prompt, requestId);
    const content = extractContent(reply, plan.instruction, plan.format);
    if (!content) throw new HttpError(400, 'MODEL_EMPTY_REPLY', 'model returned no content');
    const write = await this.executeToolStep(task, 'write_file', { path: plan.outPath, content, mode: 'overwrite' });
    if (!write.ok) throw new HttpError(400, write.code || 'IO_ERROR', write.error);
    const verify = await this.executeToolStep(task, 'read_file', { path: plan.outPath, max_chars: 200 });
    if (!verify.ok || verify.result.sha256 !== write.result.sha256) {
      throw new HttpError(409, 'STATE_CHANGED', 'read-back verification failed');
    }
    this.complete(task, `已写入 ${plan.outPath}，读回核验通过`);
  }

  async runOpen(task) {
    while (task.step < task.limits.maxSteps && !task.cancelled) {
      const requestId = this.newRequestId(task);
      const prompt = buildActionPrompt(task, requestId, task.observations);
      const reply = await this.requestModel(task, prompt, requestId);
      let action;
      try {
        const objects = balancedJsonObjects(reply);
        const candidate = objects.find((item) => item && item.request_id === requestId);
        if (!candidate) throw new Error('request_id mismatch');
        action = validateAction(candidate, requestId, parsePayloads(reply));
      } catch (error) {
        task.repairCount += 1;
        this.emit(task, 'model.invalid', { reason: error.message, repairCount: task.repairCount });
        if (task.repairCount >= task.limits.modelMaxRepairs + 1) {
          throw new HttpError(400, 'INVALID_MODEL_ACTION', `model action invalid after repairs: ${error.message}`);
        }
        const repairRequestId = this.newRequestId(task);
        const repairPrompt = buildRepairPrompt(task, repairRequestId, error.message);
        const repairReply = await this.requestModel(task, repairPrompt, repairRequestId);
        const repairObjects = balancedJsonObjects(repairReply);
        const repairAction = repairObjects.find((item) => item && item.request_id === repairRequestId);
        if (!repairAction) continue;
        try { action = validateAction(repairAction, repairRequestId, parsePayloads(repairReply)); } catch { continue; }
      }
      if (action.action === 'finish') {
        this.complete(task, action.summary);
        return;
      }
      if (action.action === 'ask_user') {
        task.state = 'waiting_user';
        task.pauseReason = { code: 'ASK_USER', message: action.question };
        this.emit(task, 'task.waiting_user', { question: action.question });
        return;
      }
      const observation = await this.executeToolStep(task, action.tool, action.args);
      if (!observation.ok) {
        const signature = `${action.tool}:${observation.code}`;
        if (task.lastToolError === signature) task.lastToolErrorCount += 1;
        else { task.lastToolError = signature; task.lastToolErrorCount = 1; }
        if (task.lastToolErrorCount >= 2) {
          throw new HttpError(409, 'TASK_STATE_CONFLICT', `tool failed repeatedly: ${signature}`);
        }
      } else {
        task.lastToolError = null;
        task.lastToolErrorCount = 0;
      }
      task.repairCount = 0;
    }
    if (task.step >= task.limits.maxSteps) throw new HttpError(409, 'TASK_STATE_CONFLICT', 'step budget exceeded');
  }

  async executeToolStep(task, name, args) {
    task.step += 1;
    task.state = 'running_tool';
    this.emit(task, 'tool.started', { step: task.step, tool: name, args });
    let observation;
    try {
      const result = await executeTool(name, args, this.contextFor(task));
      const payload = name === 'read_file' && result && result.raw !== undefined
        ? { path: result.path, total_lines: result.total_lines, raw: result.raw, sha256: result.sha256, truncated: result.truncated, next: result.next }
        : result;
      observation = { step: task.step, tool: name, args, ok: true, result: truncateObservation(payload, task.limits.observationMaxChars) };
      this.emit(task, 'tool.finished', { step: task.step, tool: name, ok: true, summary: observationText(observation).slice(0, 500) });
    } catch (error) {
      observation = { step: task.step, tool: name, args, ok: false, code: error.code || 'INTERNAL', error: error.message };
      this.emit(task, 'tool.finished', { step: task.step, tool: name, ok: false, code: observation.code, error: error.message });
    }
    task.observations.push(observation);
    if (task.observations.length > task.limits.observationKeep) {
      task.observations.splice(0, task.observations.length - task.limits.observationKeep);
    }
    task.state = 'planning';
    this.emit(task, 'state.changed', { state: task.state, step: task.step });
    return observation;
  }

  newRequestId(task) {
    return newId('mr');
  }

  async acquireChannel(task) {
    while (this.modelChannel && this.modelChannel.taskId !== task.id) {
      if (task.cancelled) throw new HttpError(409, 'TASK_STATE_CONFLICT', 'task cancelled');
      task.state = 'queued_model';
      this.emit(task, 'state.changed', { state: task.state, queuedForModel: true });
      await new Promise((resolve) => this.channelWaiters.push(resolve));
    }
  }

  releaseChannel(task) {
    if (this.modelChannel && this.modelChannel.taskId === task.id) this.modelChannel = null;
    const waiters = this.channelWaiters.splice(0);
    for (const resolve of waiters) resolve();
  }

  async requestModel(task, prompt, requestId) {
    await this.acquireChannel(task);
    if (task.cancelled) throw new HttpError(409, 'TASK_STATE_CONFLICT', 'task cancelled');
    let attempt = 1;
    let promptText = prompt;
    for (;;) {
      task.state = 'waiting_model';
      task.lastSeen = Date.now();
      const request = {
        id: requestId,
        taskId: task.id,
        prompt: promptText,
        attempt,
        state: 'pending',
        leaseToken: crypto.randomBytes(12).toString('hex'),
        deadline: Date.now() + task.limits.modelReplyTimeoutMs,
        resolve: null,
        reject: null,
        timer: null
      };
      task.pendingRequestId = request.id;
      this.modelChannel = { taskId: task.id, request };
      this.emit(task, 'model.request', { requestId: request.id, step: task.step, deadline: request.deadline, prompt: promptText.slice(0, 2000) });
      const outcome = await new Promise((resolve, reject) => {
        request.resolve = resolve;
        request.reject = reject;
        request.timer = setTimeout(() => {
          if (request.state === 'answered') return;
          request.state = 'timeout';
          this.emit(task, 'model.timeout', { requestId: request.id, attempt });
          if (attempt < 2) resolve({ timeout: true });
          else reject(new HttpError(504, 'MODEL_TIMEOUT', 'model reply timed out twice'));
        }, task.limits.modelReplyTimeoutMs);
      });
      clearTimeout(request.timer);
      if (outcome && outcome.timeout) {
        attempt += 1;
        const nextId = this.newRequestId(task);
        promptText = promptText.split(requestId).join(nextId);
        requestId = nextId;
        continue;
      }
      this.releaseChannel(task);
      if (outcome && outcome.clientTimeout) {
        if (attempt < 2) {
          attempt += 1;
          const nextId = this.newRequestId(task);
          promptText = promptText.split(requestId).join(nextId);
          requestId = nextId;
          continue;
        }
        throw new HttpError(504, 'MODEL_TIMEOUT', 'client timed out twice');
      }
      if (outcome && outcome.anchorLost) throw new HttpError(409, 'TASK_STATE_CONFLICT', 'model reply anchor lost');
      return outcome.text;
    }
  }

  getModelRequest(taskId) {
    const task = this.tasks.get(taskId);
    if (!task) throw new HttpError(404, 'TASK_NOT_FOUND', 'task not found');
    const channel = this.modelChannel;
    if (!channel || channel.taskId !== task.id) return null;
    const request = channel.request;
    if (!request || request.state === 'answered' || request.state === 'superseded') return null;
    request.state = 'delivered';
    request.leaseUntil = Date.now() + task.limits.modelLeaseMs;
    return {
      requestId: request.id,
      leaseToken: request.leaseToken,
      step: task.step,
      prompt: request.prompt,
      deadline: request.deadline
    };
  }

  submitModelReply(taskId, body) {
    const task = this.tasks.get(taskId);
    if (!task) throw new HttpError(404, 'TASK_NOT_FOUND', 'task not found');
    const channel = this.modelChannel;
    if (!channel || channel.taskId !== task.id) throw new HttpError(409, 'MODEL_REPLY_STALE', 'no active model request');
    const request = channel.request;
    if (!body || body.requestId !== request.id) throw new HttpError(409, 'MODEL_REPLY_STALE', 'model request is stale');
    if (body.leaseToken !== request.leaseToken) throw new HttpError(409, 'MODEL_LEASE_CONFLICT', 'lease token mismatch');
    if (request.state === 'answered') return { duplicate: true };
    if (body.sendFailed) {
      request.state = 'answered';
      clearTimeout(request.timer);
      request.reject(new HttpError(409, 'TASK_STATE_CONFLICT', 'model prompt failed to send'));
      return { ok: true, state: task.state };
    }
    if (body.anchorLost) {
      request.state = 'answered';
      clearTimeout(request.timer);
      request.reject(new HttpError(409, 'TASK_STATE_CONFLICT', `model reply anchor lost: ${body.reason || 'unknown'}`));
      return { ok: true, state: task.state };
    }
    if (body.clientTimeout) {
      request.state = 'answered';
      clearTimeout(request.timer);
      request.resolve({ clientTimeout: true });
      return { ok: true, state: task.state };
    }
    if (typeof body.text !== 'string') throw new HttpError(400, 'BAD_REQUEST', 'text is required');
    request.state = 'answered';
    clearTimeout(request.timer);
    request.resolve({ text: body.text, domComplete: !!body.domComplete });
    this.emit(task, 'model.reply', { requestId: request.id, text: body.text.slice(0, 20000), domComplete: !!body.domComplete });
    return { ok: true, state: task.state };
  }

  rejectPending(task, error) {
    const channel = this.modelChannel;
    if (channel && channel.taskId === task.id && channel.request && channel.request.reject) {
      clearTimeout(channel.request.timer);
      channel.request.state = 'answered';
      channel.request.reject(error);
    }
  }

  cancel(taskId) {
    const task = this.tasks.get(taskId);
    if (!task) throw new HttpError(404, 'TASK_NOT_FOUND', 'task not found');
    if (TERMINAL.has(task.state)) return task;
    task.cancelled = true;
    task.state = 'cancelled';
    task.abortController.abort();
    this.rejectPending(task, new HttpError(409, 'CANCELED', 'task cancelled'));
    this.shellLock.releaseAll(task.id);
    this.emit(task, 'task.cancelled', {});
    this.releaseChannel(task);
    return task;
  }

  resume(taskId, body = {}) {
    const task = this.tasks.get(taskId);
    if (!task) throw new HttpError(404, 'TASK_NOT_FOUND', 'task not found');
    if (task.state === 'interrupted') throw new HttpError(409, 'TASK_STATE_CONFLICT', 'interrupted tasks cannot resume');
    if (task.state === 'waiting_user') {
      if (typeof body.answer !== 'string' || !body.answer.trim()) throw new HttpError(400, 'BAD_REQUEST', 'answer is required');
      task.observations.push({ step: task.step, tool: 'user', ok: true, result: body.answer });
    } else if (task.state !== 'paused') {
      throw new HttpError(409, 'TASK_STATE_CONFLICT', 'task is not paused');
    }
    task.pauseReason = null;
    task.error = null;
    task.replyCountThisStep = 0;
    task.timeoutCountThisStep = 0;
    task.repairCount = 0;
    task.state = 'planning';
    this.emit(task, 'task.resumed', { answer: body.answer ? body.answer.slice(0, 500) : null });
    setImmediate(() => this.run(task));
    return task;
  }

  heartbeat(taskId) {
    const task = this.tasks.get(taskId);
    if (!task) throw new HttpError(404, 'TASK_NOT_FOUND', 'task not found');
    task.lastSeen = Date.now();
    return task;
  }

  sweepHeartbeats() {
    const timeout = this.config.limits.heartbeatTimeoutMs;
    const now = Date.now();
    for (const task of this.tasks.values()) {
      if (!ACTIVE.has(task.state)) continue;
      if (now - (task.lastSeen || 0) <= timeout) continue;
      task.state = 'interrupted';
      task.error = 'heartbeat timeout';
      this.rejectPending(task, new HttpError(409, 'INTERRUPTED', 'task interrupted'));
      this.emit(task, 'task.interrupted', { reason: 'heartbeat timeout' });
      this.releaseChannel(task);
      audit(this.stateDir, 'task_interrupted', { taskId: task.id });
    }
  }

  async waitForEvents(taskId, cursor = 0, waitMs = 10000) {
    const task = this.tasks.get(taskId);
    if (!task) throw new HttpError(404, 'TASK_NOT_FOUND', 'task not found');
    const earliest = task.events.length ? task.events[0].seq : 1;
    if (cursor && cursor < earliest - 1) {
      throw new HttpError(409, 'EVENT_CURSOR_EXPIRED', 'event cursor expired');
    }
    const available = task.events.filter((event) => event.seq > cursor);
    if (available.length || TERMINAL.has(task.state) || waitMs <= 0) {
      return { events: available, nextCursor: available.length ? available[available.length - 1].seq : cursor, state: task.state };
    }
    await new Promise((resolve) => {
      const waiter = {
        resolve: (event) => {
          clearTimeout(waiter.timer);
          resolve(event);
        },
        timer: setTimeout(() => {
          const index = task.eventWaiters.indexOf(waiter);
          if (index !== -1) task.eventWaiters.splice(index, 1);
          resolve(null);
        }, Math.min(10000, Math.max(0, waitMs)))
      };
      task.eventWaiters.push(waiter);
    });
    const events = task.events.filter((event) => event.seq > cursor);
    return { events, nextCursor: events.length ? events[events.length - 1].seq : cursor, state: task.state };
  }
}

function stripLineNumbers(content) {
  return String(content || '').split('\n').map((line) => line.replace(/^\d+\| /, '')).join('\n');
}

function observationText(observation) {  if (!observation) return '';
  if (!observation.ok) return `[${observation.code}] ${observation.error}`;
  const result = observation.result;
  if (typeof result === 'string') return result;
  if (result && typeof result === 'object') {
    if (result.raw !== undefined) return result.raw;
    if (result.content) return result.content;
    if (result.output) return result.output;
    if (result.entries) return result.entries.map((entry) => `${entry.type === 'dir' ? 'DIR ' : 'FILE'} ${entry.path}`).join('\n');
    if (result.matches) return result.matches.map((match) => `${match.path}:${match.line}: ${match.text}`).join('\n');
  }
  return JSON.stringify(result);
}
