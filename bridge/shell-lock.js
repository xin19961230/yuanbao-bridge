export class WorkspaceShellLock {
  constructor({ waitMs = 120000 } = {}) {
    this.waitMs = waitMs;
    this.holders = new Map();
    this.waiters = new Map();
  }

  peek(workspace) {
    return this.holders.get(workspace) || null;
  }

  async acquire(workspace, taskId) {
    const key = workspace.toLowerCase();
    const current = this.holders.get(key);
    if (!current || current.taskId === taskId) {
      this.holders.set(key, { taskId, acquiredAt: Date.now() });
      return () => this.release(key, taskId);
    }
    const started = Date.now();
    while (this.holders.get(key) && Date.now() - started < this.waitMs) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      if (this.holders.get(key)?.taskId === taskId) {
        return () => this.release(key, taskId);
      }
    }
    const error = new Error('another shell is running in this workspace');
    error.code = 'WORKSPACE_BUSY';
    throw error;
  }

  release(workspace, taskId) {
    const key = workspace.toLowerCase();
    const current = this.holders.get(key);
    if (current && current.taskId === taskId) this.holders.delete(key);
  }

  releaseAll(taskId) {
    for (const [key, value] of this.holders) {
      if (value.taskId === taskId) this.holders.delete(key);
    }
  }
}
