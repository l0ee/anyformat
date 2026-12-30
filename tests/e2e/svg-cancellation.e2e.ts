import { expect, Page, test } from '@playwright/test';
import { PDFDocument } from 'pdf-lib';

type SvgCallbackProbe = Window & {
  __svgCallbacks: { held: number; release: (index: number) => void; restore: () => void };
};

const source = '<svg xmlns="http://www.w3.org/2000/svg" width="13" height="5"><rect width="13" height="5" fill="#1860c0"/><rect x="7" width="6" height="5" fill="#e08020"/></svg>';
const completedSource = '<svg xmlns="http://www.w3.org/2000/svg" width="9" height="7"><rect width="9" height="7" fill="#336699"/></svg>';

async function download(page: Page, filename: string) {
  const pending = page.waitForEvent('download');
  await page.getByRole('button', { name: `Download ${filename}`, exact: true }).click();
  const result = await pending;
  expect(result.suggestedFilename()).toBe(filename);
  const stream = await result.createReadStream();
  if (!stream) throw new Error('Download stream unavailable');
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

async function pixels(page: Page, bytes: Buffer, mime: string) {
  return page.evaluate(async ({ base64, mimeType }) => {
    const image = new Image();
    image.src = `data:${mimeType};base64,${base64}`;
    await image.decode();
    const canvas = document.createElement('canvas');
    canvas.width = image.naturalWidth; canvas.height = image.naturalHeight;
    const context = canvas.getContext('2d')!;
    context.drawImage(image, 0, 0);
    return {
      width: canvas.width, height: canvas.height,
      samples: [0.25, 0.8].map((x) => [...context.getImageData(Math.floor(x * canvas.width), Math.floor(canvas.height / 2), 1, 1).data]),
    };
  }, { base64: bytes.toString('base64'), mimeType: mime });
}

function expectSourcePixels(actual: Awaited<ReturnType<typeof pixels>>, width = 26, height = 10, tolerance = 0) {
  expect({ width: actual.width, height: actual.height }).toEqual({ width, height });
  [[24, 96, 192, 255], [224, 128, 32, 255]].forEach((color, index) => color.forEach((value, channel) => {
    expect(Math.abs(actual.samples[index][channel] - value)).toBeLessThanOrEqual(tolerance);
  }));
}

async function addSvg(page: Page, name: string, content: string, target: string) {
  await page.locator('input[type="file"]').setInputFiles({ name, mimeType: 'image/svg+xml', buffer: Buffer.from(content) });
  await page.getByLabel(`Output for ${name}`, { exact: true }).selectOption(target);
}

for (const target of ['png', 'pdf'] as const) {
  for (const phase of ['decode', 'encode'] as const) {
    test(`SVG to ${target}: Stop settles held native ${phase} and stale callbacks cannot affect the same-row retry`, async ({ page }) => {
      const errors: string[] = [];
      page.on('pageerror', (error) => errors.push(error.message));
      await page.goto('/');
      const convert = page.getByRole('button', { name: 'Convert all files', exact: true });
      await addSvg(page, 'completed.svg', completedSource, 'png');
      await addSvg(page, 'control.svg', source, target);
      await convert.click();
      const completed = await download(page, 'completed.png');
      const completedPixels = await pixels(page, completed, 'image/png');
      expect(completedPixels).toEqual({ width: 18, height: 14, samples: [[51, 102, 153, 255], [51, 102, 153, 255]] });
      const control = await download(page, `control.${target}`);
      await addSvg(page, 'pending.svg', source, target);
      await page.evaluate((pending) => {
        const deliveries: Array<() => void> = [];
        const state = { held: 0, release: (index: number) => {
          if (!deliveries[index]) throw new Error('No native SVG callback is held');
          deliveries[index]();
        }, restore: () => {} };
        (window as SvgCallbackProbe).__svgCallbacks = state;
        if (pending === 'decode') {
          const descriptor = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, 'src')!;
          state.restore = () => Object.defineProperty(HTMLImageElement.prototype, 'src', descriptor);
          Object.defineProperty(HTMLImageElement.prototype, 'src', {
            ...descriptor,
            set(this: HTMLImageElement, value: string) {
              const onload = this.onload;
              if (onload && value.startsWith('blob:')) {
                this.onload = (event) => {
                  // Hold the actual native onload delivery, not a revoked request.
                  deliveries.push(() => onload.call(this, event));
                  state.held = deliveries.length;
                };
              }
              descriptor.set!.call(this, value);
            },
          });
        } else {
          const encode = HTMLCanvasElement.prototype.toBlob;
          state.restore = () => { HTMLCanvasElement.prototype.toBlob = encode; };
          HTMLCanvasElement.prototype.toBlob = function (callback, type, quality) {
            encode.call(this, (blob) => {
              if (!blob) throw new Error('Native SVG encoding failed');
              deliveries.push(() => callback(blob));
              state.held = deliveries.length;
            }, type, quality);
          };
        }
      }, phase);
      const resume = page.getByRole('button', { name: 'Convert remaining (1)', exact: true });
      await resume.click();
      await page.waitForFunction(() => (window as SvgCallbackProbe).__svgCallbacks.held === 1);
      await page.getByRole('button', { name: 'Stop processing', exact: true }).click();
      const status = page.getByRole('status', { name: 'Format conversion status' });
      // Neither application callback has been released yet.
      await expect(resume).toBeEnabled();
      await expect(status).toContainText('1 ready · 0 processing · 2 completed · 0 failed');
      await expect(page.getByRole('button', { name: `Download pending.${target}`, exact: true })).toHaveCount(0);
      expect(await download(page, 'completed.png')).toEqual(completed);
      expect(await download(page, `control.${target}`)).toEqual(control);

      await resume.click();
      await page.waitForFunction(() => (window as SvgCallbackProbe).__svgCallbacks.held === 2);
      await page.evaluate(async () => {
        const callbacks = (window as SvgCallbackProbe).__svgCallbacks;
        callbacks.release(0); callbacks.release(0);
        await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
      });
      await expect(status).toContainText('0 ready · 1 processing · 2 completed · 0 failed');
      await expect(page.getByRole('button', { name: `Download pending.${target}`, exact: true })).toHaveCount(0);
      await page.evaluate(() => {
        const callbacks = (window as SvgCallbackProbe).__svgCallbacks;
        callbacks.restore(); callbacks.release(1);
      });
      const resumed = await download(page, `pending.${target}`);
      await expect(status).toContainText('0 ready · 0 processing · 3 completed · 0 failed');
      expect(await download(page, 'completed.png')).toEqual(completed);
      if (target === 'png') {
        expect(resumed).toEqual(control);
        expectSourcePixels(await pixels(page, resumed, 'image/png'));
      } else {
        for (const pdfBytes of [control, resumed]) {
          const pdf = await PDFDocument.load(pdfBytes);
          expect(pdf.getPageCount()).toBe(1);
          expect(pdf.getPage(0).getSize()).toEqual({ width: 26, height: 10 });
        }
        // Render both actual downloads through the production PDF-to-PNG path.
        await page.getByRole('button', { name: 'Clear all files from the format conversion queue', exact: true }).click();
        await page.locator('input[type="file"]').setInputFiles([
          { name: 'ordinary.pdf', mimeType: 'application/pdf', buffer: control },
          { name: 'resumed.pdf', mimeType: 'application/pdf', buffer: resumed },
        ]);
        for (const name of ['ordinary.pdf', 'resumed.pdf']) {
          await expect(page.getByLabel(`PDF page for ${name}`)).toBeEnabled();
          await page.getByLabel(`Output for ${name}`).selectOption('png');
        }
        await convert.click();
        const ordinaryPixels = await pixels(page, await download(page, 'ordinary.png'), 'image/png');
        const resumedPixels = await pixels(page, await download(page, 'resumed.png'), 'image/png');
        expectSourcePixels(ordinaryPixels, 52, 20);
        expectSourcePixels(resumedPixels, 52, 20);
        expect(resumedPixels).toEqual(ordinaryPixels);
      }
      expect(errors).toEqual([]);
    });
  }
}

for (const target of ['jpg', 'webp'] as const) {
  test(`ordinary SVG to ${target} keeps native output dimensions, MIME and colors`, async ({ page }) => {
    await page.goto('/');
    await addSvg(page, 'ordinary.svg', source, target);
    await page.getByRole('button', { name: 'Convert all files', exact: true }).click();
    const bytes = await download(page, `ordinary.${target}`);
    if (target === 'jpg') expect(bytes.subarray(0, 3)).toEqual(Buffer.from([0xff, 0xd8, 0xff]));
    else {
      expect(bytes.toString('ascii', 0, 4)).toBe('RIFF');
      expect(bytes.toString('ascii', 8, 12)).toBe('WEBP');
    }
    expectSourcePixels(await pixels(page, bytes, target === 'jpg' ? 'image/jpeg' : 'image/webp'), 26, 10, 15);
  });
}
