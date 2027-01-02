import { compressToSize } from './compression';
import { cropRect, cutout, encodeAvif, watermark } from './photoTools';
import { decodeHeic } from './heic';
import { traceWorkerClient } from '../../workers/traceWorkerClient';
import { rasterizeSvgToBlob } from '../svgRasterizer';
import { convertImageToPdf, convertPdfToImage, convertPdfToSvg, convertSvgToPdf } from '../pdfConverter';
import { ConversionOptions, ConversionStage, ImageExportOptions, ImageOutputMetadata, getFileExtension, isSupportedConversion, SUPPORTED_FORMATS } from './types';
import { calculateOutputDimensions, getImageExportErrors } from './imageTransform';
import { assertImageDecodeDimensions, assertRasterDecodeBudget } from '../../utils/imageDecodeLimits';
import { waitForCallback } from '../abortCallback';
import { getPreparedSvgTrace, reuseSvgTrace } from './svgTraceCache';

interface ConversionResult {
  blob: Blob;
  mimeType: string;
  filename: string;
  imageOutput?: ImageOutputMetadata;
}

function svgDownload(baseName: string, blob: Blob): ConversionResult {
  return { blob, mimeType: 'image/svg+xml', filename: `${baseName}.svg` };
}

/** A verified repeat can finish in the current event without a processing render. */
export function preparedSvgDownload(file: File, target: string): ConversionResult | undefined {
  if (target !== 'svg') return;
  const blob = getPreparedSvgTrace(file);
  if (!blob) return;
  const source = getFileExtension(file.name);
  if (SUPPORTED_FORMATS[source]?.category !== 'image' || !isSupportedConversion(source, target)) return;
  return svgDownload(file.name.replace(/\.[^/.]+$/, ''), blob);
}

/**
 * Universal File Converter Engine
 * Performs supported image, SVG, and PDF conversions with browser APIs.
 */
export async function convertUniversalFile(
  file: File,
  targetExt: string,
  onProgress?: (percent: number) => void,
  options?: ConversionOptions
): Promise<ConversionResult> {
  const signal = options?.signal;
  const stage = (message: ConversionStage) => {
    signal?.throwIfAborted();
    options?.onStage?.(message);
    signal?.throwIfAborted();
  };
  signal?.throwIfAborted();
  const baseName = file.name.replace(/\.[^/.]+$/, '');
  const sourceExt = getFileExtension(file.name);
  const targetLower = targetExt.toLowerCase();
  const sourceSpec = SUPPORTED_FORMATS[sourceExt];

  if (!sourceSpec) {
    throw new Error(`Unsupported source format: ${sourceExt ? `.${sourceExt}` : 'unknown'}`);
  }
  if (!isSupportedConversion(sourceExt, targetLower)) {
    throw new Error(`Conversion from .${sourceExt.toUpperCase()} to .${targetLower.toUpperCase()} is not supported.`);
  }

  onProgress?.(20);
  stage('Reading file…');

  if (['heic', 'heif'].includes(sourceExt) && file.type !== 'image/png') {
    file = await decodeHeic(file, signal);
    signal?.throwIfAborted();
  }

  // 1. Exporting to PDF (Image / SVG -> PDF)
  if (targetLower === 'pdf') {
    stage('Preparing PDF…');
    onProgress?.(50);
    let blob: Blob;
    if (sourceExt === 'svg' || file.type === 'image/svg+xml') {
      const svgText = await file.text();
      signal?.throwIfAborted();
      blob = await convertSvgToPdf(svgText, { signal, onStage: stage });
    } else {
      blob = await convertImageToPdf(file, { signal, onStage: stage });
    }
    stage('Preparing download…');
    onProgress?.(100);
    return { blob, mimeType: 'application/pdf', filename: `${baseName}.pdf` };
  }

  // 2. Exporting from PDF (PDF -> Image / SVG)
  if (sourceExt === 'pdf') {
    stage('Rendering PDF page…');
    onProgress?.(50);
    let blob: Blob;
    let mimeType: string;
    const pageNum = options?.pageNumber && options.pageNumber > 0 ? options.pageNumber : 1;

    if (targetLower === 'svg') {
      blob = await convertPdfToSvg(file, pageNum, { signal, onStage: stage });
      mimeType = 'image/svg+xml';
    } else {
      blob = await convertPdfToImage(file, targetLower, pageNum, signal);
      mimeType = targetLower === 'jpg' || targetLower === 'jpeg' ? 'image/jpeg' : `image/${targetLower}`;
    }

    stage('Preparing download…');
    onProgress?.(100);
    const outName = pageNum > 1 ? `${baseName}_p${pageNum}.${targetLower}` : `${baseName}.${targetLower}`;
    return { blob, mimeType, filename: outName };
  }

  // 3. Convert SVG input to raster (PNG / JPG / WEBP).
  if (sourceExt === 'svg' || file.type === 'image/svg+xml') {
    stage('Rendering SVG…');
    const svgText = await file.text();
    signal?.throwIfAborted();
    const format = targetLower === 'jpg' ? 'jpeg' : (targetLower as 'png' | 'jpeg' | 'webp');
    const blob = await rasterizeSvgToBlob(svgText, { scale: 2, format, signal });
    stage('Preparing download…');
    onProgress?.(100);
    return { blob, mimeType: `image/${format}`, filename: `${baseName}.${targetLower}` };
  }

  // 4. Convert raster input to SVG with the custom tracing worker
  if (targetLower === 'svg') {
    const blob = await reuseSvgTrace(file, signal, async () => {
      stage('Tracing shapes…');
      onProgress?.(40);
      signal?.throwIfAborted();
      const traceResult = await traceWorkerClient.traceColor(file, {
        numberOfColors: 8,
        quantization: 'kmeans',
        turdSize: 2,
        alphaMax: 1.0,
        blurRadius: 0,
        maxResolution: 1024,
      }, signal, {
        precision: 2,
        removeComments: true,
        removeMetadata: true,
        minify: false,
      });
      signal?.throwIfAborted();
      return new Blob([traceResult.svg], { type: 'image/svg+xml' });
    });
    stage('Preparing download…');
    onProgress?.(80);
    signal?.throwIfAborted();
    onProgress?.(100);
    return svgDownload(baseName, blob);
  }

  // 5. Standard raster-to-raster conversion (PNG / JPG / WEBP) via Canvas.
  stage('Reading image…');
  onProgress?.(50);
  const { blob, imageOutput } = await convertRasterViaCanvas(file, targetLower, options?.image, signal, () => stage('Preparing download…'));
  signal?.throwIfAborted();
  onProgress?.(100);

  return {
    blob,
    imageOutput,
    mimeType: SUPPORTED_FORMATS[targetLower].mime,
    filename: `${baseName}.${targetLower}`,
  };
}

/**
 * Standard HTML5 Canvas Raster Converter
 */
async function convertRasterViaCanvas(
  file: File,
  targetExt: string,
  options: ImageExportOptions = {},
  signal?: AbortSignal,
  onEncode?: () => void
): Promise<{ blob: Blob; imageOutput: ImageOutputMetadata }> {
  const settingsError = Object.values(getImageExportErrors(options))[0];
  if (settingsError) throw new Error(settingsError);
  await assertRasterDecodeBudget(file);
  signal?.throwIfAborted();
  const img = new Image();
  const url = URL.createObjectURL(file);
  let canvas: HTMLCanvasElement | undefined;
  try {
    await waitForCallback<void>(signal, (resolve, reject) => {
      img.onload = () => resolve();
      img.onerror = () => reject(new Error('Failed to load image file'));
      img.src = url;
    });
    signal?.throwIfAborted();
    const sourceWidth = img.naturalWidth || img.width;
    const sourceHeight = img.naturalHeight || img.height;
    assertImageDecodeDimensions(sourceWidth, sourceHeight);
    const { x, y, w, h } = cropRect(sourceWidth, sourceHeight, options.crop);
    const swapped = options.rotation === 90 || options.rotation === 270;
    const imageOutput = calculateOutputDimensions(swapped ? h : w, swapped ? w : h, options);
    const { width, height } = imageOutput;

    canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Canvas 2D context unavailable');

    if (options.rotation || options.flipX || options.flipY || options.crop) {
      ctx.save();
      ctx.translate(width / 2, height / 2);
      ctx.scale(options.flipX ? -1 : 1, options.flipY ? -1 : 1);
      ctx.rotate((options.rotation ?? 0) * Math.PI / 180);
      const dw = swapped ? height : width;
      const dh = swapped ? width : height;
      ctx.drawImage(img, x, y, w, h, -dw / 2, -dh / 2, dw, dh);
      ctx.restore();
    } else {
      ctx.drawImage(img, 0, 0, width, height);
    }
    if (options.removeBackground) await cutout(ctx, signal);
    if (targetExt === 'jpg' || targetExt === 'jpeg') {
      ctx.globalCompositeOperation = 'destination-over';
      ctx.fillStyle = options.background ?? '#FFFFFF';
      ctx.fillRect(0, 0, width, height);
      ctx.globalCompositeOperation = 'source-over';
    }
    if (options.watermark) watermark(ctx, options.watermark);
    const mimeType = SUPPORTED_FORMATS[targetExt].mime;
    const outputCanvas = canvas;
    onEncode?.();
    const encode = async (quality?: number) => {
      signal?.throwIfAborted();
      const result = await waitForCallback<Blob | null>(signal, resolve => outputCanvas.toBlob(resolve, mimeType, quality));
      signal?.throwIfAborted();
      if (!result) throw new Error(`Failed to convert image to ${targetExt}`);
      if (result.type !== mimeType) {
        throw new Error(`Browser returned ${result.type} instead of requested ${mimeType}. WebP or requested format encoding may not be supported.`);
      }
      return result;
    };
    const blob = targetExt === 'avif' ? await encodeAvif(ctx.getImageData(0, 0, width, height), options, signal)
      : targetExt === 'png' ? await encode()
      : options.targetBytes ? await compressToSize(options.targetBytes, encode)
      : await encode(options.quality ?? 0.92);
    return { blob, imageOutput };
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
