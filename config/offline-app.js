import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const publicFiles = [
  'manifest.webmanifest',
  'image-tool-notices.txt',
  'icons/anyformat-192.png',
  'icons/anyformat-512.png',
  'logo-vibrant.png',
];

function isOfflineAsset(fileName) {
  return !fileName.startsWith('models/') && !fileName.startsWith('ort/') &&
    !fileName.startsWith('.vite/') && !fileName.endsWith('.map');
}

export function offlineApp() {
  let publicDir;
  return {
    name: 'anyformat-offline',
    apply: 'build',
    configResolved(config) {
      publicDir = config.publicDir;
    },
    // Include the final HTML and all emitted chunks, including dynamic imports,
    // Vite workers, and PDF.js codecs. Public files are explicitly allowlisted.
    generateBundle: {
      order: 'post',
      handler(_options, bundle) {
        if (!bundle['index.html']) this.error('Offline build requires index.html');

        const assets = new Map(publicFiles.map((fileName) => [
          fileName, readFileSync(path.join(publicDir, fileName)),
        ]));
        for (const [fileName, file] of Object.entries(bundle)) {
          if (isOfflineAsset(fileName)) assets.set(fileName, file.type === 'chunk' ? file.code : file.source);
        }
        const entries = [...assets.keys()].sort().map((fileName) => [
          fileName, `sha256-${createHash('sha256').update(assets.get(fileName)).digest('base64')}`,
        ]);
        const worker = readFileSync(new URL('./offline-worker.js', import.meta.url), 'utf8');
        const serializedEntries = JSON.stringify(entries);
        const revision = createHash('sha256').update(serializedEntries).update(worker).digest('hex');

        this.emitFile({
          type: 'asset',
          fileName: 'service-worker.js',
          source: `const precache = ${JSON.stringify({ revision, entries })};\n${worker}`,
        });
      },
    },
  };
}
