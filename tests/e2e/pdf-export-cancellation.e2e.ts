import { expect, Page, test } from '@playwright/test';
import { PDFDocument, rgb } from 'pdf-lib';

type CanvasSnapshot = { id: number; width: number; height: number; writes: number[]; draws: number; fills: number };
type Snapshot = {
  urls: Array<{ url: string; type: string; revoked: number }>;
  canvases: CanvasSnapshot[];
  traces: number;
  slots: Array<{ name: string; held: boolean; deliveries: number; canvasId?: number; width?: number; height?: number; type?: string; size?: number }>;
};
type ProbeWindow = Window & {
  __pdfEncode?: { arm: (name: string) => void; deliver: (name: string, count?: number) => void; snapshot: () => Snapshot; restore: () => void };
};

async function fixture(kept = false) {
  const pdf = await PDFDocument.create();
  const first = pdf.addPage(kept ? [13, 9] : [12, 8]);
  first.drawRectangle({ width: first.getWidth(), height: first.getHeight(), color: kept ? rgb(61 / 255, 133 / 255, 79 / 255) : rgb(1, 0, 0) });
  if (!kept) {
    const second = pdf.addPage([18, 10]);
    second.drawRectangle({ width: 9, height: 10, color: rgb(24 / 255, 96 / 255, 192 / 255) });
    second.drawRectangle({ x: 9, width: 9, height: 10, color: rgb(224 / 255, 128 / 255, 32 / 255) });
  }
  return Buffer.from(await pdf.save());
}

function installProbe(mime: string) {
  const createElement = document.createElement, create = URL.createObjectURL, revoke = URL.revokeObjectURL;
  const encode = HTMLCanvasElement.prototype.toBlob, draw = CanvasRenderingContext2D.prototype.drawImage;
  const fill = CanvasRenderingContext2D.prototype.fill, fillRect = CanvasRenderingContext2D.prototype.fillRect;
  const width = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, 'width')!;
  const height = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, 'height')!;
  const post = Worker.prototype.postMessage;
  const canvases = new Map<HTMLCanvasElement, Omit<CanvasSnapshot, 'width' | 'height'>>();
  const urls = new Map<string, { type: string; revoked: number }>();
  const slots = new Map<string, { held: boolean; deliveries: number; canvasId?: number; width?: number; height?: number; type?: string; size?: number; deliver?: () => void }>();
  let armed: string | undefined, traces = 0;
  document.createElement = function (this: Document, ...args: Parameters<Document['createElement']>) {
    const element = Reflect.apply(createElement, this, args);
    if (element instanceof HTMLCanvasElement) canvases.set(element, { id: canvases.size, writes: [], draws: 0, fills: 0 });
    return element;
  } as typeof document.createElement;
  for (const [key, descriptor] of [['width', width], ['height', height]] as const) {
    Object.defineProperty(HTMLCanvasElement.prototype, key, {
      ...descriptor, set(this: HTMLCanvasElement, value: number) {
        canvases.get(this)?.writes.push(value); descriptor.set!.call(this, value);
      },
    });
  }
  CanvasRenderingContext2D.prototype.drawImage = function (image: CanvasImageSource, ...args: number[]) {
    const record = canvases.get(this.canvas); if (record) record.draws++;
    Reflect.apply(draw, this, [image, ...args]);
  };
  CanvasRenderingContext2D.prototype.fill = function (...args: [CanvasFillRule?] | [Path2D, CanvasFillRule?]) {
    const record = canvases.get(this.canvas); if (record) record.fills++;
    Reflect.apply(fill, this, args);
  };
  CanvasRenderingContext2D.prototype.fillRect = function (...args) {
    const record = canvases.get(this.canvas); if (record) record.fills++;
    Reflect.apply(fillRect, this, args);
  };
  URL.createObjectURL = function (blob) {
    const url = create.call(this, blob); urls.set(url, { type: blob instanceof Blob ? blob.type : '', revoked: 0 }); return url;
  };
  URL.revokeObjectURL = function (url) {
    const record = urls.get(url); if (record) record.revoked++;
    return revoke.call(this, url);
  };
  Worker.prototype.postMessage = function (message: unknown, options?: StructuredSerializeOptions | Transferable[]) {
    const task = message as { type?: string; imageData?: unknown } | null;
    if (task?.type === 'color' && task.imageData) traces++;
    Reflect.apply(post, this, [message, options]);
  };
  HTMLCanvasElement.prototype.toBlob = function (callback, type, quality) {
    // Installed after intake/page counting. Only the selected PDF page's
    // conversion canvas can claim a gate, not a preview or fixture canvas.
    const record = canvases.get(this);
    if (!armed || !record || this.width !== 36 || this.height !== 20 || type !== mime) return encode.call(this, callback, type, quality);
    const slot = slots.get(armed)!; armed = undefined;
    Object.assign(slot, { canvasId: record.id, width: this.width, height: this.height });
    encode.call(this, (blob) => {
      if (!blob || blob.type !== mime || !blob.size) throw new Error('Expected native PDF page encoding');
      Object.assign(slot, { type: blob.type, size: blob.size, held: true, deliver: () => callback(blob) });
    }, type, quality);
  };
  (window as ProbeWindow).__pdfEncode = {
    arm(name) {
      if (armed || slots.has(name)) throw new Error('Invalid PDF encode gate arm');
      slots.set(name, { held: false, deliveries: 0 }); armed = name;
    },
    deliver(name, count = 1) {
      const slot = slots.get(name); if (!slot?.held || !slot.deliver) throw new Error('Native PDF callback not held');
      for (let i = 0; i < count; i++) { slot.deliver(); slot.deliveries++; }
    },
    snapshot: () => ({
      urls: [...urls].map(([url, record]) => ({ url, ...record })), traces,
      canvases: [...canvases].map(([canvas, record]) => ({ ...record, writes: [...record.writes], width: canvas.width, height: canvas.height })),
      slots: [...slots].map(([name, slot]) => ({ name, held: slot.held, deliveries: slot.deliveries,
        canvasId: slot.canvasId, width: slot.width, height: slot.height, type: slot.type, size: slot.size })),
    }),
    restore() {
      document.createElement = createElement; URL.createObjectURL = create; URL.revokeObjectURL = revoke;
      Object.defineProperty(HTMLCanvasElement.prototype, 'width', width); Object.defineProperty(HTMLCanvasElement.prototype, 'height', height);
      HTMLCanvasElement.prototype.toBlob = encode; CanvasRenderingContext2D.prototype.drawImage = draw;
      CanvasRenderingContext2D.prototype.fill = fill; CanvasRenderingContext2D.prototype.fillRect = fillRect;
      Worker.prototype.postMessage = post;
    },
  };
}

async function download(page: Page, filename: string) {
  const pending = page.waitForEvent('download');
  await page.getByRole('button', { name: `Download ${filename}`, exact: true }).click();
  const result = await pending; expect(result.suggestedFilename()).toBe(filename);
  const stream = await result.createReadStream(); if (!stream) throw new Error('Download stream unavailable');
  const chunks: Buffer[] = []; for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

async function pixels(page: Page, bytes: Buffer, mime: string) {
  return page.evaluate(async ({ base64, mimeType }) => {
    const image = new Image(); image.src = `data:${mimeType};base64,${base64}`; await image.decode();
    const canvas = document.createElement('canvas'); canvas.width = image.naturalWidth; canvas.height = image.naturalHeight;
    const context = canvas.getContext('2d')!; context.drawImage(image, 0, 0);
    return {
      width: canvas.width, height: canvas.height,
      samples: [0.25, 0.75].flatMap((y) => [0.22, 0.78].map((x) =>
        [...context.getImageData(Math.floor(x * canvas.width), Math.floor(y * canvas.height), 1, 1).data])),
    };
  }, { base64: bytes.toString('base64'), mimeType: mime });
}

async function svgStructure(page: Page, bytes: Buffer) {
  return page.evaluate((text) => {
    const doc = new DOMParser().parseFromString(text, 'image/svg+xml');
    return { errors: doc.querySelectorAll('parsererror').length, root: doc.documentElement.localName,
      shapes: doc.querySelectorAll('path,rect,polygon,circle,ellipse').length };
  }, bytes.toString('utf8'));
}

function expectPixels(actual: Awaited<ReturnType<typeof pixels>>, kept = false, tolerance = 0) {
  expect({ width: actual.width, height: actual.height }).toEqual(kept ? { width: 26, height: 18 } : { width: 36, height: 20 });
  const colors = kept ? [[61, 133, 79, 255], [61, 133, 79, 255]] : [[24, 96, 192, 255], [224, 128, 32, 255]];
  actual.samples.forEach((sample, index) => colors[index % 2].forEach((value, channel) => {
    expect(Math.abs(sample[channel] - value)).toBeLessThanOrEqual(tolerance);
  }));
}

for (const target of ['png', 'jpg', 'webp', 'svg'] as const) {
  test(`PDF to ${target}: Stop settles held page encoding and stale callbacks cannot affect a held same-row retry`, async ({ page }, testInfo) => {
    const errors: string[] = []; page.on('pageerror', (error) => errors.push(error.message));
    const evidence: Record<string, unknown> = {};
    const mime = target === 'jpg' ? 'image/jpeg' : target === 'svg' ? 'image/svg+xml' : `image/${target}`;
    const encodeMime = target === 'svg' ? 'image/png' : mime;
    const snapshot = () => page.evaluate(() => (window as ProbeWindow).__pdfEncode!.snapshot());
    try {
      await page.goto('/');
      const source = await fixture();
      const add = async (name: string, buffer: Buffer, output: string, selectedPage: number) => {
        await page.locator('input[type="file"]').setInputFiles({ name, mimeType: 'application/pdf', buffer });
        const pageNumber = page.getByLabel(`PDF page for ${name}`, { exact: true });
        await expect(pageNumber).toBeEnabled(); await pageNumber.fill(String(selectedPage));
        await page.getByLabel(`Output for ${name}`, { exact: true }).selectOption(output);
      };
      const convert = page.getByRole('button', { name: 'Convert all files', exact: true });
      await add('kept.pdf', await fixture(true), 'png', 1);
      await add('control.pdf', source, target, 2); await convert.click();
      const kept = await download(page, 'kept.png'), control = await download(page, `control_p2.${target}`);
      expectPixels(await pixels(page, kept, 'image/png'), true);
      // Interior samples avoid trace boundaries and lossy chroma transitions.
      // JPEG/WebP quality 0.92 may differ by up to 15 RGB levels here.
      const tolerance = target === 'jpg' || target === 'webp' ? 15 : 1;
      const controlPixels = await pixels(page, control, mime); expectPixels(controlPixels, false, tolerance);
      if (target === 'svg') {
        const structure = await svgStructure(page, control);
        expect(structure).toMatchObject({ errors: 0, root: 'svg' }); expect(structure.shapes).toBeGreaterThan(0);
        evidence.controlSvg = structure;
      }
      await add('pending.pdf', source, target, 2);
      await expect(page.getByLabel('PDF page for pending.pdf', { exact: true })).toHaveAttribute('max', '2');
      await page.evaluate(installProbe, encodeMime);
      await page.evaluate(() => (window as ProbeWindow).__pdfEncode!.arm('old'));
      const resume = page.getByRole('button', { name: 'Convert remaining (1)', exact: true });
      await resume.click();
      await page.waitForFunction(() => (window as ProbeWindow).__pdfEncode!.snapshot().slots[0]?.held);
      const held = await snapshot(); evidence.held = held;
      expect(held.slots[0]).toMatchObject({ width: 36, height: 20, type: encodeMime, deliveries: 0 });
      expect(held.slots[0].size).toBeGreaterThan(0); expect(held.traces).toBe(0);
      const owned = held.canvases.find((canvas) => canvas.id === held.slots[0].canvasId)!;
      expect(owned).toMatchObject({ width: 36, height: 20 });
      await page.getByRole('button', { name: 'Stop processing', exact: true }).click();
      const status = page.getByRole('status', { name: 'Format conversion status' });
      await expect(resume).toBeEnabled();
      await expect(status).toContainText('1 ready · 0 processing · 2 completed · 0 failed');
      await expect(page.getByRole('button', { name: `Download pending_p2.${target}`, exact: true })).toHaveCount(0);
      const stopped = await snapshot(); evidence.stoppedBeforeRelease = stopped;
      expect(stopped.slots[0]).toEqual(held.slots[0]); expect(stopped.traces).toBe(0);
      expect(stopped.canvases.find((canvas) => canvas.id === owned.id)).toEqual({ ...owned, width: 0, height: 0, writes: [...owned.writes, 0, 0] });
      expect(stopped.urls).toEqual(held.urls);
      expect(await download(page, 'kept.png')).toEqual(kept);
      expect(await download(page, `control_p2.${target}`)).toEqual(control);
      await expect(page.getByLabel('PDF page for pending.pdf', { exact: true })).toHaveValue('2');

      await page.evaluate(() => (window as ProbeWindow).__pdfEncode!.arm('retry')); await resume.click();
      await page.waitForFunction(() => (window as ProbeWindow).__pdfEncode!.snapshot().slots[1]?.held);
      const retryHeld = await snapshot(); evidence.retryHeld = retryHeld;
      expect(retryHeld.slots[1]).toMatchObject({ held: true, deliveries: 0, width: 36, height: 20, type: encodeMime });
      expect(retryHeld.slots[1].canvasId).not.toBe(owned.id);
      await page.evaluate(async () => {
        (window as ProbeWindow).__pdfEncode!.deliver('old', 2);
        await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
      });
      await expect(status).toContainText('0 ready · 1 processing · 2 completed · 0 failed');
      await expect(page.getByRole('button', { name: `Download pending_p2.${target}`, exact: true })).toHaveCount(0);
      const afterOld = await snapshot(); evidence.oldDuringRetry = afterOld;
      // Download URL revocation timers are independent. Compare every URL
      // creation and every canvas allocation/write/draw, not just the gate.
      expect(afterOld.urls.map(({ url, type }) => ({ url, type }))).toEqual(retryHeld.urls.map(({ url, type }) => ({ url, type })));
      expect(afterOld.canvases).toEqual(retryHeld.canvases); expect(afterOld.traces).toBe(0);
      expect(afterOld.slots[0]).toEqual({ ...retryHeld.slots[0], deliveries: 2 });
      expect(afterOld.slots[1]).toEqual(retryHeld.slots[1]);
      expect(await download(page, 'kept.png')).toEqual(kept);
      await page.evaluate(() => (window as ProbeWindow).__pdfEncode!.deliver('retry'));
      const resumed = await download(page, `pending_p2.${target}`);
      await expect(status).toContainText('0 ready · 0 processing · 3 completed · 0 failed');
      const finished = await snapshot(); evidence.finished = finished;
      expect(finished.canvases.find((canvas) => canvas.id === owned.id)).toEqual(stopped.canvases.find((canvas) => canvas.id === owned.id));
      const retryCanvas = retryHeld.canvases.find((canvas) => canvas.id === retryHeld.slots[1].canvasId)!;
      expect(finished.canvases.find((canvas) => canvas.id === retryCanvas.id)).toEqual({ ...retryCanvas, width: 0, height: 0, writes: [...retryCanvas.writes, 0, 0] });
      expect(finished.traces).toBe(target === 'svg' ? 1 : 0);
      expect(finished.urls.some((url) => url.type === mime)).toBe(true);
      expect(await download(page, 'kept.png')).toEqual(kept);
      expect(await download(page, `control_p2.${target}`)).toEqual(control);
      if (target === 'png') expect(resumed.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
      if (target === 'jpg') expect(resumed.subarray(0, 3).toString('hex')).toBe('ffd8ff');
      if (target === 'webp') { expect(resumed.toString('ascii', 0, 4)).toBe('RIFF'); expect(resumed.toString('ascii', 8, 12)).toBe('WEBP'); }
      if (target === 'svg') {
        const structure = await svgStructure(page, resumed);
        expect(structure).toEqual(evidence.controlSvg); evidence.resumedSvg = structure;
      }
      const resumedPixels = await pixels(page, resumed, mime); expectPixels(resumedPixels, false, tolerance);
      expect(resumedPixels).toEqual(controlPixels); evidence.pixels = { control: controlPixels, resumed: resumedPixels };
      expect(errors).toEqual([]);
    } finally {
      await page.evaluate(() => (window as ProbeWindow).__pdfEncode?.restore()).catch(() => {});
      await testInfo.attach('pdf-encode-callbacks', { body: JSON.stringify(evidence, null, 2), contentType: 'application/json' });
    }
  });
}
