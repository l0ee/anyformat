import { rasterizeSvgToBlob } from './svgRasterizer';
import { traceWorkerClient } from '../workers/traceWorkerClient';
import type { ConversionOptions, ConversionStage } from './universal/types';
import { assertImageDecodeDimensions, assertRasterDecodeBudget } from '../utils/imageDecodeLimits';
import { setPdfMetadata } from './pdfMetadata';
import { pngPdfWorkerClient } from '../workers/pngPdfWorkerClient';
import { readJpegOrientation } from './jpegOrientation';
import { waitForCallback } from './abortCallback';

import {
  MAX_CANVAS_EDGE,
  MAX_CANVAS_PIXELS,
  assertCanvasDimensionsWithinBudget,
} from './canvasLimits';

async function loadPdfRenderer() {
  const pdfjsLib = await import('pdfjs-dist');
  // Configure the worker only when a PDF is actually opened.
  pdfjsLib.GlobalWorkerOptions.workerSrc = new URL(
    'pdfjs-dist/build/pdf.worker.mjs',
    import.meta.url
  ).toString();
  return pdfjsLib;
}

/**
 * Returns the total page count for a given PDF file.
 */
export async function getPdfPageCount(file: File): Promise<number> {
  const [pdfjsLib, arrayBuffer] = await Promise.all([loadPdfRenderer(), file.arrayBuffer()]);
  const loadingTask = pdfjsLib.getDocument({
    data: arrayBuffer,
    wasmUrl: new URL(`${import.meta.env.BASE_URL}pdfjs/wasm/`, window.location.href).href,
  });
  try {
    const pdfDoc = await loadingTask.promise;
    const numPages = pdfDoc.numPages;
    const docWithCleanup = pdfDoc as unknown as { cleanup?: () => unknown; destroy?: () => unknown };
    if (typeof docWithCleanup.cleanup === 'function') {
      await Promise.resolve(docWithCleanup.cleanup()).catch(() => {});
    }
    if (typeof docWithCleanup.destroy === 'function') {
      await Promise.resolve(docWithCleanup.destroy()).catch(() => {});
    }
    return numPages;
  } finally {
    await loadingTask.destroy().catch(() => {});
  }
}

/**
 * Converts a page of a PDF file to an image Blob (PNG, JPG, WEBP).
 */
export async function convertPdfToImage(
  file: File,
  targetExt: string,
  pageNumber: number = 1,
  signal?: AbortSignal,
): Promise<Blob> {
  return withPdfRenderer(file, signal, render => render(targetExt, pageNumber));
}

type RenderPdfPage = (target: string, pageNumber: number) => Promise<Blob>;

/** Share one loading task across a sequential export, including SVG traces. */
export async function withPdfRenderer<T>(
  file: File,
  signal: AbortSignal | undefined,
  work: (render: RenderPdfPage) => Promise<T>,
): Promise<T> {
  signal?.throwIfAborted();
  const [pdfjsLib, arrayBuffer] = await Promise.all([loadPdfRenderer(), file.arrayBuffer()]);
  signal?.throwIfAborted();
  const loadingTask = pdfjsLib.getDocument({
    data: arrayBuffer,
    wasmUrl: new URL(`${import.meta.env.BASE_URL}pdfjs/wasm/`, window.location.href).href,
    // Native ImageDecoder can silently drop embedded JPEGs in WebKit.
    isImageDecoderSupported: false,
  });
  let activeRender: { cancel(): void } | undefined;
  let destruction: Promise<void> | undefined;
  const destroy = () => destruction ??= loadingTask.destroy().catch(() => {});
  const onAbort = () => {
    activeRender?.cancel();
    void destroy();
  };
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    signal?.throwIfAborted();
    const pdfDoc = await loadingTask.promise;
    signal?.throwIfAborted();
    return await work(async (target, pageNumber) => {
      signal?.throwIfAborted();
      if (pageNumber < 1 || pageNumber > pdfDoc.numPages) {
        throw new Error(`Invalid page number: ${pageNumber}. Document has ${pdfDoc.numPages} pages.`);
      }
      const page = await pdfDoc.getPage(pageNumber);
      let image: Blob;
      try {
        signal?.throwIfAborted();
        image = await renderPageImage(page, target === 'svg' ? 'png' : target, signal, task => { activeRender = task; });
      } finally {
        activeRender = undefined;
        page.cleanup?.();
      }
      signal?.throwIfAborted();
      return target === 'svg' ? tracePdfPage(image, { signal }) : image;
    });
  } catch (error) {
    signal?.throwIfAborted();
    throw error;
  } finally {
    signal?.removeEventListener('abort', onAbort);
    await destroy();
  }
}

async function renderPageImage(
  page: import('pdfjs-dist').PDFPageProxy,
  targetExt: string,
  signal: AbortSignal | undefined,
  onRender: (task: { cancel(): void }) => void,
): Promise<Blob> {
  let canvas: HTMLCanvasElement | undefined;
  try {
    const baseViewport = page.getViewport({ scale: 1.0 });

    if (
      !Number.isFinite(baseViewport.width) ||
      !Number.isFinite(baseViewport.height) ||
      baseViewport.width <= 0 ||
      baseViewport.height <= 0
    ) {
      throw new Error('PDF page has invalid dimensions.');
    }

    // Compute adaptive scale up to 2.0 while guaranteeing we don't exceed the canvas budget
    const maxScaleEdge = Math.min(
      MAX_CANVAS_EDGE / baseViewport.width,
      MAX_CANVAS_EDGE / baseViewport.height
    );
    const maxScalePixels = Math.sqrt(
      MAX_CANVAS_PIXELS / (baseViewport.width * baseViewport.height)
    );
    const targetScale = Math.min(2.0, maxScaleEdge, maxScalePixels);
    const safeScale = Number.isFinite(targetScale) && targetScale > 0 ? targetScale : 0.01;
    const viewport = page.getViewport({ scale: safeScale });

    assertCanvasDimensionsWithinBudget(viewport.width, viewport.height, 'PDF page');

    canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(viewport.width));
    canvas.height = Math.max(1, Math.round(viewport.height));
    const outputCanvas = canvas;

    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new Error('Canvas 2D context unavailable');
    }

    const lowerTarget = targetExt.toLowerCase();
    if (lowerTarget === 'jpg' || lowerTarget === 'jpeg') {
      ctx.fillStyle = '#FFFFFF';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
    }

    const renderTask = page.render({
      canvasContext: ctx,
      viewport,
      canvas,
    });
    onRender(renderTask);
    await renderTask.promise;
    signal?.throwIfAborted();

    const mimeType = lowerTarget === 'jpg' || lowerTarget === 'jpeg' ? 'image/jpeg' : `image/${lowerTarget}`;
    const quality = lowerTarget === 'jpg' || lowerTarget === 'jpeg' || lowerTarget === 'webp' ? 0.92 : undefined;

    const blob = await waitForCallback<Blob>(signal, (resolve, reject) => {
      outputCanvas.toBlob(
        (blob) => {
          if (blob) {
            if (blob.type !== mimeType) {
              reject(
                new Error(`Browser does not support exporting PDF to ${targetExt} (${mimeType})`)
              );
              return;
            }
            resolve(blob);
          } else {
            reject(new Error(`Failed to convert PDF page to ${targetExt}`));
          }
        },
        mimeType,
        quality
      );
    });
    signal?.throwIfAborted();
    return blob;
  } finally {
    if (canvas) {
      canvas.width = 0;
      canvas.height = 0;
    }
  }
}

/**
 * Converts a PDF page to SVG.
 * First renders PDF page to image canvas, then uses tracer worker to convert to SVG.
 */
export async function convertPdfToSvg(
  file: File,
  pageNumber: number = 1,
  options?: { signal?: AbortSignal; onStage?: (stage: ConversionStage) => void }
): Promise<Blob> {
  options?.signal?.throwIfAborted();
  const imageBlob = await convertPdfToImage(file, 'png', pageNumber, options?.signal);
  return tracePdfPage(imageBlob, options);
}

async function tracePdfPage(
  imageBlob: Blob,
  options?: Pick<ConversionOptions, 'signal' | 'onStage'>,
): Promise<Blob> {
  options?.signal?.throwIfAborted();
  options?.onStage?.('Tracing shapes…');
  const imageFile = new File([imageBlob], 'temp_pdf_page.png', { type: 'image/png' });

  const traceResult = await traceWorkerClient.traceColor(imageFile, {
    numberOfColors: 8,
    quantization: 'kmeans',
    turdSize: 2,
    alphaMax: 1.0,
    blurRadius: 0,
    maxResolution: 1024,
  }, options?.signal, {
    precision: 2,
    removeComments: true,
    removeMetadata: true,
    minify: false,
  });
  options?.signal?.throwIfAborted();
  options?.onStage?.('Preparing download…');
  return new Blob([traceResult.svg], { type: 'image/svg+xml' });
}

/**
 * Converts an Image (File or Blob) to PDF using pdf-lib.
 */
export async function convertImageToPdf(
  file: File | Blob,
  options: Pick<ConversionOptions, 'signal' | 'onStage'> = {},
): Promise<Blob> {
  options.signal?.throwIfAborted();
  if (file.type === 'image/png') return pngPdfWorkerClient.convert(file, options);
  await assertRasterDecodeBudget(file);
  options.signal?.throwIfAborted();
  if (file.type !== 'image/jpeg' && file.type !== 'image/jpg') {
    const pngBlob = await convertBlobToPng(file, options.signal);
    options.signal?.throwIfAborted();
    return pngPdfWorkerClient.convert(pngBlob, options);
  }
  const { PDFDocument, concatTransformationMatrix, pushGraphicsState, popGraphicsState } = await import('pdf-lib');
  const pdfDoc = await PDFDocument.create();
  setPdfMetadata(pdfDoc);

  const arrayBuffer = await file.arrayBuffer();

  const image = await pdfDoc.embedJpg(arrayBuffer);

  assertCanvasDimensionsWithinBudget(image.width, image.height, 'Image for PDF');

  const orientation = readJpegOrientation(arrayBuffer);
  const { width, height } = image;
  const page = pdfDoc.addPage(orientation >= 5 ? [height, width] : [width, height]);
  if (orientation !== 1) {
    // EXIF's top-left transforms expressed in PDF's bottom-left coordinates.
    const transforms = {
      2: [-1, 0, 0, 1, width, 0],
      3: [-1, 0, 0, -1, width, height],
      4: [1, 0, 0, -1, 0, height],
      5: [0, -1, -1, 0, height, width],
      6: [0, -1, 1, 0, 0, width],
      7: [0, 1, 1, 0, 0, 0],
      8: [0, 1, -1, 0, height, 0],
    } as const;
    const [a, b, c, d, e, f] = transforms[orientation];
    page.pushOperators(pushGraphicsState(), concatTransformationMatrix(a, b, c, d, e, f));
  }
  page.drawImage(image, {
    x: 0,
    y: 0,
    width: image.width,
    height: image.height,
  });
  if (orientation !== 1) page.pushOperators(popGraphicsState());

  const pdfBytes = await pdfDoc.save();
  return new Blob([pdfBytes.buffer as ArrayBuffer], { type: 'application/pdf' });
}

/**
 * Helper to convert arbitrary image blob to PNG blob via canvas.
 */
async function convertBlobToPng(blob: Blob, signal?: AbortSignal): Promise<Blob> {
  signal?.throwIfAborted();
  const img = new Image();
  const url = URL.createObjectURL(blob);
  let canvas: HTMLCanvasElement | undefined;
  try {
    await waitForCallback<void>(signal, (resolve, reject) => {
      img.onload = () => resolve();
      img.onerror = () => reject(new Error('Failed to load image for PDF embedding'));
      img.src = url;
    });
    signal?.throwIfAborted();
    const naturalWidth = img.naturalWidth || img.width;
    const naturalHeight = img.naturalHeight || img.height;
    assertImageDecodeDimensions(naturalWidth, naturalHeight);

    // Cap dimensions according to canvas budget
    const edgeScale = Math.min(1, MAX_CANVAS_EDGE / Math.max(naturalWidth, naturalHeight));
    const areaScale = Math.min(1, Math.sqrt(MAX_CANVAS_PIXELS / (naturalWidth * naturalHeight)));
    const scale = Math.min(edgeScale, areaScale);
    const targetWidth = Math.max(1, Math.floor(naturalWidth * scale));
    const targetHeight = Math.max(1, Math.floor(naturalHeight * scale));

    assertCanvasDimensionsWithinBudget(targetWidth, targetHeight, 'Image for PDF');

    canvas = document.createElement('canvas');
    canvas.width = targetWidth;
    canvas.height = targetHeight;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Canvas context unavailable');
    ctx.drawImage(img, 0, 0, targetWidth, targetHeight);
    const outputCanvas = canvas;
    const pngBlob = await waitForCallback<Blob | null>(signal, (resolve) => outputCanvas.toBlob(resolve, 'image/png'));
    signal?.throwIfAborted();
    if (!pngBlob) throw new Error('Failed to convert image to PNG');
    return pngBlob;
  } finally {
    img.onload = null;
    img.onerror = null;
    img.removeAttribute?.('src');
    URL.revokeObjectURL(url);
    if (canvas) {
      canvas.width = 0;
      canvas.height = 0;
    }
  }
}

/**
 * Converts SVG text content to PDF by first rasterizing SVG to PNG blob, then embedding in PDF.
 */
export async function convertSvgToPdf(
  svgContent: string,
  options: Pick<ConversionOptions, 'signal' | 'onStage'> = {},
): Promise<Blob> {
  options.signal?.throwIfAborted();
  const pngBlob = await rasterizeSvgToBlob(svgContent, { scale: 2, format: 'png', signal: options.signal });
  return convertImageToPdf(pngBlob, options);
}
