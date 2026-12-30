import { expect, test, type Download, type Locator, type Page } from '@playwright/test';
import JSZip from 'jszip';

// Route interception must see the JSZip module before the offline cache does.
test.use({ serviceWorkers: 'block' });

type ZipProbe = Window & {
  __zipJobs: { resolve: () => void; reject: () => void }[];
};

async function holdZipGeneration(page: Page) {
  // Wrap only the production JSZip module; archive generation itself remains real.
  await page.route(/\/vendor-jszip-[^/]+\.js$/, async (route) => {
    const response = await route.fetch();
    const source = await response.text();
    const binding = source.match(/export\{(\w+) as t\};?\s*$/)?.[1];
    if (!binding) throw new Error('JSZip production module export not found');
    await route.fulfill({ response, body: `${source}
      const Zip = ${binding}();
      const generate = Zip.prototype.generateAsync;
      window.__zipJobs = [];
      Zip.prototype.generateAsync = function (...args) {
        return new Promise((resolve, reject) => {
          window.__zipJobs.push({
            resolve: () => generate.apply(this, args).then(resolve, reject),
            reject: () => reject(new Error('ZIP generation failed in test')),
          });
        });
      };
    ` });
  });
}

async function invokeTwiceInSameTick(button: Locator) {
  await button.evaluate((element) => {
    // Invoke the real App callback twice, bypassing the disabled DOM control.
    // Both calls use the same render's closure before React can commit state.
    const key = Object.keys(element).find((name) => name.startsWith('__reactProps$'));
    if (!key) throw new Error('React button props not found');
    const props = (element as unknown as Record<string, { onClick: () => void }>)[key];
    props.onClick();
    props.onClick();
  });
}

async function readDownload(download: Download) {
  const stream = await download.createReadStream();
  if (!stream) throw new Error('Download stream unavailable');
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

async function prepareQueue(page: Page, mode: 'universal' | 'batch') {
  await holdZipGeneration(page);
  await page.goto('/');
  return addCompletedQueue(page, mode);
}

async function showMode(page: Page, mode: 'universal' | 'batch') {
  await page.getByRole('button', { name: mode === 'batch' ? 'Create SVG' : 'Convert files', exact: true }).click();
  if (mode === 'batch' && await page.getByRole('button', { name: 'Work on one image', exact: true }).count() === 0) {
    await page.getByRole('button', { name: 'Work with multiple images', exact: true }).click();
  }
}

async function addCompletedQueue(page: Page, mode: 'universal' | 'batch', prefix = '') {
  await showMode(page, mode);
  await addInputFiles(page, mode, ['first', 'second', 'third'].map((name) => `${prefix}${name}`));
  await page.getByRole('button', { name: mode === 'batch' ? 'Process batch' : 'Convert all files', exact: true }).click();
  const queue = page.getByRole('region', { name: mode === 'batch' ? /^Batch queue/ : /^Format conversion queue/ });
  await expect(queue.getByRole('status').first()).toContainText('3 completed · 0 failed', { timeout: 60_000 });
  return queue;
}

async function addInputFiles(page: Page, mode: 'universal' | 'batch', names: string[]) {
  if (mode === 'batch') {
    const pngs = await page.evaluate(() => {
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = 16;
      const context = canvas.getContext('2d')!;
      return [4, 8, 12].map((width) => {
        context.fillStyle = 'white';
        context.fillRect(0, 0, 16, 16);
        context.fillStyle = 'black';
        context.fillRect(0, 0, width, 16);
        return canvas.toDataURL('image/png').split(',')[1];
      });
    });
    await page.locator('input[type="file"]').setInputFiles(names.map((name, index) => ({
      name: `${name}.png`, mimeType: 'image/png', buffer: Buffer.from(pngs[index], 'base64'),
    })));
  } else {
    await page.locator('input[type="file"]').setInputFiles(names.map((name, index) => ({
      name: `${name}.svg`, mimeType: 'image/svg+xml',
      buffer: Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect width="${4 + index * 4}" height="16" fill="red"/></svg>`),
    })));
  }
}

async function expectJobCount(page: Page, count: number) {
  await page.waitForFunction(() => (window as ZipProbe).__zipJobs?.length > 0);
  await expect.poll(() => page.evaluate(() => (window as ZipProbe).__zipJobs.length)).toBe(count);
}

async function expectPreparing(queue: Locator) {
  const button = queue.getByRole('button', { name: 'Preparing ZIP…', exact: true });
  await expect(button).toBeVisible();
  await expect(button).toHaveText('Preparing ZIP…');
  await expect(button).toBeDisabled();
  await expect(button).toHaveAttribute('aria-busy', 'true');
  const status = queue.getByRole('status', { name: 'ZIP export status' });
  await expect(status).toBeVisible();
  await expect(status).toHaveText('Preparing ZIP from the completed files selected when export started. Queue changes will not affect this archive.');
}

async function resolveJob(page: Page, index: number, filename: string, expectedContents?: Map<string, Buffer>) {
  const pending = page.waitForEvent('download');
  await page.evaluate((job) => (window as ZipProbe).__zipJobs[job].resolve(), index);
  const download = await pending;
  expect(download.suggestedFilename()).toBe(filename);
  const zip = await JSZip.loadAsync(await readDownload(download));
  if (expectedContents) {
    expect(Object.keys(zip.files)).toEqual([...expectedContents.keys()]);
    for (const [name, content] of expectedContents) {
      expect(Buffer.from(await zip.file(name)!.async('uint8array'))).toEqual(content);
    }
  } else {
    expect(Object.keys(zip.files)).toHaveLength(3);
    for (const entry of Object.values(zip.files)) expect((await entry.async('uint8array')).length).toBeGreaterThan(0);
  }
}

async function downloadItem(page: Page, queue: Locator, filename: string) {
  const pending = page.waitForEvent('download');
  await queue.getByRole('button', { name: `Download ${filename}`, exact: true }).click();
  const download = await pending;
  expect(download.suggestedFilename()).toBe(filename);
  return readDownload(download);
}

for (const mode of ['universal', 'batch'] as const) {
  test(`${mode} ZIP export guards same-tick handler calls`, async ({ page }) => {
    const errors: string[] = [];
    const zipDownloads: Download[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    page.on('download', (download) => { if (download.suggestedFilename().endsWith('.zip')) zipDownloads.push(download); });
    const queue = await prepareQueue(page, mode);
    await invokeTwiceInSameTick(queue.getByRole('button', { name: /Export.*ZIP/ }));
    await expectJobCount(page, 1);
    expect(zipDownloads).toHaveLength(0);
    await expectPreparing(queue);
    const filename = mode === 'batch' ? 'vectorized_batch.zip' : 'converted_files.zip';
    await resolveJob(page, 0, filename);
    const button = queue.getByRole('button', { name: /Export.*ZIP/ });
    await expect(button).toBeEnabled();
    await expect(button).toHaveAttribute('aria-busy', 'false');
    await invokeTwiceInSameTick(button);
    await expectJobCount(page, 2);
    await resolveJob(page, 1, filename);
    await expect(button).toBeEnabled();
    expect(zipDownloads).toHaveLength(2);
    expect(errors).toEqual([]);
  });

  test(`${mode} ZIP export shows pending feedback, permits failure retry and retains its snapshot across tabs`, async ({ page }) => {
    const errors: string[] = [];
    const zipDownloads: Download[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    page.on('download', (download) => { if (download.suggestedFilename().endsWith('.zip')) zipDownloads.push(download); });
    const queue = await prepareQueue(page, mode);
    const extension = mode === 'batch' ? 'svg' : 'png';
    const contents = new Map<string, Buffer>();
    for (const name of ['first', 'second', 'third']) {
      contents.set(`${name}.${extension}`, await downloadItem(page, queue, `${name}.${extension}`));
    }
    const button = queue.getByRole('button', { name: /Export.*ZIP/ });
    await button.click();
    await expectJobCount(page, 1);
    await expectPreparing(queue);
    expect(await downloadItem(page, queue, `first.${extension}`)).toEqual(contents.get(`first.${extension}`));
    expect(zipDownloads).toHaveLength(0);
    await page.evaluate(() => (window as ZipProbe).__zipJobs[0].reject());
    await expect(page.getByRole('alert')).toContainText('Failed to export ZIP file');
    await expect(button).toBeEnabled();
    await expect(button).toHaveAttribute('aria-busy', 'false');
    expect(zipDownloads).toHaveLength(0);

    await invokeTwiceInSameTick(button);
    await expectJobCount(page, 2);
    const sourceName = mode === 'batch' ? 'third.png' : 'third.svg';
    await queue.getByRole('button', { name: `Remove ${sourceName} from ${mode === 'batch' ? 'batch' : 'conversion'} queue`, exact: true }).click();
    await expect(queue.getByRole('listitem')).toHaveCount(2);
    await addInputFiles(page, mode, ['later']);
    const convert = page.getByRole('button', { name: mode === 'batch' ? 'Process batch' : 'Convert remaining (1)', exact: true });
    await expect(convert).toBeEnabled();
    await convert.click();
    await expect(queue.getByRole('status').first()).toContainText('3 completed · 0 failed', { timeout: 60_000 });
    expect((await downloadItem(page, queue, `later.${extension}`)).length).toBeGreaterThan(0);
    await expectPreparing(queue);
    await invokeTwiceInSameTick(queue.getByRole('button', { name: 'Preparing ZIP…', exact: true }));
    await expectJobCount(page, 2);
    await showMode(page, mode === 'batch' ? 'universal' : 'batch');
    await expect(queue).toHaveCount(0);
    await showMode(page, mode);
    await expectPreparing(queue);
    await expectJobCount(page, 2);
    expect(zipDownloads).toHaveLength(0);
    await resolveJob(page, 1, mode === 'batch' ? 'vectorized_batch.zip' : 'converted_files.zip', contents);
    await expect(button).toBeEnabled();
    await expect(button).toContainText('3');
    await expect(queue.getByRole('listitem')).toHaveCount(3);
    await expect(queue.getByRole('heading', { name: sourceName, exact: true })).toHaveCount(0);
    expect(await downloadItem(page, queue, `first.${extension}`)).toEqual(contents.get(`first.${extension}`));
    expect(zipDownloads).toHaveLength(1);
    expect(errors).toEqual([]);
  });

  test(`${mode} clearing the queue does not cancel or duplicate a pending ZIP snapshot`, async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    const queue = await prepareQueue(page, mode);
    const contents = new Map<string, Buffer>();
    for (const name of ['first', 'second', 'third']) {
      const filename = `${name}.${mode === 'batch' ? 'svg' : 'png'}`;
      contents.set(filename, await downloadItem(page, queue, filename));
    }
    await queue.getByRole('button', { name: /Export.*ZIP/ }).click();
    await expectJobCount(page, 1);
    await queue.getByRole('button', { name: mode === 'batch' ? 'Clear all' : 'Convert more files', exact: true }).click();
    await expect(queue).toHaveCount(0);
    const replacement = await addCompletedQueue(page, mode, 'replacement-');
    await expectPreparing(replacement);
    await invokeTwiceInSameTick(replacement.getByRole('button', { name: 'Preparing ZIP…', exact: true }));
    await expectJobCount(page, 1);
    await resolveJob(page, 0, mode === 'batch' ? 'vectorized_batch.zip' : 'converted_files.zip', contents);
    await expect(replacement.getByRole('button', { name: /Export.*ZIP/ })).toBeEnabled();
    await expect(replacement.getByRole('listitem')).toHaveCount(3);
    await expect(replacement.getByRole('heading', { name: `replacement-first.${mode === 'batch' ? 'png' : 'svg'}`, exact: true })).toBeVisible();
    expect(errors).toEqual([]);
  });
}

test('Universal and Vector Batch own independent ZIP jobs across tab switches', async ({ page }) => {
  const errors: string[] = [];
  const downloads: Download[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('download', (download) => downloads.push(download));
  const universal = await prepareQueue(page, 'universal');
  await universal.getByRole('button', { name: /Export.*ZIP/ }).click();
  await expectJobCount(page, 1);
  const batch = await addCompletedQueue(page, 'batch');
  const batchExport = batch.getByRole('button', { name: /Export.*ZIP/ });
  await expect(batchExport).toBeEnabled();
  await batchExport.click();
  await expectJobCount(page, 2);
  await expectPreparing(batch);
  await showMode(page, 'universal');
  await expectPreparing(universal);
  expect(downloads).toHaveLength(0);
  await resolveJob(page, 0, 'converted_files.zip');
  await expect(universal.getByRole('button', { name: /Export.*ZIP/ })).toBeEnabled();
  await showMode(page, 'batch');
  await expectPreparing(batch);
  await resolveJob(page, 1, 'vectorized_batch.zip');
  await expect(batchExport).toBeEnabled();
  expect(downloads.map((download) => download.suggestedFilename())).toEqual(['converted_files.zip', 'vectorized_batch.zip']);
  expect(errors).toEqual([]);
});
