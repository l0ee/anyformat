import { expect, test } from '@playwright/test';
import JSZip from 'jszip';

test('sorts the displayed queue in both directions, combines filters and resets without changing exports', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'Convert files', exact: true }).click();
  const png = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 8;
    return canvas.toDataURL().split(',')[1];
  });
  const svgFile = (name: string, padding: number) => ({
    name,
    mimeType: 'image/svg+xml',
    buffer: Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><rect width="8" height="8" fill="red"/><!--${' '.repeat(padding)}--></svg>`),
  });
  const files = [
    svgFile('beta.svg', 600),
    { name: 'alpha.png', mimeType: 'image/png', buffer: Buffer.from(png, 'base64') },
    svgFile('alpha.svg', 400),
    svgFile('zebra.svg', 200),
  ];
  await page.locator('input[type="file"]').setInputFiles(files);
  const queue = page.getByRole('region', { name: 'Format conversion queue (4)' });
  const names = queue.getByRole('listitem').getByRole('heading');
  const insertionOrder = files.map((file) => file.name);
  await expect(names).toHaveText(insertionOrder);
  await page.getByLabel('Convert all to').selectOption('webp');
  await page.getByText('Filter and sort', { exact: true }).click();
  const sort = page.getByLabel('Sort queue');

  await sort.selectOption({ label: 'Name (Z–A)' });
  await expect(sort).toHaveValue('name-desc');
  await expect(names).toHaveText(['zebra.svg', 'beta.svg', 'alpha.svg', 'alpha.png']);
  await sort.selectOption('name');
  await expect(names).toHaveText(['alpha.png', 'alpha.svg', 'beta.svg', 'zebra.svg']);
  await sort.selectOption({ label: 'File size (largest first)' });
  await expect(sort).toHaveValue('size-desc');
  await expect(names).toHaveText(['beta.svg', 'alpha.svg', 'zebra.svg', 'alpha.png']);
  await sort.selectOption('size');
  await expect(names).toHaveText(['alpha.png', 'zebra.svg', 'alpha.svg', 'beta.svg']);
  await sort.selectOption('size-desc');
  await sort.selectOption('status');
  await expect(names).toHaveText(insertionOrder);
  await sort.selectOption('name-desc');
  await sort.selectOption('default');
  await expect(names).toHaveText(insertionOrder);

  await sort.selectOption('name-desc');
  await page.getByLabel('Filter by category').selectOption('vector');
  await page.getByLabel('Filter by status').selectOption('idle');
  await page.getByLabel('Search queue').fill('ALPHA');
  await expect(names).toHaveText(['alpha.svg']);
  await page.getByLabel('Search queue').fill('a');
  await expect(names).toHaveText(['zebra.svg', 'beta.svg', 'alpha.svg']);
  await expect(queue.getByText('3 of 4 files', { exact: true })).toBeVisible();
  await page.getByLabel('Filter by status').selectOption('completed');
  await expect(names).toHaveCount(0);
  await page.getByRole('button', { name: 'Reset filters', exact: true }).click();
  await expect(sort).toHaveValue('default');
  await expect(page.getByLabel('Search queue')).toHaveValue('');
  await expect(page.getByLabel('Filter by status')).toHaveValue('all');
  await expect(page.getByLabel('Filter by category')).toHaveValue('all');
  await expect(names).toHaveText(insertionOrder);
  for (const name of insertionOrder) await expect(page.getByLabel(`Output for ${name}`, { exact: true })).toHaveValue('webp');

  await sort.selectOption('name-desc');
  await page.getByLabel('Filter by category').selectOption('vector');
  await page.getByRole('button', { name: 'Convert all files', exact: true }).click();
  await expect(queue.getByRole('status', { name: 'Format conversion status' })).toContainText('4 completed · 0 failed');
  await page.getByRole('button', { name: 'Reset filters', exact: true }).click();
  await expect(names).toHaveText(insertionOrder);
  await expect(queue.getByRole('button', { name: /^Download / })).toHaveCount(4);
  await sort.selectOption('size-desc');
  const pendingDownload = page.waitForEvent('download');
  await queue.getByRole('button', { name: 'Export ZIP (4)', exact: true }).click();
  const stream = await (await pendingDownload).createReadStream();
  if (!stream) throw new Error('Missing ZIP download stream');
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  const zip = await JSZip.loadAsync(Buffer.concat(chunks));
  expect(Object.keys(zip.files)).toEqual(['beta.webp', 'alpha.webp', 'alpha (2).webp', 'zebra.webp']);
});
