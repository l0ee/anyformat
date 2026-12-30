import { test, expect, type Page } from '@playwright/test';
import { PDFDocument } from 'pdf-lib';
import JSZip from 'jszip';

async function photo(page: Page, name = 'sample.png') {
  const data = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 400;
    canvas.height = 300;
    const ctx = canvas.getContext('2d')!;
    ctx.fillStyle = 'white';
    ctx.fillRect(0, 0, 400, 300);
    ctx.fillStyle = 'red';
    ctx.beginPath();
    ctx.arc(140, 130, 85, 0, Math.PI * 2);
    ctx.fill();
    return canvas.toDataURL().split(',')[1];
  });
  return { name, mimeType: 'image/png', buffer: Buffer.from(data, 'base64') };
}

async function download(page: Page, name: string) {
  const pending = page.waitForEvent('download');
  await page.getByRole('button', { name, exact: true }).click();
  const stream = await (await pending).createReadStream();
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

test.beforeEach(async ({ page }) => {
  page.on('pageerror', error => { throw error; });
  await page.goto('/');
});

test('live comparison, target size, editing and saved output format', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 780 });
  const input = page.locator('input[type=file]');
  await input.setInputFiles(await photo(page));
  await page.getByText('Image settings', { exact: true }).click();
  await page.getByRole('combobox', { name: 'Compression', exact: true }).selectOption('target');
  await page.getByLabel('Maximum size').fill('5');
  await page.getByText('Edit image & remove background').click();
  await page.getByLabel('Rotate clockwise').selectOption('90');
  await page.getByLabel('Flip horizontally').check();
  await page.getByLabel('Text watermark').fill('Example');
  await page.getByLabel('Compare live with original').check();
  await expect(page.getByAltText('Live export preview')).toBeVisible({ timeout: 12000 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.getByText('Saved presets').click();
  await page.getByLabel('Preset name').fill('Small');
  await page.getByRole('button', { name: 'Save preset', exact: true }).click();
  await page.getByRole('button', { name: 'Convert all files' }).click();
  const jpg = await download(page, 'Download sample.jpg');
  expect(jpg.length).toBeLessThanOrEqual(5000);
  expect(jpg.readUInt16BE()).toBe(0xffd8);
  await expect(page.getByText(/Output: 300 × 400/)).toBeVisible();
  await page.reload();
  await input.setInputFiles(await photo(page));
  await page.getByLabel('Output for sample.png').selectOption('webp');
  await page.getByText('Image settings', { exact: true }).click();
  await page.getByText('Saved presets').click();
  await page.getByRole('button', { name: /Use Small/ }).click();
  await expect(page.getByLabel('Output for sample.png')).toHaveValue('jpg');
  await expect(page.getByLabel('Maximum size')).toHaveValue('5');
  await page.getByLabel('Maximum size').fill('0.1');
  await page.getByRole('button', { name: 'Convert all files' }).click();
  await expect(page.getByText(/Failed: Even the lowest quality/)).toBeVisible();
});

test('HEIC to AVIF and back to PNG after an offline reload', async ({ page, context }) => {
  await page.waitForFunction(() => !!navigator.serviceWorker.controller, null, { timeout: 15000 });
  await context.setOffline(true);
  await page.reload();
  const input = page.locator('input[type=file]');
  await input.setInputFiles('tests/fixtures/red.heic');
  await page.getByLabel('Output for red.heic').selectOption('avif');
  await page.getByRole('button', { name: 'Convert all files' }).click();
  const avif = await download(page, 'Download red.avif');
  expect(avif.toString('ascii', 4, 12)).toBe('ftypavif');
  await page.getByRole('button', { name: 'Convert another file' }).click();
  await input.setInputFiles({ name: 'new.avif', mimeType: 'image/avif', buffer: avif });
  await page.getByRole('button', { name: 'Convert all files' }).click();
  const png = await download(page, 'Download new.png');
  expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([96, 64]);
});

test('local foreground model produces a transparent PNG after an offline reload', async ({ page, context }) => {
  await page.waitForFunction(() => !!navigator.serviceWorker.controller, null, { timeout: 15000 });
  await context.setOffline(true);
  await page.reload();
  await page.locator('input[type=file]').setInputFiles(await photo(page));
  await page.getByLabel('Output for sample.png').selectOption('png');
  await page.getByText('Image settings', { exact: true }).click();
  await page.getByText('Edit image & remove background').click();
  await page.getByLabel('Remove background', { exact: true }).check();
  await page.getByLabel('Center crop').selectOption('square');
  await page.getByRole('button', { name: 'Convert all files' }).click();
  const png = await download(page, 'Download sample.png');
  expect(png.readUInt32BE(16)).toBe(300);
  const alpha = await page.evaluate(async base64 => {
    const img = new Image();
    img.src = 'data:image/png;base64,' + base64;
    await img.decode();
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 300;
    const ctx = canvas.getContext('2d')!;
    ctx.drawImage(img, 0, 0);
    return [ctx.getImageData(0, 0, 1, 1).data[3], ctx.getImageData(90, 130, 1, 1).data[3]];
  }, png.toString('base64'));
  expect(alpha[0]).toBeLessThan(100);
  expect(alpha[1]).toBeGreaterThan(150);
});

test('renames completed and pending items, merges images and extracts PDF pages', async ({ page }) => {
  const input = page.locator('input[type=file]');
  await input.setInputFiles(await photo(page));
  await page.getByRole('button', { name: 'Convert all files' }).click();
  await expect(page.getByRole('button', { name: 'Download sample.jpg' })).toBeVisible();
  await input.setInputFiles(await photo(page, 'two.png'));
  await page.getByText('Rename batch outputs').click();
  await page.getByLabel('Filename prefix').fill('Trip');
  await page.getByRole('button', { name: 'Apply names' }).click();
  await page.getByRole('button', { name: 'Convert remaining (1)' }).click();
  for (const name of ['Trip-001.jpg', 'Trip-002.jpg']) {
    expect((await download(page, 'Download ' + name)).readUInt16BE()).toBe(0xffd8);
  }
  const pdf = await download(page, 'Merge images into one PDF');
  expect((await PDFDocument.load(pdf)).getPageCount()).toBe(2);
  await page.reload();
  await input.setInputFiles({ name: 'album.pdf', mimeType: 'application/pdf', buffer: pdf });
  const pages = page.getByRole('combobox', { name: 'Pages', exact: true });
  await pages.selectOption('range');
  await page.getByLabel('First page').fill('2');
  const zip = await JSZip.loadAsync(await download(page, 'Export pages to ZIP'));
  expect(Object.keys(zip.files)).toEqual(['album_p2.png']);
  await pages.selectOption('all');
  const all = await JSZip.loadAsync(await download(page, 'Export pages to ZIP'));
  expect(Object.keys(all.files)).toEqual(['album_p1.png', 'album_p2.png']);
});

test('typing a fractional MB limit preserves leading zeros and applies shared edits to PNG', async ({ page }) => {
  await page.locator('input[type=file]').setInputFiles([await photo(page), await photo(page, 'copy.png')]);
  await page.getByLabel('Output for copy.png').selectOption('png');
  const rows = page.locator('.queue-row');
  const jpg = rows.first();
  const png = rows.last();
  await jpg.getByText('Image settings', { exact: true }).click();
  await jpg.getByRole('combobox', { name: 'Compression', exact: true }).selectOption('target');
  const size = jpg.getByLabel('Maximum size');
  const unit = jpg.getByLabel('Size unit');
  await unit.selectOption('1000000');
  await size.fill('');
  await size.pressSequentially('0');
  await expect(page.getByRole('button', { name: 'Convert all files' })).toBeDisabled();
  await size.pressSequentially('.05');
  await expect(size).toHaveValue('0.05');
  await unit.selectOption('1000');
  await expect(size).toHaveValue('50');
  await jpg.getByLabel('Width (px)').fill('80');
  await jpg.getByRole('button', { name: 'Apply to compatible files' }).click();
  await png.getByText('Image settings', { exact: true }).click();
  await expect(png.getByLabel('Width (px)')).toHaveValue('80');
  await page.getByRole('button', { name: 'Convert all files' }).click();
  const result = await download(page, 'Download copy.png');
  expect([result.readUInt32BE(16), result.readUInt32BE(20)]).toEqual([80, 60]);
  expect((await download(page, 'Download sample.jpg')).length).toBeLessThanOrEqual(50_000);
});

test('open preset panels reflect saves, replacements and deletions across rows', async ({ page }) => {
  await page.locator('input[type=file]').setInputFiles([await photo(page), await photo(page, 'other.png')]);
  const rows = page.locator('.queue-row');
  const first = rows.first();
  const second = rows.last();
  for (const row of [first, second]) {
    await row.getByText('Image settings', { exact: true }).click();
    await row.getByText('Saved presets').click();
    await row.getByLabel('Preset name').fill('Small');
  }
  await first.getByLabel('Width (px)').fill('100');
  await first.getByRole('button', { name: 'Save preset', exact: true }).click();
  await second.getByLabel('Width (px)').fill('50');
  await second.getByRole('button', { name: 'Update preset', exact: true }).click();
  await first.getByRole('button', { name: /Use Small/ }).click();
  await expect(first.getByLabel('Width (px)')).toHaveValue('50');
  await first.getByRole('button', { name: 'Delete Small' }).click();
  await expect(second.getByRole('button', { name: /Use Small/ })).toHaveCount(0);
  await expect(second.getByRole('button', { name: 'Save preset', exact: true })).toBeVisible();
});

test('PDF preview uses the renamed download and the last file can restore its original name', async ({ page }) => {
  await page.locator('input[type=file]').setInputFiles([await photo(page), await photo(page, 'other.png')]);
  await page.getByLabel('Convert all to').selectOption('pdf');
  await page.getByText('Rename batch outputs').click();
  await page.getByLabel('Filename prefix').fill('Trip');
  await page.getByRole('button', { name: 'Apply names' }).click();
  await page.getByRole('button', { name: 'Convert all files' }).click();
  await expect(page.getByRole('button', { name: 'Download Trip-002.pdf' })).toBeVisible();
  await page.locator('.queue-row').last().getByRole('button', { name: 'Preview', exact: true }).click();
  const pending = page.waitForEvent('download');
  await page.getByRole('link', { name: 'download Trip-002.pdf', exact: true }).click();
  expect((await pending).suggestedFilename()).toBe('Trip-002.pdf');
  await page.getByRole('button', { name: 'Remove sample.png' }).click();
  await expect(page.getByRole('button', { name: 'Download Trip-002.pdf' })).toBeVisible();
  await page.getByRole('button', { name: 'Restore original names' }).click();
  await expect(page.getByRole('button', { name: 'Download other.pdf' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'download other.pdf' })).toHaveAttribute('download', 'other.pdf');
});

test('skipping a stalled HEIC import lets the next file through', async ({ page }) => {
  await page.evaluate(() => {
    // Hold only the HEIC bitmap callback, leaving regular image imports alone.
    window.createImageBitmap = () => new Promise<ImageBitmap>(() => {});
  });
  const input = page.locator('input[type=file]');
  await input.setInputFiles('tests/fixtures/red.heic');
  await expect(page.getByText('Preparing red.heic locally…')).toBeVisible();
  await input.setInputFiles(await photo(page));
  await page.getByRole('button', { name: 'Skip image' }).click();
  await expect(page.getByLabel('Output for sample.png')).toBeVisible();
  await expect(page.getByLabel('Output for red.heic')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Skip image' })).toHaveCount(0);
});

test('AVIF comparison can be edited and exported using one local encoder', async ({ page }) => {
  const encoders = await page.evaluateHandle(() => {
    const counter = { value: 0 };
    window.Worker = class extends Worker {
      constructor(url: string | URL, options?: WorkerOptions) {
        super(url, options);
        if (String(url).includes('avifWorker')) counter.value++;
      }
    };
    return counter;
  });
  await page.locator('input[type=file]').setInputFiles(await photo(page));
  await page.getByLabel('Output for sample.png').selectOption('avif');
  await page.getByText('Image settings', { exact: true }).click();
  await page.getByRole('combobox', { name: 'Compression', exact: true }).selectOption('target');
  await page.getByLabel('Maximum size').fill('8');
  await page.getByLabel('Compare live with original').check();
  const preview = page.getByAltText('Live export preview');
  await expect.poll(() => preview.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(400);
  await page.getByLabel('Width (px)').fill('100');
  await expect.poll(() => preview.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(100);
  await page.getByRole('button', { name: 'Convert all files' }).click();
  const avif = await download(page, 'Download sample.avif');
  expect(avif.length).toBeLessThanOrEqual(8_000);
  expect(avif.toString('ascii', 4, 12)).toBe('ftypavif');
  expect(await encoders.evaluate(counter => counter.value)).toBe(1);
});

test('image settings fit inside the row on small screens and when the grid gains a second column', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 660 });
  await page.locator('input[type=file]').setInputFiles(await photo(page));
  await page.getByText('Image settings', { exact: true }).click();
  await page.getByRole('combobox', { name: 'Compression', exact: true }).selectOption('target');
  await page.getByText('Edit image & remove background').click();
  await page.getByText('Saved presets').click();
  await page.getByLabel('Preset name').fill('Summer');
  const settings = page.locator('.image-export-settings');
  for (const width of [320, 375, 640, 1280]) {
    await page.setViewportSize({ width, height: 750 });
    await page.getByLabel('Maximum size').focus();
    await page.keyboard.press('Tab');
    await expect(page.getByLabel('Size unit')).toBeFocused();
    const clipped = await settings.evaluate(container => {
      const bounds = container.getBoundingClientRect();
      return [...container.querySelectorAll('input,select,button')].filter(control => {
        const rect = control.getBoundingClientRect();
        return rect.width > 0 && (rect.left < bounds.left - 1 || rect.right > bounds.right + 1);
      }).map(control => control.getAttribute('aria-label') || control.parentElement?.textContent?.trim().slice(0, 32));
    });
    expect(clipped, `controls outside the settings panel at ${width}px`).toEqual([]);
  }
});
