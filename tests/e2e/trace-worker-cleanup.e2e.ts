import { readFile } from 'node:fs/promises';
import { expect, test, type Page } from '@playwright/test';
import { optimizeSvg } from '../../src/engine/svgOptimizer';
import type { TraceResult, TraceWorkerTask } from '../../src/engine/types';

type TraceProbe = typeof window & {
  __traceTask?: TraceWorkerTask;
  __traceResult?: TraceResult;
  __rawTrace: () => Promise<TraceResult>;
};

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    const NativeWorker = window.Worker;
    const probe = window as TraceProbe;
    class ObservedWorker extends NativeWorker {
      constructor(url: string | URL, options?: WorkerOptions) {
        super(url, options);
        if (!String(url).includes('traceWorker')) return;
        this.addEventListener('message', (event) => {
          if (event.data.status === 'success') probe.__traceResult = event.data.result;
        });
        probe.__rawTrace = () => new Promise((resolve, reject) => {
          const worker = new NativeWorker(url, options);
          worker.onmessage = (event) => {
            worker.terminate();
            if (event.data.status === 'success') resolve(event.data.result);
            else reject(new Error(event.data.error));
          };
          worker.onerror = (event) => { worker.terminate(); reject(new Error(event.message)); };
          worker.postMessage({ ...probe.__traceTask, id: 'raw-comparison', optimization: undefined });
        });
      }

      override postMessage(message: TraceWorkerTask, transfer?: Transferable[] | StructuredSerializeOptions) {
        if (message.optimization) {
          performance.mark('svg-trace');
          probe.__traceTask = structuredClone(message);
        }
        super.postMessage(message, Array.isArray(transfer) ? { transfer } : transfer);
      }
    }
    window.Worker = ObservedWorker;
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'Convert files', exact: true }).click();
});

async function shapesPng(page: Page) {
  return page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 64; canvas.height = 32;
    const context = canvas.getContext('2d')!;
    context.fillStyle = '#ff0000'; context.fillRect(3, 4, 25, 22);
    context.fillStyle = '#0000ff80'; context.beginPath(); context.arc(44, 16, 12, 0, Math.PI * 2); context.fill();
    return canvas.toDataURL('image/png').split(',')[1];
  });
}

test('converter downloads the same SVG cleanup produced inside the real tracing worker', async ({ page }) => {
  const png = await shapesPng(page);
  await page.locator('input[type="file"]').setInputFiles({ name: 'shapes.png', mimeType: 'image/png', buffer: Buffer.from(png, 'base64') });
  await page.getByLabel('Output for shapes.png', { exact: true }).selectOption('svg');
  await page.getByRole('button', { name: 'Convert all files', exact: true }).click();
  const downloadButton = page.getByRole('button', { name: 'Download shapes.svg', exact: true });
  await expect(downloadButton).toBeVisible();
  const evidence = await page.evaluate(async () => {
    const probe = window as TraceProbe;
    return { optimization: probe.__traceTask?.optimization, result: probe.__traceResult!, raw: await probe.__rawTrace() };
  });
  expect(evidence.optimization).toEqual({ precision: 2, removeComments: true, removeMetadata: true, minify: false });
  const expected = optimizeSvg(evidence.raw.svg, evidence.optimization).svg;
  expect(evidence.result).toEqual({ ...evidence.raw, svg: expected });
  expect(expected).toContain('Generator: AnyFormat');
  expect(expected).not.toContain('<desc>');
  const downloaded = page.waitForEvent('download');
  await downloadButton.click();
  const download = await downloaded;
  expect(await readFile((await download.path())!, 'utf8')).toBe(expected);
});

test('reuses matching SVG output across renamed files and releases it when clearing the queue', async ({ page }) => {
  const png = await shapesPng(page);
  const input = page.locator('input[type="file"]');
  const image = (name: string) => ({ name: name + '.png', mimeType: 'image/png', buffer: Buffer.from(png, 'base64') });
  const traceCount = () => page.evaluate(() => performance.getEntriesByName('svg-trace').length);
  const convert = async (...names: string[]) => {
    await input.setInputFiles(names.map(image));
    for (const name of names) await page.getByLabel('Output for ' + name + '.png', { exact: true }).selectOption('svg');
    await page.getByRole('button', { name: 'Convert all files', exact: true }).click();
    for (const name of names) await expect(page.getByRole('button', { name: 'Download ' + name + '.svg', exact: true })).toBeEnabled();
  };
  const save = async (name: string) => {
    const pending = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Download ' + name + '.svg', exact: true }).click();
    const saved = await pending;
    expect(saved.suggestedFilename()).toBe(name + '.svg');
    return readFile((await saved.path())!, 'utf8');
  };

  await convert('original');
  const original = await save('original');
  expect(original).toContain('<path ');
  expect(await traceCount()).toBe(1);
  await page.getByRole('button', { name: 'Remove original.png from conversion queue' }).click();
  await convert('renamed', 'copy');
  expect(await save('renamed')).toBe(original);
  expect(await save('copy')).toBe(original);
  expect(await traceCount()).toBe(1);

  await page.getByRole('button', { name: 'Clear completed (2)' }).click();
  await convert('after-clear');
  expect(await traceCount()).toBe(2);
  await page.getByRole('button', { name: 'Clear all files from the format conversion queue' }).click();
  await convert('again');
  expect(await save('again')).toBe(original);
  expect(await traceCount()).toBe(3);
});
