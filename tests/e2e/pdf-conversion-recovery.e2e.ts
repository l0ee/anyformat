import { expect, test } from '@playwright/test';
import { PDFDocument } from 'pdf-lib';

test('reports a PDF image encoder exception and allows retry', async ({ page }) => {
  await page.goto('/');
  const bitmap = Buffer.alloc(70);
  bitmap.write('BM');
  bitmap.writeUInt32LE(bitmap.length, 2);
  bitmap.writeUInt32LE(54, 10);
  bitmap.writeUInt32LE(40, 14);
  bitmap.writeInt32LE(2, 18);
  bitmap.writeInt32LE(2, 22);
  bitmap.writeUInt16LE(1, 26);
  bitmap.writeUInt16LE(24, 28);
  bitmap.writeUInt32LE(16, 34);
  bitmap.fill(255, 54);
  await page.locator('input[type="file"]').setInputFiles({
    name: 'bitmap.bmp', mimeType: 'image/bmp', buffer: bitmap,
  });
  await page.getByLabel('Output for bitmap.bmp').selectOption('pdf');

  const uncaughtErrors: string[] = [];
  page.on('pageerror', (error) => uncaughtErrors.push(error.message));
  await page.evaluate(() => {
    const encode = HTMLCanvasElement.prototype.toBlob;
    let failed = false;
    HTMLCanvasElement.prototype.toBlob = function (callback, type, quality) {
      if (!failed && type === 'image/png') {
        failed = true;
        throw new DOMException('Image encoding failed', 'InvalidStateError');
      }
      encode.call(this, callback, type, quality);
    };
  });

  await page.getByRole('button', { name: 'Convert all files', exact: true }).click();
  await expect(page.getByRole('status', { name: 'Format conversion status' })).toContainText('Conversion failed');
  await expect(page.getByText('Failed: Image encoding failed', { exact: true })).toBeVisible();
  expect(uncaughtErrors).toEqual([]);

  await page.getByRole('button', { name: 'Convert all files', exact: true }).click();
  const pendingDownload = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Download bitmap.pdf', exact: true }).click();
  const stream = await (await pendingDownload).createReadStream();
  if (!stream) throw new Error('PDF download stream unavailable');
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  const pdf = await PDFDocument.load(Buffer.concat(chunks));
  expect(pdf.getPageCount()).toBe(1);
  expect(pdf.getPage(0).getSize()).toEqual({ width: 2, height: 2 });
});
