import { inflateSync } from 'node:zlib';
import { expect, test, type Page } from '@playwright/test';
import { PDFDocument, PDFName, PDFRawStream } from 'pdf-lib';
import { pngImage } from '../fixtures/pngImage';

async function downloadPdf(page: Page, name: string) {
  const pending = page.waitForEvent('download');
  await page.getByRole('button', { name: `Download ${name}`, exact: true }).click();
  const stream = await (await pending).createReadStream();
  if (!stream) throw new Error('PDF download stream unavailable');
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  return PDFDocument.load(Buffer.concat(chunks), { updateMetadata: false });
}

for (const policy of ['header-and-html', 'html-only']) {
  for (const transparent of [false, true]) {
    test(`preserves PNG pixels and transparency (${transparent}) in a lazy PDF worker under ${policy} CSP`, async ({ page, baseURL }) => {
      if (policy === 'html-only') {
        await page.route(`${new URL('/', baseURL).href}**`, async (route) => {
          const response = await route.fetch();
          const headers = response.headers();
          delete headers['content-security-policy'];
          await route.fulfill({ response, headers });
        });
      }
      const workers: string[] = [];
      page.on('worker', (worker) => workers.push(worker.url()));
      await page.goto('/');
      expect(workers.some((url) => url.includes('pngPdfWorker'))).toBe(false);
      const source = pngImage(5, 3, transparent);
      await page.locator('input[type="file"]').setInputFiles({ name: 'pixels.png', mimeType: 'image/png', buffer: source.png });
      await page.getByLabel('Output for pixels.png').selectOption('pdf');
      await page.getByRole('button', { name: 'Convert all files', exact: true }).click();
      const pdf = await downloadPdf(page, 'pixels.pdf');
      expect(workers.filter((url) => url.includes('pngPdfWorker'))).toHaveLength(1);
      expect(pdf.getPage(0).getSize()).toEqual({ width: 5, height: 3 });
      expect(pdf.getTitle()).toBe('Converted with AnyFormat');
      expect(pdf.getAuthor()).toBe('l0ee');
      expect(pdf.getCreator()).toBe('AnyFormat');
      expect(pdf.getProducer()).toBe('AnyFormat (https://github.com/l0ee/anyformat) by l0ee');
      const images = pdf.context.enumerateIndirectObjects().map(([, object]) => object)
        .filter((object): object is PDFRawStream => object instanceof PDFRawStream
          && object.dict.get(PDFName.of('Subtype')) === PDFName.of('Image'));
      const rgb = images.find((image) => image.dict.get(PDFName.of('ColorSpace')) === PDFName.of('DeviceRGB'))!;
      expect(inflateSync(rgb.contents)).toEqual(source.rgb);
      const mask = rgb.dict.get(PDFName.of('SMask'));
      expect(Boolean(mask)).toBe(transparent);
      if (mask) {
        const stream = pdf.context.lookup(mask);
        if (!(stream instanceof PDFRawStream)) throw new Error('Missing alpha stream');
        expect(inflateSync(stream.contents)).toEqual(source.alpha);
      }
    });
  }
}

test('reuses one worker for sequential PDFs and releases it when the queue is cleared', async ({ page }) => {
  const workers: string[] = [];
  let closed = 0;
  page.on('worker', (worker) => {
    if (worker.url().includes('pngPdfWorker')) {
      workers.push(worker.url());
      worker.on('close', () => { closed++; });
    }
  });
  await page.goto('/');
  const image = pngImage().png;
  await page.locator('input[type="file"]').setInputFiles([
    { name: 'first.png', mimeType: 'image/png', buffer: image },
    { name: 'second.png', mimeType: 'image/png', buffer: image },
  ]);
  await page.getByLabel('Convert all to').selectOption('pdf');
  expect(workers).toHaveLength(0);
  await page.getByRole('button', { name: 'Convert all files', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Download second.pdf', exact: true })).toBeVisible();
  expect(workers).toHaveLength(1);
  expect((await downloadPdf(page, 'first.pdf')).getPageCount()).toBe(1);
  expect((await downloadPdf(page, 'second.pdf')).getPageCount()).toBe(1);
  await page.getByRole('button', { name: 'Clear all files from the format conversion queue', exact: true }).click();
  await expect.poll(() => closed).toBe(1);
});

test('rejects unsafe PNG structures in the worker and converts a valid file afterwards', async ({ page }) => {
  await page.goto('/');
  const original = pngImage().png;
  const oversized = Buffer.from(original);
  oversized.writeUInt32BE(8193, 16);
  const animated = Buffer.from(original);
  animated.writeUInt32BE(0x6163544c, 37);
  const duplicate = Buffer.concat([original.subarray(0, -12), original.subarray(8, 33), original.subarray(-12)]);
  await page.locator('input[type="file"]').setInputFiles([
    { name: 'oversized.png', mimeType: 'image/png', buffer: oversized },
    { name: 'animated.png', mimeType: 'image/png', buffer: animated },
    { name: 'duplicate.png', mimeType: 'image/png', buffer: duplicate },
    { name: 'truncated.png', mimeType: 'image/png', buffer: original.subarray(0, -7) },
  ]);
  await page.getByLabel('Convert all to').selectOption('pdf');
  await page.getByRole('button', { name: 'Convert all files', exact: true }).click();
  await expect(page.getByRole('status', { name: 'Format conversion status' })).toContainText('failed');
  await expect(page.getByRole('alert').filter({ hasText: 'Failed:' })).toHaveCount(4);
  await expect(page.getByText(/Failed:.*exceeds the browser canvas limits/)).toBeVisible();
  await expect(page.getByText(/Failed: Animated PNGs are not supported/)).toBeVisible();
  await page.getByRole('button', { name: 'Clear all files from the format conversion queue', exact: true }).click();
  await page.locator('input[type="file"]').setInputFiles({ name: 'valid.png', mimeType: 'image/png', buffer: original });
  await page.getByLabel('Output for valid.png').selectOption('pdf');
  await page.getByRole('button', { name: 'Convert all files', exact: true }).click();
  expect((await downloadPdf(page, 'valid.pdf')).getPageCount()).toBe(1);
});

type PdfProbe = typeof window & {
  pdfTasks: Array<{ id: number; name: string }>;
  pdfTerminations: number;
  pdfReleaseAll: boolean;
  releasePdf: (index: number) => void;
};

test('keeps completed PDFs while a paused worker is stopped, ignores late output and resumes', async ({ page }) => {
  const samplePdf = await PDFDocument.create();
  samplePdf.addPage([4, 4]);
  const bytes = Array.from(await samplePdf.save());
  await page.addInitScript((bytes) => {
    const NativeWorker = window.Worker;
    const probe = window as PdfProbe;
    probe.pdfTasks = [];
    probe.pdfTerminations = 0;
    probe.pdfReleaseAll = false;
    const deliveries = new Map<number, () => void>();
    probe.releasePdf = (index) => { deliveries.get(index)?.(); deliveries.delete(index); };
    class ControlledPdfWorker {
      onmessage: ((event: MessageEvent) => void) | null = null;
      onerror: ((event: ErrorEvent) => void) | null = null;
      onmessageerror: ((event: MessageEvent) => void) | null = null;
      postMessage(task: { id: number; file: File }) {
        const index = probe.pdfTasks.length;
        probe.pdfTasks.push({ id: task.id, name: task.file.name });
        const deliver = this.onmessage;
        queueMicrotask(() => {
          deliver?.({ data: { id: task.id, status: 'stage', stage: 'Reading image…' } } as MessageEvent);
          if (index === 0 || probe.pdfReleaseAll) {
            deliver?.({ data: { id: task.id, status: 'success', bytes: new Uint8Array(bytes) } } as MessageEvent);
          } else {
            deliveries.set(index, () => deliver?.({
              data: { id: task.id, status: 'success', bytes: new Uint8Array(bytes) },
            } as MessageEvent));
          }
        });
      }
      terminate() { probe.pdfTerminations++; }
    }
    Object.defineProperty(window, 'Worker', { configurable: true, value: class {
      constructor(url: string | URL, options?: WorkerOptions) {
        return String(url).includes('pngPdfWorker') ? new ControlledPdfWorker() : new NativeWorker(url, options);
      }
    } });
  }, bytes);
  await page.goto('/');
  const image = pngImage().png;
  await page.locator('input[type="file"]').setInputFiles([
    { name: 'first.png', mimeType: 'image/png', buffer: image },
    { name: 'second.png', mimeType: 'image/png', buffer: image },
  ]);
  await page.getByLabel('Convert all to').selectOption('pdf');
  await page.getByRole('button', { name: 'Convert all files', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Download first.pdf', exact: true })).toBeVisible();
  await expect.poll(() => page.evaluate(() => (window as PdfProbe).pdfTasks.length)).toBe(2);
  const darkBefore = await page.locator('html').evaluate((element) => element.classList.contains('dark'));
  await page.getByRole('button', { name: 'Toggle theme', exact: true }).click();
  await expect.poll(() => page.locator('html').evaluate((element) => element.classList.contains('dark'))).toBe(!darkBefore);
  await page.getByRole('button', { name: 'Stop processing', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Convert remaining (1)', exact: true })).toBeEnabled();
  expect(await page.evaluate(() => (window as PdfProbe).pdfTerminations)).toBe(1);
  await page.evaluate(() => (window as PdfProbe).releasePdf(1));
  await expect(page.getByRole('button', { name: 'Download second.pdf', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Download first.pdf', exact: true })).toBeVisible();
  await page.evaluate(() => { (window as PdfProbe).pdfReleaseAll = true; });
  await page.getByRole('button', { name: 'Convert remaining (1)', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Download second.pdf', exact: true })).toBeVisible();
  expect(await page.evaluate(() => (window as PdfProbe).pdfTasks.map((task) => task.name)))
    .toEqual(['first.png', 'second.png', 'second.png']);
});

for (const failure of ['unavailable', 'startup']) {
  test(`reports ${failure} worker support without fallback and allows retry`, async ({ page }) => {
    await page.addInitScript((failure) => {
      const NativeWorker = window.Worker;
      Object.assign(window, { restorePdfWorker: () => Object.defineProperty(window, 'Worker', { configurable: true, value: NativeWorker }) });
      Object.defineProperty(window, 'Worker', { configurable: true, value: failure === 'unavailable' ? undefined : class {
        constructor(url: string | URL, options?: WorkerOptions) {
          if (String(url).includes('pngPdfWorker')) throw new Error('Worker startup blocked');
          return new NativeWorker(url, options);
        }
      } });
    }, failure);
    await page.goto('/');
    await page.locator('input[type="file"]').setInputFiles({ name: 'retry.png', mimeType: 'image/png', buffer: pngImage().png });
    await page.getByLabel('Output for retry.png').selectOption('pdf');
    await page.getByRole('button', { name: 'Convert all files', exact: true }).click();
    await expect(page.getByRole('status', { name: 'Format conversion status' })).toContainText('Conversion failed');
    await expect(page.getByRole('alert').filter({ hasText: failure === 'unavailable' ? 'workers enabled' : 'Retry the conversion' })).toBeVisible();
    await page.evaluate(() => (window as typeof window & { restorePdfWorker: () => void }).restorePdfWorker());
    await page.getByRole('button', { name: 'Convert all files', exact: true }).click();
    expect((await downloadPdf(page, 'retry.pdf')).getPageCount()).toBe(1);
  });
}
