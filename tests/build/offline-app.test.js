import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { build } from 'vite';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { offlineApp } from '../../config/offline-app.js';

const scope = 'https://example.test/tools/anyformat/';
const cachePrefix = `anyformat-offline:${encodeURIComponent(scope)}:`;
let output;

function bootWorker() {
  const listeners = new Map();
  const addAll = vi.fn().mockResolvedValue(undefined);
  const claim = vi.fn().mockResolvedValue(undefined);
  const caches = {
    open: vi.fn().mockResolvedValue({ addAll }),
    keys: vi.fn(),
    delete: vi.fn().mockResolvedValue(true),
    match: vi.fn(),
  };
  const fetch = vi.fn();
  runInNewContext(output.find(({ fileName }) => fileName === 'service-worker.js').source, {
    self: {
      registration: { scope },
      clients: { claim },
      addEventListener: (type, listener) => listeners.set(type, listener),
    },
    caches,
    fetch,
    Request,
    URL,
  });
  return { listeners, caches, addAll, claim, fetch };
}

beforeAll(async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'anyformat-offline-test-'));
  try {
    await Promise.all([
      writeFile(path.join(root, 'index.html'), '<script type="module" src="/main.js"></script>'),
      writeFile(path.join(root, 'main.js'), 'addEventListener("click", () => import("./lazy.js").then(console.log));'),
      writeFile(path.join(root, 'lazy.js'), 'export const value = 1;'),
    ]);
    const result = await build({
      configFile: false,
      root,
      publicDir: fileURLToPath(new URL('../../public', import.meta.url)),
      base: new URL(scope).pathname,
      logLevel: 'silent',
      build: { write: false },
      plugins: [
        offlineApp(),
        {
          name: 'offline-fixture-assets',
          generateBundle() {
            for (const fileName of [
              'pdfjs/wasm/codec.wasm', 'assets/ort-wasm-simd-threaded-1a2b3c4d.wasm', 'assets/u2netp-DLqaPuCM.onnx',
              'ort/runtime.wasm', 'models/weights.onnx',
            ]) {
              this.emitFile({ type: 'asset', fileName, source: new Uint8Array([1, 2, 3]) });
            }
          },
        },
      ],
    });
    output = result.output;
  } finally {
    await rm(root, { recursive: true });
  }
});

describe('offline app', () => {
  it('refreshes the shell and reuses immutable assets including the bundled offline model with integrity', async () => {
    const { listeners, caches, addAll, claim } = bootWorker();
    const install = vi.fn();
    listeners.get('install')({ waitUntil: install });
    await install.mock.calls[0][0];

    expect(caches.open.mock.calls[0][0]).toMatch(new RegExp(`${cachePrefix}[a-f0-9]{64}$`));
    const [requests] = addAll.mock.calls[0];
    const entries = new Map(requests.map((request) => [request.url, request]));
    for (const file of output.filter(({ fileName }) => !/^(service-worker\.js|models\/|ort\/)/.test(fileName))) {
      const request = entries.get(`${scope}${file.fileName}`);
      const hash = createHash('sha256').update(file.type === 'asset' ? file.source : file.code).digest('base64');
      const cache = file.fileName.startsWith('assets/') ? 'default' : 'reload';
      expect(request).toMatchObject({ cache, integrity: `sha256-${hash}`, redirect: 'error' });
    }
    expect(output.some(({ fileName }) => fileName.startsWith('assets/lazy-'))).toBe(true);
    expect(entries.has(`${scope}manifest.webmanifest`)).toBe(true);
    expect(entries.has(`${scope}image-tool-notices.txt`)).toBe(true);
    expect(entries.has(`${scope}icons/anyformat-192.png`)).toBe(true);
    expect(entries.has(`${scope}icons/anyformat-512.png`)).toBe(true);
    expect(entries.has(`${scope}assets/u2netp-DLqaPuCM.onnx`)).toBe(true);
    expect(entries.has(`${scope}assets/ort-wasm-simd-threaded-1a2b3c4d.wasm`)).toBe(true);
    expect(entries.has(`${scope}models/weights.onnx`)).toBe(false);
    expect(entries.has(`${scope}ort/runtime.wasm`)).toBe(false);
    expect(claim).not.toHaveBeenCalled();
    expect(caches.delete).not.toHaveBeenCalled();
  });

  it('deletes only older caches of the current scope upon activation', async () => {
    const { listeners, caches, claim } = bootWorker();
    const install = vi.fn();
    listeners.get('install')({ waitUntil: install });
    await install.mock.calls[0][0];
    const [active] = caches.open.mock.calls[0];
    caches.keys.mockResolvedValue([`${cachePrefix}older`, active, 'anyformat-offline:other:older', 'other-app']);

    const activate = vi.fn();
    listeners.get('activate')({ waitUntil: activate });
    await activate.mock.calls[0][0];
    expect(caches.delete.mock.calls).toEqual([[`${cachePrefix}older`]]);
    expect(claim).toHaveBeenCalledOnce();
  });

  it('fails installation without removing the active cache if precaching fails', async () => {
    const { listeners, caches, addAll, claim } = bootWorker();
    const error = new TypeError('Asset integrity mismatch');
    addAll.mockRejectedValue(error);
    const install = vi.fn();
    listeners.get('install')({ waitUntil: install });

    await expect(install.mock.calls[0][0]).rejects.toBe(error);
    expect(caches.delete).not.toHaveBeenCalled();
    expect(claim).not.toHaveBeenCalled();
  });

  it('serves the cached shell, model and chunks but bypasses user URLs, unlisted files and range requests', async () => {
    const { listeners, caches, fetch } = bootWorker();
    const cached = new Response('cached');
    caches.match.mockResolvedValue(cached);
    const handleFetch = (url, mode, options) => {
      const request = new Request(url, options);
      const respondWith = vi.fn();
      listeners.get('fetch')({ request: { url, mode, method: request.method, headers: request.headers }, respondWith });
      return respondWith;
    };

    const navigation = handleFetch(`${scope}?source=installed`, 'navigate');
    const chunk = `${scope}${output.find(({ fileName }) => fileName.startsWith('assets/lazy-')).fileName}`;
    const lazyImport = handleFetch(chunk, 'cors');
    const model = `${scope}assets/u2netp-DLqaPuCM.onnx`;
    const weights = handleFetch(model, 'cors');
    await expect(navigation.mock.calls[0][0]).resolves.toBe(cached);
    await expect(lazyImport.mock.calls[0][0]).resolves.toBe(cached);
    await expect(weights.mock.calls[0][0]).resolves.toBe(cached);
    expect(caches.match.mock.calls.map(([url]) => url)).toEqual([`${scope}index.html`, chunk, model]);
    const notices = handleFetch(`${scope}image-tool-notices.txt`, 'navigate');
    await expect(notices.mock.calls[0][0]).resolves.toBe(cached);
    expect(caches.match.mock.lastCall[0]).toBe(`${scope}image-tool-notices.txt`);
    expect(fetch).not.toHaveBeenCalled();

    for (const [url, mode, options] of [
      [`${scope}file.pdf`, 'navigate'],
      [`${scope}models/weights.onnx`, 'cors'],
      [`${scope}ort/runtime.wasm`, 'cors'],
      ['https://other.test/file.pdf', 'cors'],
      [`blob:${scope}user-file`, 'cors'],
      [chunk, 'cors', { method: 'POST' }],
      [chunk, 'cors', { headers: { range: 'bytes=0-5' } }],
    ]) {
      expect(handleFetch(url, mode, options)).not.toHaveBeenCalled();
    }
  });
});
