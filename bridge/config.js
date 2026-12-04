import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const VERSION = '4.2.0';

export function defaultStateDir(env = process.env) {
  return env.YBA_V4_STATE_DIR || path.join(os.homedir(), '.yuanbao-local-agent-v4');
}

export function defaultConfig(env = process.env) {
  const workspace = path.resolve(env.YBA_WORKSPACE || process.cwd());
  return {
    configVersion: 4,
    port: Number(env.YBA_PORT || 8766),
    defaultWorkspace: workspace,
    workspaces: [{ name: path.basename(workspace) || 'workspace', path: workspace }],
    risk: { mode: 'full', allowSelfModify: true, allowStateShell: false },
    agent: { openLoop: true, autoApproveShell: true },
    limits: {
      maxSteps: 20,
      modelReplyTimeoutMs: 120000,
      modelMaxRepliesPerStep: 3,
      modelMaxRepairs: 2,
      modelLeaseMs: 150000,
      observationMaxChars: 6000,
      observationKeep: 8,
      promptMaxChars: 24000,
      maxActiveTasks: 2,
      heartbeatTimeoutMs: 30000,
      readMaxBytes: 16 * 1024 * 1024,
      readMaxChars: 6000,
      writeMaxBytes: 2 * 1024 * 1024,
      listMaxEntries: 300,
      grepMaxMatches: 100,
      shellDefaultTimeoutMs: 60000,
      shellMaxTimeoutMs: 300000,
      maxSnapshots: 50,
      maxSnapshotBytes: 512 * 1024 * 1024,
      maxBackgroundJobs: 4,
      maxBackgroundTtlMs: 30 * 60 * 1000
    }
  };
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function deepMerge(base, extra) {
  if (!isPlainObject(extra)) return base;
  const out = { ...base };
  for (const [key, value] of Object.entries(extra)) {
    if (isPlainObject(value) && isPlainObject(base[key])) out[key] = deepMerge(base[key], value);
    else out[key] = value;
  }
  return out;
}

export function loadConfig({ stateDir = defaultStateDir(), env = process.env } = {}) {
  const dir = path.resolve(stateDir);
  fs.mkdirSync(dir, { recursive: true });
  const configPath = path.join(dir, 'config.v4.json');
  let config;
  if (fs.existsSync(configPath)) {
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    } catch (error) {
      throw new Error(`Invalid v4 config ${configPath}: ${error.message}`);
    }
    config = deepMerge(defaultConfig(env), parsed);
  } else {
    config = defaultConfig(env);
    fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
  }
  const tokenPath = path.join(dir, 'token');
  let token = fs.existsSync(tokenPath) ? fs.readFileSync(tokenPath, 'utf8').trim() : '';
  if (!/^[a-f0-9]{32,}$/i.test(token)) {
    token = crypto.randomBytes(32).toString('hex');
    fs.writeFileSync(tokenPath, token, 'utf8');
  }
  config.token = token;
  config.version = VERSION;
  return { config, token, stateDir: dir, configPath, tokenPath };
}

export function resolveWorkspace(config, requested) {
  const candidate = requested ? path.resolve(requested) : path.resolve(config.defaultWorkspace);
  let stat;
  try {
    stat = fs.statSync(candidate);
  } catch {
    throw new Error(`Workspace does not exist: ${candidate}`);
  }
  if (!stat.isDirectory()) throw new Error(`Workspace is not a directory: ${candidate}`);
  return fs.realpathSync.native(candidate);
}

export function protectedRoots(stateDir) {
  const home = os.homedir();
  return [
    path.join(home, '.yuanbao-local-agent-v4'),
    path.join(home, '.yuanbao-bridge'),
    path.join(home, '.yuanbao-local-agent'),
    path.resolve(stateDir)
  ];
}
