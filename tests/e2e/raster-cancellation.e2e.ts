import { expect, Page, test } from '@playwright/test';

type RasterCallbackProbe = Window & {
  __rasterCallback: { held: boolean; released: boolean; release: () => void };
};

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

for (const pending of ['decode', 'encode'] as const) {
  test(`Stop settles a held raster ${pending} callback, keeps completed output and allows resume`, async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.goto('/');
    const png = await page.evaluate(() => {
      const canvas = document.createElement('canvas');
      canvas.width = 8;
      canvas.height = 6;
      const context = canvas.getContext('2d')!;
      context.fillStyle = '#336699';
      context.fillRect(0, 0, 8, 6);
      return canvas.toDataURL('image/png').split(',')[1];
    });
    const input = page.locator('input[type="file"]');
    await input.setInputFiles({ name: 'completed.png', mimeType: 'image/png', buffer: Buffer.from(png, 'base64') });
    await page.getByLabel('Output for completed.png', { exact: true }).selectOption('webp');
    const convert = page.getByRole('button', { name: 'Convert all files', exact: true });
    await convert.click();
    const completed = await download(page, 'completed.webp');
    expect(completed.toString('ascii', 0, 4)).toBe('RIFF');
    expect(completed.toString('ascii', 8, 12)).toBe('WEBP');

    await input.setInputFiles({ name: 'pending.png', mimeType: 'image/png', buffer: Buffer.from(png, 'base64') });
    await page.getByLabel('Output for pending.png', { exact: true }).selectOption('webp');
    await page.evaluate((phase) => {
      const probe = window as RasterCallbackProbe;
      let deliver: (() => void) | undefined;
      let restore: () => void;
      const state = { held: false, released: false, release: () => {
        if (!deliver) throw new Error('No native raster callback is held');
        restore();
        state.released = true;
        deliver();
      } };
      probe.__rasterCallback = state;
      if (phase === 'decode') {
        const descriptor = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, 'src')!;
        restore = () => Object.defineProperty(HTMLImageElement.prototype, 'src', descriptor);
        Object.defineProperty(HTMLImageElement.prototype, 'src', {
          ...descriptor,
          set(this: HTMLImageElement, value: string) {
            const onload = this.onload;
            if (onload && value.startsWith('blob:')) {
              this.onload = (event) => {
                // Save the actual converter callback, not a revoked blob request.
                deliver = () => onload.call(this, event);
                state.held = true;
              };
            }
            descriptor.set!.call(this, value);
          },
        });
      } else {
        const encode = HTMLCanvasElement.prototype.toBlob;
        restore = () => { HTMLCanvasElement.prototype.toBlob = encode; };
        HTMLCanvasElement.prototype.toBlob = function (callback, type, quality) {
          encode.call(this, (blob) => {
            // Native encoding completes normally; only its application callback waits.
            deliver = () => callback(blob);
            state.held = true;
          }, type, quality);
        };
      }
    }, pending);

    const resume = page.getByRole('button', { name: 'Convert remaining (1)', exact: true });
    await resume.click();
    await page.waitForFunction(() => (window as RasterCallbackProbe).__rasterCallback.held);
    await page.getByRole('button', { name: 'Stop processing', exact: true }).click();
    // These assertions must pass BEFORE the held callback is released.
    await expect(resume).toBeEnabled();
    const status = page.getByRole('status', { name: 'Format conversion status' });
    await expect(status).toContainText('1 ready · 0 processing · 1 completed · 0 failed');
    await expect(page.getByRole('button', { name: 'Download pending.webp', exact: true })).toHaveCount(0);
    expect(await page.evaluate(() => (window as RasterCallbackProbe).__rasterCallback.released)).toBe(false);
    expect(await download(page, 'completed.webp')).toEqual(completed);

    await page.evaluate(async () => {
      (window as RasterCallbackProbe).__rasterCallback.release();
      await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    });
    await expect(status).toContainText('1 ready · 0 processing · 1 completed · 0 failed');
    await expect(page.getByRole('button', { name: 'Download pending.webp', exact: true })).toHaveCount(0);
    await expect(resume).toBeEnabled();

    await resume.click();
    const resumed = await download(page, 'pending.webp');
    const pixels = await page.evaluate(async (base64) => {
      const image = new Image();
      await new Promise<void>((resolve, reject) => {
        image.onload = () => resolve();
        image.onerror = () => reject(new Error('Resumed WebP cannot be decoded'));
        image.src = `data:image/webp;base64,${base64}`;
      });
      const canvas = document.createElement('canvas');
      canvas.width = image.naturalWidth;
      canvas.height = image.naturalHeight;
      const context = canvas.getContext('2d')!;
      context.drawImage(image, 0, 0);
      return { width: canvas.width, height: canvas.height, rgba: [...context.getImageData(4, 3, 1, 1).data] };
    }, resumed.toString('base64'));
    expect(pixels.width).toBe(8);
    expect(pixels.height).toBe(6);
    for (const [index, expected] of [51, 102, 153, 255].entries()) {
      expect(Math.abs(pixels.rgba[index] - expected)).toBeLessThanOrEqual(5);
    }
    await expect(status).toContainText('0 ready · 0 processing · 2 completed · 0 failed');
    expect(await download(page, 'completed.webp')).toEqual(completed);
    expect(errors).toEqual([]);
  });
}
