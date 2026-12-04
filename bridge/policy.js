import fs from 'node:fs';
import path from 'node:path';

export class PolicyError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

const RESERVED = new Set([
  'CON', 'PRN', 'AUX', 'NUL',
  ...Array.from({ length: 9 }, (_, i) => `COM${i + 1}`),
  ...Array.from({ length: 9 }, (_, i) => `LPT${i + 1}`)
]);
const TRAILING_DOT_SPACE = /[. ]$/;

function partsOf(value) {
  return value.split(/[\\/]+/).filter(Boolean);
}

export function preflight(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new PolicyError('BAD_REQUEST', 'path must be a non-empty string');
  }
  if (raw.includes('\0')) throw new PolicyError('PATH_DENIED', 'path contains NUL');
  if (raw.startsWith('\\\\?\\') || raw.startsWith('\\\\.\\')) {
    throw new PolicyError('PATH_DENIED', 'device namespace paths are not allowed');
  }
  if (raw.startsWith('\\\\') || raw.startsWith('//')) {
    throw new PolicyError('PATH_DENIED', 'UNC paths are not allowed');
  }
  if (/^[A-Za-z]:(?![\\/])/.test(raw)) {
    throw new PolicyError('PATH_DENIED', 'drive-relative paths are not allowed');
  }
  if (/^[\\/]/.test(raw)) {
    throw new PolicyError('PATH_DENIED', 'rooted POSIX paths are not allowed');
  }
  const colonCount = (raw.match(/:/g) || []).length;
  const driveAbsolute = /^[A-Za-z]:[\\/]/.test(raw);
  if (colonCount > (driveAbsolute ? 1 : 0)) {
    throw new PolicyError('PATH_DENIED', 'alternate data streams are not allowed');
  }
  const parts = partsOf(raw);
  for (const part of parts) {
    if (part === '.') continue;
    if (part === '..') {
      throw new PolicyError('PATH_DENIED', 'path traversal is not allowed');
    }
    if (TRAILING_DOT_SPACE.test(part)) {
      throw new PolicyError('PATH_DENIED', 'path segments must not end with a dot or space');
    }
    if (part.toLowerCase() === '.git' || part.toLowerCase() === '.yba-trash') {
      throw new PolicyError('PATH_DENIED', 'protected directory in path');
    }
  }
  const finalPart = parts[parts.length - 1] || '';
  const stem = finalPart.split('.')[0].toUpperCase();
  if (RESERVED.has(stem)) {
    throw new PolicyError('PATH_DENIED', 'reserved device name in path');
  }
}

export function isAbsoluteWin(value) {
  return /^[A-Za-z]:[\\/]/.test(value);
}

export function isInside(child, parent) {
  const base = path.resolve(parent);
  const target = path.resolve(child);
  const rel = process.platform === 'win32'
    ? path.relative(base.toLowerCase(), target.toLowerCase())
    : path.relative(base, target);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function realpathExistingPrefix(value) {
  let current = path.resolve(value);
  const tail = [];
  for (;;) {
    try {
      const real = fs.realpathSync.native(current);
      return tail.length ? path.join(real, ...tail) : real;
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return path.resolve(value);
      tail.unshift(path.basename(current));
      current = parent;
    }
  }
}

export function resolvePath(raw, options = {}) {
  const { workspace, mode = 'full', protectedRoots = [] } = options;
  preflight(raw);
  const workspaceReal = workspace ? realpathExistingPrefix(workspace) : null;
  let candidate = raw;
  if (!isAbsoluteWin(candidate)) {
    if (!workspaceReal) throw new PolicyError('NO_ACTIVE_WORKSPACE', 'relative path requires an active workspace');
    candidate = path.join(workspaceReal, candidate);
  }
  const resolved = realpathExistingPrefix(candidate);
  for (const part of partsOf(resolved)) {
    if (part.toLowerCase() === '.git') throw new PolicyError('PATH_DENIED', '.git paths are not allowed');
    if (part.toLowerCase() === '.yba-trash') throw new PolicyError('PATH_DENIED', 'trash paths are not allowed');
  }
  if (mode === 'guarded') {
    if (!workspaceReal) throw new PolicyError('NO_ACTIVE_WORKSPACE', 'guarded mode requires an active workspace');
    if (!isInside(resolved, workspaceReal)) {
      throw new PolicyError('PATH_OUTSIDE_ROOTS', 'path is outside the active workspace');
    }
  }
  for (const root of protectedRoots) {
    if (root && isInside(resolved, realpathExistingPrefix(root))) {
      throw new PolicyError('PATH_DENIED', 'path is inside a protected state directory');
    }
  }
  return resolved;
}

export function shellCommandProtected(command, protectedValues) {
  if (typeof command !== 'string') return false;
  const lower = command.toLowerCase();
  return protectedValues.some((value) => value && lower.includes(String(value).toLowerCase()));
}
