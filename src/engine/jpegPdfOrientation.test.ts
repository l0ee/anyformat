import { decodePDFRawStream, PDFArray, PDFDocument, PDFName, PDFRawStream } from 'pdf-lib';
import { describe, expect, it, vi } from 'vitest';
import { convertImageToPdf } from './pdfConverter';
import { jpegExifSegment, jpegImage } from '../../tests/fixtures/jpegImage';

// Expected colors at top-left, top-right, bottom-left and bottom-right.
const quadrants = [
  ['red', 'green', 'blue', 'yellow'],
  ['green', 'red', 'yellow', 'blue'],
  ['yellow', 'blue', 'green', 'red'],
  ['blue', 'yellow', 'red', 'green'],
  ['red', 'blue', 'green', 'yellow'],
  ['blue', 'red', 'yellow', 'green'],
  ['yellow', 'green', 'blue', 'red'],
  ['green', 'yellow', 'red', 'blue'],
];

async function inspectPdf(source: Buffer) {
  const blob = await convertImageToPdf(new Blob([new Uint8Array(source)], { type: 'image/jpeg' }));
  expect(blob.type).toBe('application/pdf');
  const pdf = await PDFDocument.load(await blob.arrayBuffer(), { updateMetadata: false });
  expect(pdf.getPageCount()).toBe(1);
  expect(pdf.getTitle()).toBe('Converted with AnyFormat');
  expect(pdf.getAuthor()).toBe('l0ee');
  expect(pdf.getCreator()).toBe('AnyFormat');
  expect(pdf.getProducer()).toBe('AnyFormat (https://github.com/l0ee/anyformat) by l0ee');
  expect(pdf.getCreationDate()).toBeInstanceOf(Date);
  expect(pdf.getModificationDate()).toBeInstanceOf(Date);
  const images = pdf.context.enumerateIndirectObjects().map(([, object]) => object)
    .filter((object): object is PDFRawStream => object instanceof PDFRawStream
      && object.dict.get(PDFName.of('Subtype')) === PDFName.of('Image'));
  expect(images).toHaveLength(1);
  expect(images[0].dict.get(PDFName.of('Filter'))).toBe(PDFName.of('DCTDecode'));
  expect(Buffer.from(images[0].contents)).toEqual(source);
  const page = pdf.getPage(0);
  expect(page.getRotation().angle).toBe(0);
  const contents = page.node.Contents() as PDFArray;
  const stream = pdf.context.lookup(contents.get(0));
  if (!(stream instanceof PDFRawStream)) throw new Error('Missing PDF page content stream');
  const operators = Buffer.from(decodePDFRawStream(stream).decode()).toString('ascii');
  const matrices = [...operators.matchAll(/([-\d.]+) ([-\d.]+) ([-\d.]+) ([-\d.]+) ([-\d.]+) ([-\d.]+) cm/g)]
    .map((match) => match.slice(1).map(Number));
  // Evaluate actual PDF content matrices at the four colored sample centers.
  const colors = ['red', 'green', 'blue', 'yellow'];
  const samples = [[0.25, 0.75], [0.75, 0.75], [0.25, 0.25], [0.75, 0.25]];
  const output: string[] = [];
  samples.forEach(([x, y], index) => {
    for (const [a, b, c, d, e, f] of [...matrices].reverse()) {
      [x, y] = [a * x + c * y + e, b * x + d * y + f];
    }
    const column = x > page.getWidth() / 2 ? 1 : 0;
    const row = y < page.getHeight() / 2 ? 1 : 0;
    expect(x / page.getWidth()).toBeCloseTo(column ? 0.75 : 0.25);
    expect(y / page.getHeight()).toBeCloseTo(row ? 0.25 : 0.75);
    output[row * 2 + column] = colors[index];
  });
  return { size: page.getSize(), quadrants: output };
}

describe('JPEG orientation in PDF output', () => {
  for (const littleEndian of [true, false]) {
    it.each([1, 2, 3, 4, 5, 6, 7, 8])(`places orientation %i without re-encoding (${littleEndian ? 'little' : 'big'} endian)`, async (orientation) => {
      const result = await inspectPdf(jpegImage(orientation, littleEndian));
      expect(result.size).toEqual(orientation >= 5 ? { width: 40, height: 80 } : { width: 80, height: 40 });
      expect(result.quadrants).toEqual(quadrants[orientation - 1]);
    });
  }

  it('keeps an ordinary JPEG on the unchanged direct-embed path', async () => {
    expect(await inspectPdf(jpegImage())).toEqual({
      size: { width: 80, height: 40 }, quadrants: quadrants[0],
    });
  });

  it.each(['value', 'type', 'count', 'offset'])('ignores invalid EXIF %s without changing the JPEG payload', async (field) => {
    const segment = jpegExifSegment(6);
    if (field === 'value') segment.writeUInt16LE(9, 28);
    else if (field === 'type') segment.writeUInt16LE(4, 22);
    else if (field === 'count') segment.writeUInt32LE(2, 24);
    else segment.writeUInt32LE(0xffffffff, 14);
    const ordinary = jpegImage();
    const source = Buffer.concat([ordinary.subarray(0, 2), segment, ordinary.subarray(2)]);
    expect(await inspectPdf(source)).toEqual({ size: { width: 80, height: 40 }, quadrants: quadrants[0] });
  });

  it.each([[8193, 1], [4097, 4096], [20000, 1]])('does not bypass image budgets for an oriented %i×%i JPEG', async (width, height) => {
    const source = jpegImage(6);
    const frame = source.indexOf(Buffer.from([0xff, 0xc0]));
    expect(frame).toBeGreaterThan(0);
    source.writeUInt16BE(width, frame + 7);
    source.writeUInt16BE(height, frame + 5);
    await expect(convertImageToPdf(new Blob([new Uint8Array(source)], { type: 'image/jpeg' })))
      .rejects.toThrow(/exceeds the browser canvas limits|exceed maximum allowable size/);
  });

  it('rejects an already aborted JPEG export before reading its bytes', async () => {
    const file = new Blob([new Uint8Array(jpegImage(6))], { type: 'image/jpeg' });
    const read = vi.spyOn(file, 'arrayBuffer');
    const controller = new AbortController();
    controller.abort();
    await expect(convertImageToPdf(file, { signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' });
    expect(read).not.toHaveBeenCalled();
    read.mockRestore();
  });
});
