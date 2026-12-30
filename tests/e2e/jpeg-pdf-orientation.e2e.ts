import { expect, test, type Page } from '@playwright/test';
import { PDFDocument, PDFName, PDFRawStream } from 'pdf-lib';
import { jpegImage } from '../fixtures/jpegImage';

const quadrants = [
  ['red', 'green', 'blue', 'yellow'], ['green', 'red', 'yellow', 'blue'],
  ['yellow', 'blue', 'green', 'red'], ['blue', 'yellow', 'red', 'green'],
  ['red', 'blue', 'green', 'yellow'], ['blue', 'red', 'yellow', 'green'],
  ['yellow', 'green', 'blue', 'red'], ['green', 'yellow', 'red', 'blue'],
];

async function download(page: Page, filename: string): Promise<Buffer> {
  const pending = page.waitForEvent('download');
  await page.getByRole('button', { name: `Download ${filename}`, exact: true }).click();
  const stream = await (await pending).createReadStream();
  if (!stream) throw new Error('Download stream unavailable');
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

async function sampleImage(page: Page, dataUrl: string) {
  return page.evaluate(async (url) => {
    const image = new Image();
    image.src = url;
    await image.decode();
    const canvas = document.createElement('canvas');
    canvas.width = image.naturalWidth; canvas.height = image.naturalHeight;
    const context = canvas.getContext('2d')!;
    context.drawImage(image, 0, 0);
    const pixels = [[0.25, 0.25], [0.75, 0.25], [0.25, 0.75], [0.75, 0.75]]
      .map(([x, y]) => Array.from(context.getImageData(x * canvas.width, y * canvas.height, 1, 1).data).slice(0, 3));
    const colors = pixels.map(([r, g, b]) => b > 200 ? 'blue' : r > 200 ? (g > 200 ? 'yellow' : 'red') : 'green');
    return { width: canvas.width, height: canvas.height, pixels, colors };
  }, dataUrl);
}

async function verifyOrientation(page: Page, orientation?: number, littleEndian = true) {
  await page.goto('/');
  const source = jpegImage(orientation, littleEndian);
  const displayed = await sampleImage(page, `data:image/jpeg;base64,${source.toString('base64')}`);
  const swapped = orientation !== undefined && orientation >= 5;
  const size = swapped ? { width: 40, height: 80 } : { width: 80, height: 40 };
  expect({ width: displayed.width, height: displayed.height }).toEqual(size);
  expect(displayed.colors).toEqual(quadrants[(orientation ?? 1) - 1]);
  await page.locator('input[type="file"]').setInputFiles({ name: 'colored.jpg', mimeType: 'image/jpeg', buffer: source });
  await page.getByLabel('Output for colored.jpg').selectOption('pdf');
  await page.getByRole('button', { name: 'Convert all files', exact: true }).click();
  const exported = await download(page, 'colored.pdf');
  const pdf = await PDFDocument.load(exported, { updateMetadata: false });
  expect(pdf.getPage(0).getSize()).toEqual(size);
  expect(pdf.getTitle()).toBe('Converted with AnyFormat');
  expect(pdf.getAuthor()).toBe('l0ee');
  const images = pdf.context.enumerateIndirectObjects().map(([, object]) => object)
    .filter((object): object is PDFRawStream => object instanceof PDFRawStream
      && object.dict.get(PDFName.of('Subtype')) === PDFName.of('Image'));
  expect(images).toHaveLength(1);
  expect(images[0].dict.get(PDFName.of('Filter'))).toBe(PDFName.of('DCTDecode'));
  expect(Buffer.from(images[0].contents)).toEqual(source);

  // Render the actual downloaded PDF through the production PDF-to-PNG flow.
  await page.getByRole('button', { name: 'Clear all files from the format conversion queue', exact: true }).click();
  await page.locator('input[type="file"]').setInputFiles({ name: 'exported.pdf', mimeType: 'application/pdf', buffer: exported });
  await expect(page.getByLabel('PDF page for exported.pdf')).toBeEnabled();
  await page.getByLabel('Output for exported.pdf').selectOption('png');
  await page.getByRole('button', { name: 'Convert all files', exact: true }).click();
  const rendered = await sampleImage(page, `data:image/png;base64,${(await download(page, 'exported.png')).toString('base64')}`);
  expect({ width: rendered.width, height: rendered.height }).toEqual({ width: size.width * 2, height: size.height * 2 });
  expect(rendered.colors).toEqual(displayed.colors);
  rendered.pixels.forEach((pixel, index) => pixel.forEach((channel, component) => {
    expect(Math.abs(channel - displayed.pixels[index][component])).toBeLessThanOrEqual(15);
  }));
}

for (const littleEndian of [true, false]) {
  for (let orientation = 1; orientation <= 8; orientation++) {
    test(`preserves JPEG orientation ${orientation} (${littleEndian ? 'little' : 'big'} endian) in downloaded and rendered PDFs`, async ({ page }) => {
      await verifyOrientation(page, orientation, littleEndian);
    });
  }
}

test('preserves an ordinary JPEG without EXIF in downloaded and rendered PDFs', async ({ page }) => {
  await verifyOrientation(page);
});
