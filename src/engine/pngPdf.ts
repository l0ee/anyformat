import { assertCanvasDimensionsWithinBudget } from './canvasLimits';
import { setPdfMetadata } from './pdfMetadata';
import { MAX_FILE_SIZE_BYTES, MAX_FILE_SIZE_LABEL, type ConversionStage } from './universal/types';
import { assertRasterDecodeBudget } from '../utils/imageDecodeLimits';

export function assertPngSafeToDecode(buffer: ArrayBuffer): void {
  const view = new DataView(buffer);
  const invalidPng = () => new Error('Invalid PNG structure for PDF embedding.');
  if (
    view.byteLength < 33 ||
    view.getUint32(0) !== 0x89504e47 ||
    view.getUint32(4) !== 0x0d0a1a0a ||
    view.getUint32(8) !== 13 ||
    view.getUint32(12) !== 0x49484452 // IHDR must be the first chunk.
  ) {
    throw invalidPng();
  }

  assertCanvasDimensionsWithinBudget(view.getUint32(16), view.getUint32(20), 'Image for PDF');

  // A later IHDR or animation frame must not override the checked dimensions.
  let offset = 33;
  while (offset < view.byteLength) {
    if (view.byteLength - offset < 12) throw invalidPng();
    const length = view.getUint32(offset);
    const type = view.getUint32(offset + 4);
    if (length > view.byteLength - offset - 12 || type === 0x49484452) throw invalidPng();
    if (type === 0x6163544c || type === 0x6663544c || type === 0x66644154) {
      throw new Error('Animated PNGs are not supported for PDF embedding.');
    }
    offset += length + 12;
    if (type === 0x49454e44) { // IEND
      if (length !== 0 || offset !== view.byteLength) throw invalidPng();
      return;
    }
  }
  throw invalidPng();
}

/** Runs in the PDF worker so decoding and compression do not block the interface. */
export async function buildPngPdf(
  file: Blob,
  onStage?: (stage: ConversionStage) => void,
): Promise<Uint8Array<ArrayBuffer>> {
  if (file.size > MAX_FILE_SIZE_BYTES) {
    throw new Error(`File exceeds the ${MAX_FILE_SIZE_LABEL} size limit.`);
  }
  await assertRasterDecodeBudget(file);
  const bytes = await file.arrayBuffer();
  assertPngSafeToDecode(bytes);

  const { PDFDocument } = await import('pdf-lib').catch(() => {
    throw new Error('Could not load PDF tools. Retry the conversion or reload the page.');
  });
  const pdfDoc = await PDFDocument.create();
  setPdfMetadata(pdfDoc);
  onStage?.('Reading image…');
  const image = await pdfDoc.embedPng(bytes);
  assertCanvasDimensionsWithinBudget(image.width, image.height, 'Image for PDF');
  const page = pdfDoc.addPage([image.width, image.height]);
  page.drawImage(image, { x: 0, y: 0, width: image.width, height: image.height });
  onStage?.('Preparing PDF…');
  // pdf-lib's writer allocates an ordinary ArrayBuffer for the returned bytes.
  return await pdfDoc.save() as Uint8Array<ArrayBuffer>;
}
