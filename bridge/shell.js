import { spawn, spawnSync } from 'node:child_process';

export function encodePowerShell(command) {
  const script = '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; $OutputEncoding=[System.Text.Encoding]::UTF8;\n' + command;
  return Buffer.from(script, 'utf16le').toString('base64');
}

export function killTree(pid) {
  if (!pid) return;
  try {
    spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
  } catch {
    // best effort
  }
}

function truncateOutput(value, maxBytes) {
  const buffer = Buffer.from(value, 'utf8');
  if (buffer.length <= maxBytes) return { text: value, truncated: false };
  const head = Buffer.from(value, 'utf8').subarray(0, Math.floor(maxBytes * 0.25)).toString('utf8');
  const tail = Buffer.from(value, 'utf8').subarray(buffer.length - Math.floor(maxBytes * 0.75)).toString('utf8');
  return { text: `${head}\n[...truncated...]\n${tail}`, truncated: true };
}

export function runShell(command, { cwd, timeoutMs = 60000, shell = 'powershell', maxOutputBytes = 10 * 1024 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    const isCmd = shell === 'cmd';
    const executable = isCmd ? 'cmd.exe' : 'powershell.exe';
    const args = isCmd
      ? ['/d', '/s', '/c', command]
      : ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', encodePowerShell(command)];
    let child;
    try {
      child = spawn(executable, args, {
        cwd,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {
          ...process.env,
          GIT_PAGER: 'cat',
          GIT_TERMINAL_PROMPT: '0',
          CI: 'true',
          NO_COLOR: '1'
        }
      });
    } catch (error) {
      reject(error);
      return;
    }
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child.pid);
    }, Math.max(1, timeoutMs));
    child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      const combined = stdout + (stderr.trim() ? `\n[stderr]\n${stderr}` : '');
      const truncated = truncateOutput(combined, maxOutputBytes);
      resolve({
        exitCode: code,
        signal,
        output: truncated.text,
        truncated: truncated.truncated,
        timedOut,
        durationMs: Date.now() - startedAt
      });
    });
  });
}
