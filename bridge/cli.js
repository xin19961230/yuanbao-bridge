import { loadConfig, protectedRoots, VERSION } from './config.js';
import { createBridgeServer } from './server.js';

const command = process.argv[2] || 'serve';

function boot() {
  const loaded = loadConfig();
  const roots = protectedRoots(loaded.stateDir);
  const bridge = createBridgeServer({
    config: loaded.config,
    stateDir: loaded.stateDir,
    protectedRoots: roots
  });
  return { ...loaded, roots, bridge };
}

if (command === 'init') {
  const loaded = loadConfig();
  console.log(`config: ${loaded.configPath}`);
  console.log(`token:  ${loaded.tokenPath}`);
  console.log(`workspace: ${loaded.config.defaultWorkspace}`);
} else if (command === 'smoke') {
  const loaded = boot();
  loaded.bridge.server.listen(0, '127.0.0.1', async () => {
    const port = loaded.bridge.server.address().port;
    try {
      const response = await fetch(`http://127.0.0.1:${port}/health`, {
        headers: { authorization: `Bearer ${loaded.token}`, 'x-yba': '1' }
      });
      const body = await response.json();
      console.log(response.ok && body.ok ? `OK v${VERSION} port=${port}` : `FAIL ${response.status}`);
      process.exitCode = response.ok && body.ok ? 0 : 1;
    } catch (error) {
      console.error(error.message);
      process.exitCode = 1;
    } finally {
      loaded.bridge.server.close();
    }
  });
} else if (command === 'serve') {
  const loaded = boot();
  loaded.bridge.server.listen(loaded.config.port, '127.0.0.1', () => {
    const port = loaded.bridge.server.address().port;
    console.log('='.repeat(62));
    console.log(`Yuanbao Local Agent v${VERSION}`);
    console.log(`  监听:   http://127.0.0.1:${port}`);
    console.log(`  工作区: ${loaded.config.defaultWorkspace}`);
    console.log(`  权限:   ${loaded.config.risk.mode}`);
    console.log(`  状态:   ${loaded.stateDir}`);
    console.log(`  Token:  ${loaded.token}`);
    console.log('='.repeat(62));
  });
  const shutdown = () => {
    loaded.bridge.server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2000).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
} else {
  console.error(`unknown command: ${command}`);
  process.exitCode = 1;
}
