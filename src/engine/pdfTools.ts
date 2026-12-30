import { convertImageToPdf, convertSvgToPdf, withPdfRenderer } from './pdfConverter';
import { setPdfMetadata } from './pdfMetadata';
import { decodeHeic } from './universal/heic';
import { MAX_FILE_SIZE_BYTES, MAX_FILE_SIZE_LABEL, SUPPORTED_FORMATS, isSupportedConversion } from './universal/types';
import type { UniversalTaskItem } from './universal/types';
import { exportBatchZip, type ZipExportItem } from './zipExporter';

interface PdfToolOptions {
  signal: AbortSignal;
  onProgress: (message: string) => void;
}

interface PageRange {
  first: number;
  last: number;
}

function getSafePdfStem(filename: string): string {
  const basename = filename.split(/[/\\]/).pop() || '';
  const cleaned = basename.replace(/\.pdf$/i, '').replace(/[<>:"|?*]|\p{C}/gu, '_');
  const stem = [...cleaned].slice(0, 50).join('').replace(/^[. ]+|[. ]+$/g, '') || 'document';
  return /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:[ .]|$)/i.test(stem)
    ? `_${stem}`
    : stem;
}

export async function exportPdfPages(
  file: File,
  pageCount: number,
  targetExt: string,
  range: PageRange | undefined,
  { signal, onProgress }: PdfToolOptions,
): Promise<{ blob: Blob; filename: string }> {
  signal.throwIfAborted();
  const { first, last } = range ?? { first: 1, last: pageCount };
  if (!Number.isSafeInteger(pageCount) || pageCount < 1) {
    throw new Error('The PDF page count is unavailable.');
  }
  if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last) || first < 1 || last < first || last > pageCount) {
    throw new Error(`Choose a valid page range from 1 to ${pageCount}.`);
  }
  const target = targetExt.toLowerCase();
  if (!isSupportedConversion('pdf', target)) {
    throw new Error('Choose a supported format for the PDF pages.');
  }

  const stem = getSafePdfStem(file.name);
  const pages: ZipExportItem[] = [];
  let totalBytes = 0;
  await withPdfRenderer(file, signal, async render => {
    for (let page = first; page <= last; page++) {
      signal.throwIfAborted();
      onProgress(`Converting page ${page - first + 1} of ${last - first + 1}…`);
      let image: Blob;
      try {
        image = await render(target, page);
      } catch (error) {
        signal.throwIfAborted();
        const message = error instanceof Error ? error.message : 'Could not convert page.';
        throw Object.assign(new Error(`Page ${page}: ${message}`), { cause: error });
      }
      signal.throwIfAborted();
      totalBytes += image.size;
      if (totalBytes > MAX_FILE_SIZE_BYTES) {
        throw new Error(`The page images exceed ${MAX_FILE_SIZE_LABEL}. Export a smaller page range.`);
      }
      pages.push({ filename: `${stem}_p${page}.${target}`, content: image });
    }
  });
  signal.throwIfAborted();
  onProgress('Preparing ZIP…');
  const blob = await exportBatchZip(pages);
  signal.throwIfAborted();
  return { blob, filename: `${stem}_pages.zip` };
}

export async function mergeImagesIntoPdf(
  images: Pick<UniversalTaskItem, 'file' | 'sourceExt'>[],
  { signal, onProgress }: PdfToolOptions,
): Promise<{ blob: Blob; filename: string }> {
  signal.throwIfAborted();
  if (images.length < 2) throw new Error('Add at least two images to merge.');
  const { PDFDocument } = await import('pdf-lib');
  signal.throwIfAborted();
  const output = await PDFDocument.create();
  setPdfMetadata(output);

  let totalBytes = 0;
  for (const [index, { file, sourceExt }] of images.entries()) {
    signal.throwIfAborted();
    onProgress(`Adding image ${index + 1} of ${images.length}…`);
    try {
      if (!isSupportedConversion(sourceExt, 'pdf')) throw new Error('Unsupported image format.');
      const image = (sourceExt === 'heic' || sourceExt === 'heif') && file.type !== 'image/png'
        ? await decodeHeic(file, signal) : file;
      const pdf = sourceExt === 'svg'
        ? await convertSvgToPdf(await image.text(), { signal })
        : await convertImageToPdf(image.slice(0, image.size, image.type === 'image/png' ? image.type : SUPPORTED_FORMATS[sourceExt].mime), { signal });
      signal.throwIfAborted();
      totalBytes += pdf.size;
      if (totalBytes > MAX_FILE_SIZE_BYTES) {
        throw new Error(`The combined pages exceed ${MAX_FILE_SIZE_LABEL}. Merge fewer images.`);
      }
      const bytes = await pdf.arrayBuffer();
      signal.throwIfAborted();
      const source = await PDFDocument.load(bytes);
      signal.throwIfAborted();
      const [page] = await output.copyPages(source, [0]);
      output.addPage(page);
    } catch (error) {
      signal.throwIfAborted();
      const message = error instanceof Error ? error.message : 'Could not convert image.';
      throw Object.assign(new Error(`Image ${index + 1} (${file.name}): ${message}`), { cause: error });
    }
  }

  signal.throwIfAborted();
  onProgress('Preparing PDF…');
  const bytes = await output.save();
  signal.throwIfAborted();
  return {
    blob: new Blob([bytes.buffer as ArrayBuffer], { type: 'application/pdf' }),
    filename: 'merged-images.pdf',
  };
}
