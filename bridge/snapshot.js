import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

export function snapshotsDir(stateDir) {
  return path.join(stateDir, 'snapshots');
}

export function createSnapshot(stateDir, filePath, limits = {}) {
  const maxBytes = limits.maxSnapshotBytes || 8 * 1024 * 1024;
  if (!fs.existsSync(filePath)) {
    return { id: null, path: filePath, existed: false, backupFile: null, size: 0 };
  }
  const stat = fs.statSync(filePath);
  if (!stat.isFile()) return { id: null, path: filePath, existed: false, backupFile: null, size: 0 };
  if (stat.size > maxBytes) {
    return { id: null, path: filePath, existed: true, backupFile: null, size: stat.size, snapshotSkipped: 'TOO_LARGE' };
  }
  const dir = snapshotsDir(stateDir);
  fs.mkdirSync(dir, { recursive: true });
  const id = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  const backupFile = path.join(dir, `${id}-${path.basename(filePath)}`);
  fs.copyFileSync(filePath, backupFile);
  const record = {
    id,
    path: filePath,
    existed: true,
    size: stat.size,
    preSha256: sha256File(filePath),
    backupFile,
    createdAt: new Date().toISOString()
  };
  fs.appendFileSync(path.join(dir, 'index.jsonl'), `${JSON.stringify(record)}\n`, 'utf8');
  return record;
}

export function finalizeSnapshot(stateDir, snapshot) {
  if (!snapshot || !snapshot.id) return snapshot;
  try {
    const postSha256 = sha256File(snapshot.path);
    const line = `${JSON.stringify({ ...snapshot, postSha256 })}\n`;
    fs.appendFileSync(path.join(snapshotsDir(stateDir), 'index.jsonl'), line, 'utf8');
    return { ...snapshot, postSha256 };
  } catch {
    return snapshot;
  }
}

export function listSnapshots(stateDir, limit = 20) {
  const file = path.join(snapshotsDir(stateDir), 'index.jsonl');
  if (!fs.existsSync(file)) return [];
  const records = [];
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    if (!line.trim()) continue;
    try { records.push(JSON.parse(line)); } catch {}
  }
  return records.filter((item) => item.id).slice(-limit).reverse();
}

export function rollbackSnapshot(stateDir, snapshotId) {
  const record = listSnapshots(stateDir, 1000).find((item) => item.id === snapshotId);
  if (!record) {
    const error = new Error('snapshot not found');
    error.code = 'NOT_FOUND';
    throw error;
  }
  if (!record.backupFile || !fs.existsSync(record.backupFile)) {
    const error = new Error('snapshot backup missing');
    error.code = 'NOT_FOUND';
    throw error;
  }
  fs.mkdirSync(path.dirname(record.path), { recursive: true });
  fs.copyFileSync(record.backupFile, record.path);
  return record;
}
