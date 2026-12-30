import { expect, Page, test } from '@playwright/test';
import { PDFDocument } from 'pdf-lib';

type Phase = 'decode' | 'encode';
interface SlotSnapshot {
  name: string; held: boolean; deliveries: number; url?: string; revoked?: number;
  nativeWidth?: number; nativeHeight?: number; blobType?: string; blobSize?: number;
  canvasWidth?: number; canvasHeight?: number; loadDetached: boolean; errorDetached: boolean;
  srcAttribute?: string | null;
}
type ProbeSnapshot = {
  urls: Array<{ url: string; type: string; revoked: number }>;
  canvases: Array<{ width: number; height: number; draws: number }>;
  slots: SlotSnapshot[];
};
type ProbeWindow = Window & {
  __rasterPdfCallbacks?: {
    arm: (name: string) => void;
    deliver: (name: string, count?: number) => void;
    snapshot: () => ProbeSnapshot;
    restore: () => void;
  };
};

// Lossless WebP fixtures: 18×12 blue/orange and a distinct 12×8 green image.
const webp = {
  pending: Buffer.from('UklGRiwAAABXRUJQVlA4TB8AAAAvEcACAA9wELBjIB8MeP6jBWQCFhv9K/s1iOh/sP4FAA==', 'base64'),
  kept: Buffer.from('UklGRh4AAABXRUJQVlA4TBEAAAAvC8ABAAfQwvb0qf+BiOh/AAA=', 'base64'),
};

function bitmap(kept: boolean) {
  const width = kept ? 12 : 18, height = kept ? 8 : 12;
  const stride = (width * 3 + 3) & ~3;
  const bytes = Buffer.alloc(54 + stride * height);
  bytes.write('BM'); bytes.writeUInt32LE(bytes.length, 2); bytes.writeUInt32LE(54, 10);
  bytes.writeUInt32LE(40, 14); bytes.writeInt32LE(width, 18); bytes.writeInt32LE(height, 22);
  bytes.writeUInt16LE(1, 26); bytes.writeUInt16LE(24, 28); bytes.writeUInt32LE(stride * height, 34);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const color = kept ? [61, 133, 79] : x < width / 2 ? [24, 96, 192] : [224, 128, 32];
    const offset = 54 + (height - 1 - y) * stride + x * 3;
    bytes[offset] = color[2]; bytes[offset + 1] = color[1]; bytes[offset + 2] = color[0];
  }
  return bytes;
}

function installProbe({ phase, mime }: { phase: Phase; mime: string }) {
  const src = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, 'src')!;
  const create = URL.createObjectURL, revoke = URL.revokeObjectURL;
  const createElement = document.createElement;
  const draw = CanvasRenderingContext2D.prototype.drawImage, encode = HTMLCanvasElement.prototype.toBlob;
  const urls = new Map<string, { type: string; revoked: number }>();
  const canvases = new Map<HTMLCanvasElement, { draws: number }>();
  const sources = new WeakMap<HTMLCanvasElement, { image: HTMLImageElement; url: string }>();
  const slots = new Map<string, {
    held: boolean; deliveries: number; image?: HTMLImageElement; canvas?: HTMLCanvasElement; url?: string;
    nativeWidth?: number; nativeHeight?: number; blobType?: string; blobSize?: number; deliver?: () => void;
  }>();
  let armed: string | undefined;
  document.createElement = function (this: Document, ...args: Parameters<Document['createElement']>) {
    const element = Reflect.apply(createElement, this, args);
    if (element instanceof HTMLCanvasElement) canvases.set(element, { draws: 0 });
    return element;
  } as typeof document.createElement;
  URL.createObjectURL = function (blob) {
    const url = create.call(this, blob);
    urls.set(url, { type: blob instanceof Blob ? blob.type : '', revoked: 0 });
    return url;
  };
  URL.revokeObjectURL = function (url) {
    const record = urls.get(url); if (record) record.revoked++;
    return revoke.call(this, url);
  };
  const claim = (image: HTMLImageElement, url: string, canvas?: HTMLCanvasElement) => {
    if (!armed || urls.get(url)?.type !== mime) return;
    const slot = slots.get(armed)!; armed = undefined;
    Object.assign(slot, { image, url, canvas });
    return slot;
  };
  Object.defineProperty(HTMLImageElement.prototype, 'src', {
    ...src,
    set(this: HTMLImageElement, value: string) {
      if (phase === 'decode' && this.onload) {
        const slot = claim(this, value);
        if (slot) {
          const callback = this.onload;
          this.onload = (event) => {
            if (slot.held) return;
            slot.nativeWidth = this.naturalWidth; slot.nativeHeight = this.naturalHeight;
            slot.deliver = () => callback.call(this, event); slot.held = true;
          };
        }
      }
      src.set!.call(this, value);
    },
  });
  CanvasRenderingContext2D.prototype.drawImage = function (image, ...args: number[]) {
    const canvas = canvases.get(this.canvas); if (canvas) canvas.draws++;
    if (image instanceof HTMLImageElement && urls.get(image.src)?.type === mime) {
      sources.set(this.canvas, { image, url: image.src });
    }
    // Preserve all native drawImage overloads without changing their arguments.
    Reflect.apply(draw, this, [image, ...args]);
  };
  HTMLCanvasElement.prototype.toBlob = function (callback, type, quality) {
    const source = sources.get(this);
    const slot = phase === 'encode' && type === 'image/png' && source && claim(source.image, source.url, this);
    if (!slot) return encode.call(this, callback, type, quality);
    slot.nativeWidth = this.width; slot.nativeHeight = this.height;
    encode.call(this, (blob) => {
      if (!blob || blob.type !== 'image/png') throw new Error('Native normalization PNG unavailable');
      slot.blobType = blob.type; slot.blobSize = blob.size;
      slot.deliver = () => callback(blob); slot.held = true;
    }, type, quality);
  };
  (window as ProbeWindow).__rasterPdfCallbacks = {
    arm(name) {
      if (armed || slots.has(name)) throw new Error('Invalid normalization gate arm');
      slots.set(name, { held: false, deliveries: 0 }); armed = name;
    },
    deliver(name, count = 1) {
      const slot = slots.get(name);
      if (!slot?.held || !slot.deliver) throw new Error('Native callback not held');
      for (let i = 0; i < count; i++) { slot.deliver(); slot.deliveries++; }
    },
    snapshot: () => ({
      urls: [...urls].map(([url, record]) => ({ url, ...record })),
      canvases: [...canvases].map(([canvas, record]) => ({ width: canvas.width, height: canvas.height, ...record })),
      slots: [...slots].map(([name, slot]) => ({
        name, held: slot.held, deliveries: slot.deliveries, url: slot.url, revoked: urls.get(slot.url!)?.revoked,
        nativeWidth: slot.nativeWidth, nativeHeight: slot.nativeHeight, blobType: slot.blobType, blobSize: slot.blobSize,
        canvasWidth: slot.canvas?.width, canvasHeight: slot.canvas?.height,
        loadDetached: slot.image?.onload === null, errorDetached: slot.image?.onerror === null,
        srcAttribute: slot.image?.getAttribute('src'),
      })),
    }),
    restore() {
      URL.createObjectURL = create; URL.revokeObjectURL = revoke;
      document.createElement = createElement;
      Object.defineProperty(HTMLImageElement.prototype, 'src', src);
      CanvasRenderingContext2D.prototype.drawImage = draw; HTMLCanvasElement.prototype.toBlob = encode;
    },
  };
}

async function download(page: Page, filename: string) {
  const pending = page.waitForEvent('download');
  await page.getByRole('button', { name: `Download ${filename}`, exact: true }).click();
  const result = await pending;
  expect(result.suggestedFilename()).toBe(filename);
  const stream = await result.createReadStream();
  if (!stream) throw new Error('Download stream unavailable');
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

async function renderedPdf(page: Page, bytes: Buffer, width: number, height: number) {
  const pdf = await PDFDocument.load(bytes);
  expect(pdf.getPageCount()).toBe(1); expect(pdf.getPage(0).getSize()).toEqual({ width, height });
  const renderer = await page.context().newPage();
  try {
    await renderer.goto('/');
    await renderer.locator('input[type="file"]').setInputFiles({ name: 'render.pdf', mimeType: 'application/pdf', buffer: bytes });
    await expect(renderer.getByLabel('PDF page for render.pdf')).toBeEnabled();
    await renderer.getByLabel('Output for render.pdf', { exact: true }).selectOption('png');
    await renderer.getByRole('button', { name: 'Convert all files', exact: true }).click();
    return await pixels(renderer, await download(renderer, 'render.png'), 'image/png');
  } finally { await renderer.close(); }
}

function expectRendered(actual: Awaited<ReturnType<typeof pixels>>, source: Awaited<ReturnType<typeof pixels>>) {
  expect({ width: actual.width, height: actual.height }).toEqual({ width: source.width * 2, height: source.height * 2 });
  source.samples.forEach((color, index) => color.forEach((value, channel) => {
    expect(Math.abs(actual.samples[index][channel] - value)).toBeLessThanOrEqual(2);
  }));
}

for (const format of ['webp', 'bmp'] as const) for (const phase of ['decode', 'encode'] as const) {
  test(`${format} to PDF: Stop settles held native ${phase}, stale callbacks leave a held same-row retry intact`, async ({ page }, testInfo) => {
    const errors: string[] = []; page.on('pageerror', (error) => errors.push(error.message));
    const mime = `image/${format}`, pending = format === 'bmp' ? bitmap(false) : webp.pending;
    const keptInput = format === 'bmp' ? bitmap(true) : webp.kept;
    if (format === 'webp') {
      expect(pending.toString('ascii', 0, 4)).toBe('RIFF'); expect(pending.toString('ascii', 8, 12)).toBe('WEBP');
    } else expect(pending.toString('ascii', 0, 2)).toBe('BM');
    const evidence: Record<string, unknown> = {};
    const snapshot = () => page.evaluate(() => (window as ProbeWindow).__rasterPdfCallbacks!.snapshot());
    try {
      await page.goto('/');
      const source = await pixels(page, pending, mime), keptSource = await pixels(page, keptInput, mime);
      expect({ width: source.width, height: source.height }).toEqual({ width: 18, height: 12 });
      expect(source.samples[0]).not.toEqual(keptSource.samples[0]);
      const add = async (name: string, buffer: Buffer) => {
        await page.locator('input[type="file"]').setInputFiles({ name: `${name}.${format}`, mimeType: mime, buffer });
        await page.getByLabel(`Output for ${name}.${format}`, { exact: true }).selectOption('pdf');
      };
      const convert = page.getByRole('button', { name: 'Convert all files', exact: true });
      await add('kept', keptInput); await add('control', pending); await convert.click();
      const kept = await download(page, 'kept.pdf'), control = await download(page, 'control.pdf');
      const controlPixels = await renderedPdf(page, control, 18, 12);
      expectRendered(controlPixels, source);
      expectRendered(await renderedPdf(page, kept, 12, 8), keptSource);
      await add('pending', pending);
      // Only conversion-owned URLs created after intake can be claimed. Encoding
      // additionally requires a PNG canvas drawn from that exact MIME/source URL.
      await page.evaluate(installProbe, { phase, mime });
      await page.evaluate(() => (window as ProbeWindow).__rasterPdfCallbacks!.arm('old'));
      const resume = page.getByRole('button', { name: 'Convert remaining (1)', exact: true });
      await resume.click();
      await page.waitForFunction(() => (window as ProbeWindow).__rasterPdfCallbacks!.snapshot().slots[0]?.held);
      const held = await snapshot(); evidence.held = held;
      expect(held.slots[0]).toMatchObject({ nativeWidth: 18, nativeHeight: 12, revoked: 0, deliveries: 0 });
      if (phase === 'encode') {
        expect(held.slots[0].blobType).toBe('image/png'); expect(held.slots[0].blobSize).toBeGreaterThan(0);
      }
      expect(held.canvases).toEqual(phase === 'encode' ? [{ width: 18, height: 12, draws: 1 }] : []);
      await page.getByRole('button', { name: 'Stop processing', exact: true }).click();
      const status = page.getByRole('status', { name: 'Format conversion status' });
      await expect(resume).toBeEnabled();
      await expect(status).toContainText('1 ready · 0 processing · 2 completed · 0 failed');
      await expect(page.getByRole('button', { name: 'Download pending.pdf', exact: true })).toHaveCount(0);
      const stopped = await snapshot(); evidence.stoppedBeforeRelease = stopped;
      expect(stopped.slots[0]).toMatchObject({ deliveries: 0, revoked: 1, loadDetached: true, errorDetached: true, srcAttribute: null });
      if (phase === 'encode') expect(stopped.slots[0]).toMatchObject({ canvasWidth: 0, canvasHeight: 0 });
      expect(stopped.canvases).toEqual(phase === 'encode' ? [{ width: 0, height: 0, draws: 1 }] : []);
      expect(stopped.urls).toEqual(held.urls.map((url) => ({ ...url, revoked: 1 })));
      expect(await download(page, 'kept.pdf')).toEqual(kept);
      expect(await download(page, 'control.pdf')).toEqual(control);

      await page.evaluate(() => (window as ProbeWindow).__rasterPdfCallbacks!.arm('retry')); await resume.click();
      await page.waitForFunction(() => (window as ProbeWindow).__rasterPdfCallbacks!.snapshot().slots[1]?.held);
      const retryHeld = await snapshot(); evidence.retryHeld = retryHeld;
      await page.evaluate(async () => {
        (window as ProbeWindow).__rasterPdfCallbacks!.deliver('old', 2);
        await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
      });
      await expect(status).toContainText('0 ready · 1 processing · 2 completed · 0 failed');
      await expect(page.getByRole('button', { name: 'Download pending.pdf', exact: true })).toHaveCount(0);
      const afterOld = await snapshot(); evidence.oldDuringRetry = afterOld;
      // Downloads may revoke their own short-lived URLs while retry is held;
      // no callback may create another URL or allocate/draw a canvas.
      expect(afterOld.urls.map(({ url, type }) => ({ url, type }))).toEqual(retryHeld.urls.map(({ url, type }) => ({ url, type })));
      expect(afterOld.canvases).toEqual(retryHeld.canvases);
      expect(afterOld.slots[0]).toEqual({ ...retryHeld.slots[0], deliveries: 2 });
      expect(afterOld.slots[1]).toEqual(retryHeld.slots[1]);
      expect(afterOld.slots[1]).toMatchObject({ held: true, deliveries: 0, revoked: 0, loadDetached: false, errorDetached: false });
      expect(afterOld.slots[1].url).not.toBe(afterOld.slots[0].url);
      if (phase === 'encode') expect(afterOld.slots[1]).toMatchObject({ canvasWidth: 18, canvasHeight: 12 });
      expect(await download(page, 'kept.pdf')).toEqual(kept);
      await page.evaluate(() => (window as ProbeWindow).__rasterPdfCallbacks!.deliver('retry'));
      const resumed = await download(page, 'pending.pdf');
      await expect(status).toContainText('0 ready · 0 processing · 3 completed · 0 failed');
      const finished = await snapshot(); evidence.finished = finished;
      expect(finished.slots[1]).toMatchObject({ deliveries: 1, revoked: 1, loadDetached: true, errorDetached: true, srcAttribute: null });
      if (phase === 'encode') expect(finished.slots[1]).toMatchObject({ canvasWidth: 0, canvasHeight: 0 });
      expect(finished.canvases).toEqual(Array.from({ length: phase === 'encode' ? 2 : 1 }, () => ({ width: 0, height: 0, draws: 1 })));
      expect(await download(page, 'kept.pdf')).toEqual(kept);
      const resumedPixels = await renderedPdf(page, resumed, 18, 12);
      expectRendered(resumedPixels, source); expect(resumedPixels).toEqual(controlPixels);
      evidence.pixels = { source, control: controlPixels, resumed: resumedPixels };
      expect(errors).toEqual([]);
    } finally {
      await page.evaluate(() => (window as ProbeWindow).__rasterPdfCallbacks?.restore()).catch(() => {});
      await testInfo.attach('normalization-callbacks', { body: JSON.stringify(evidence, null, 2), contentType: 'application/json' });
    }
  });
}
