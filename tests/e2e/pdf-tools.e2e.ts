import { expect, test, type Page } from '@playwright/test';
import { PDFDocument, rgb } from 'pdf-lib';
import JSZip from 'jszip';

async function addDocument(page: Page, count: number) {
  const document = await PDFDocument.create();
  for (let i = 1; i <= count; i++) {
    const sheet = document.addPage([80 + i, 60]);
    sheet.drawRectangle({ x: i, y: 4, width: 30, height: 40, color: rgb(0, 0.5, 1) });
  }
  await page.locator('input[type=file]').setInputFiles({
    name: 'pages.pdf', mimeType: 'application/pdf', buffer: Buffer.from(await document.save()),
  });
  const start = page.getByRole('button', { name: 'Export pages to ZIP' });
  await expect(start).toBeEnabled();
  return start;
}

test.beforeEach(async ({ page }) => {
  page.on('pageerror', error => { throw error; });
  await page.goto('/');
});

test('a multipage export reads the document once and renders each selected page in order', async ({ page }) => {
  const start = await addDocument(page, 12);
  const reads = await page.evaluateHandle(() => {
    const original = File.prototype.arrayBuffer;
    const counter = { value: 0 };
    File.prototype.arrayBuffer = function () {
      if (this.name === 'pages.pdf') counter.value++;
      return original.call(this);
    };
    return counter;
  });
  const pending = page.waitForEvent('download');
  await start.click();
  const download = await pending;
  expect(download.suggestedFilename()).toBe('pages_pages.zip');
  expect(await reads.evaluate(counter => counter.value)).toBe(1);
  const stream = await download.createReadStream();
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  const archive = await JSZip.loadAsync(Buffer.concat(chunks));
  const names = Array.from({ length: 12 }, (_, index) => `pages_p${index + 1}.png`);
  expect(Object.keys(archive.files)).toEqual(names);
  for (const [index, name] of names.entries()) {
    const png = await archive.files[name].async('nodebuffer');
    expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([2 * (81 + index), 120]);
  }
});

test('PDF export survives workspace changes and blocks competing work until cancellation', async ({ page }) => {
  const start = await addDocument(page, 2);
  const downloads: string[] = [];
  page.on('download', result => downloads.push(result.suggestedFilename()));
  const gate = await page.evaluateHandle(() => {
    const original = HTMLCanvasElement.prototype.toBlob;
    const state = { release: null as (() => void) | null };
    HTMLCanvasElement.prototype.toBlob = function (callback, type, quality) {
      HTMLCanvasElement.prototype.toBlob = original;
      original.call(this, blob => { state.release = () => callback(blob); }, type, quality);
    };
    return state;
  });
  await start.click();
  await expect.poll(() => gate.evaluate(state => !!state.release)).toBe(true);
  const convert = page.getByRole('button', { name: 'Convert all files' });
  const remove = page.getByRole('button', { name: /Remove pages.pdf/ });
  await expect(convert).toBeDisabled();
  await expect(remove).toBeDisabled();
  await page.keyboard.press('Control+Enter');
  await expect(page.getByRole('status', { name: 'Format conversion status' })).toContainText('Ready to convert');
  await page.getByRole('button', { name: 'Create SVG', exact: true }).click();
  await page.getByRole('button', { name: 'Convert files', exact: true }).click();
  await page.getByRole('button', { name: 'Cancel export' }).click();
  await expect(page.getByText('Export cancelled.')).toBeVisible();
  await expect(convert).toBeEnabled();
  await expect(remove).toBeEnabled();
  await gate.evaluate(state => state.release!());
  await convert.click();
  await expect(page.getByRole('button', { name: 'Download pages.png' })).toBeVisible();
  expect(downloads).toEqual([]);
});
