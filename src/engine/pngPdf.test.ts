import { inflateSync } from 'node:zlib';
import { PDFDocument, PDFName, PDFRawStream } from 'pdf-lib';
import { describe, expect, it } from 'vitest';
import { buildPngPdf } from './pngPdf';
import { MAX_FILE_SIZE_BYTES } from './universal/types';
import { pngImage } from '../../tests/fixtures/pngImage';

describe('PNG PDF output', () => {
  it.each([false, true])('preserves dimensions, pixel channels, metadata and transparency (%s)', async (transparent) => {
    const source = pngImage(5, 3, transparent);
    const stages: string[] = [];
    const before = Math.floor(Date.now() / 1000) * 1000;
    const bytes = await buildPngPdf(new Blob([source.png], { type: 'image/png' }), (stage) => stages.push(stage));
    const pdf = await PDFDocument.load(bytes, { updateMetadata: false });
    expect(pdf.getPageCount()).toBe(1);
    expect(pdf.getPage(0).getSize()).toEqual({ width: 5, height: 3 });
    expect(pdf.getTitle()).toBe('Converted with AnyFormat');
    expect(pdf.getAuthor()).toBe('l0ee');
    expect(pdf.getCreator()).toBe('AnyFormat');
    expect(pdf.getProducer()).toBe('AnyFormat (https://github.com/l0ee/anyformat) by l0ee');
    expect(pdf.getCreationDate()!.getTime()).toBeGreaterThanOrEqual(before);
    expect(pdf.getModificationDate()!.getTime()).toBeLessThanOrEqual(Date.now());
    expect(stages).toEqual(['Reading image…', 'Preparing PDF…']);
    const images = pdf.context.enumerateIndirectObjects().map(([, object]) => object)
      .filter((object): object is PDFRawStream => object instanceof PDFRawStream
        && object.dict.get(PDFName.of('Subtype')) === PDFName.of('Image'));
    const rgb = images.find((image) => image.dict.get(PDFName.of('ColorSpace')) === PDFName.of('DeviceRGB'))!;
    expect(inflateSync(rgb.contents)).toEqual(source.rgb);
    const mask = rgb.dict.get(PDFName.of('SMask'));
    expect(Boolean(mask)).toBe(transparent);
    if (mask) {
      const stream = pdf.context.lookup(mask);
      if (!(stream instanceof PDFRawStream)) throw new Error('Missing alpha stream');
      expect(inflateSync(stream.contents)).toEqual(source.alpha);
    }
  });

  it('checks file size before reading or decoding', async () => {
    await expect(buildPngPdf({ size: MAX_FILE_SIZE_BYTES + 1 } as Blob)).rejects.toThrow(/100 MB/);
  });

  it('rejects corrupt compressed pixel data instead of returning a PDF', async () => {
    const source = pngImage().png;
    source.fill(0, 41, source.length - 16);
    await expect(buildPngPdf(new Blob([source]))).rejects.toBeDefined();
  });
});
