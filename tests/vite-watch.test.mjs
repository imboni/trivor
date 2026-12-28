import assert from 'node:assert/strict';
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createServer, loadConfigFromFile, optimizeDeps, resolveConfig } from 'vite';

const configPath = fileURLToPath(new URL('../vite.config.ts', import.meta.url));

async function waitFor(predicate, message) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (predicate()) return;
    await delay(50);
  }
  assert.fail(message);
}

test('Vite watches source HTML but ignores Cargo/Tauri target output', async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'trivor-vite-watch-')));
  const source = path.join(root, 'index.html');
  const generated = path.join(root, 'target/release/bundle/app/Contents/Resources/index.html');
  let server;
  try {
    await writeFile(source, '<html>development app</html>');
    await mkdir(path.dirname(generated), { recursive: true });
    await writeFile(generated, '<html>old bundle</html>');
    const loaded = await loadConfigFromFile({ command: 'serve', mode: 'test' }, configPath);
    server = await createServer({
      ...loaded.config, configFile: false, root, logLevel: 'silent',
      // No HTTP listener or browser is needed to exercise the real watcher.
      server: {
        ...loaded.config.server, middlewareMode: true, hmr: false,
        // macOS sandboxes suppress FSEvents. Polling still exercises the real
        // watcher and ignore rules; opt into native events outside the sandbox.
        watch: { ...loaded.config.server.watch,
          usePolling: process.env.TRIVOR_TEST_NATIVE_WATCH !== '1', interval: 30 },
      },
    });
    const events = [];
    server.watcher.on('all', (event, filename) => events.push({ event, filename }));
    await waitFor(() => Object.values(server.watcher.getWatched()).some(files => files.includes('index.html')),
      'Vite did not begin watching the fixture');
    await writeFile(generated, '<html>new bundle</html>');
    await writeFile(path.join(path.dirname(generated), 'new.html'), '<html>new resource</html>');
    await writeFile(source, '<html>changed development app</html>');
    await waitFor(() => events.some(event => event.filename === source), 'source HTML changes stopped triggering Vite');
    // Give FSEvents/chokidar the same settling window for both directory trees.
    await delay(400);
    assert.equal(events.some(event => event.filename.startsWith(path.join(root, 'target') + path.sep)), false,
      JSON.stringify(events));
  } finally {
    await server?.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('dependency scanning uses app entry and never resolves generated HTML imports', async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'trivor-vite-entries-')));
  try {
    await writeFile(path.join(root, 'index.html'), '<html>development app</html>');
    await mkdir(path.join(root, 'target/release'), { recursive: true });
    // The former implicit **/*.html scan rejects this nonexistent generated
    // import. Production config must scan only the app's real entry point.
    await writeFile(path.join(root, 'target/release/index.html'),
      '<script type="module">import "trivor-generated-bundle-not-a-dev-dependency";</script>');
    const loaded = await loadConfigFromFile({ command: 'serve', mode: 'test' }, configPath);
    const config = await resolveConfig({
      ...loaded.config, configFile: false, root, logLevel: 'silent',
      cacheDir: path.join(root, '.vite'),
    }, 'serve');
    const result = await optimizeDeps(config, true);
    assert.deepEqual(Object.keys(result.optimized), []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
