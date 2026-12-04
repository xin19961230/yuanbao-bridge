import fs from 'node:fs';
import path from 'node:path';

export function audit(stateDir, event, fields = {}) {
  try {
    fs.mkdirSync(stateDir, { recursive: true });
    const clean = {};
    for (const [key, value] of Object.entries(fields)) {
      const text = typeof value === 'string' ? value : JSON.stringify(value);
      clean[key] = text.length > 500 ? `${text.slice(0, 500)}...` : text;
    }
    fs.appendFileSync(
      path.join(stateDir, 'audit.jsonl'),
      `${JSON.stringify({ at: new Date().toISOString(), event, ...clean })}\n`,
      'utf8'
    );
  } catch {
    // Audit must never break tool execution.
  }
}
