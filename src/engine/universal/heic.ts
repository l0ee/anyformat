import { assertImageDecodeDimensions, assertRasterDecodeBudget } from '../../utils/imageDecodeLimits';
import { waitForCallback } from '../abortCallback';
import { calculateOutputDimensions } from './imageTransform';
import { MAX_FILE_SIZE_BYTES, MAX_FILE_SIZE_LABEL } from './types';

export const heicSources = new WeakMap<File, {
  sourceBytes: number;
  normalizedSize?: { width: number; height: number };
}>();

/** Normalize once for browser previews, canvas, tracing and PDF embedding. */
export async function decodeHeic(file: File, signal?: AbortSignal) {
  signal?.throwIfAborted();
  if (file.size > MAX_FILE_SIZE_BYTES) throw new Error(`HEIC exceeds the ${MAX_FILE_SIZE_LABEL} limit.`);
  const controller = new AbortController();
  const onAbort = () => controller.abort(signal?.reason);
  signal?.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(() => controller.abort(new Error('HEIC preparation timed out. Try a smaller image.')), 60_000);
  try {
    // heic-to owns its worker and cannot be interrupted. Release the queue
    // immediately on cancellation and close any late bitmap in normalize.
    return await waitForCallback<File>(controller.signal, (resolve, reject) => {
      normalize(file, controller.signal).then(resolve, reject);
    });
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

async function normalize(file: File, signal: AbortSignal) {
  await assertRasterDecodeBudget(file);
  signal.throwIfAborted();
  const { heicTo } = await import('heic-to/csp');
  signal.throwIfAborted();
  const bitmap = await heicTo({ blob: file, type: 'bitmap' }).catch(() => {
    throw new Error('Cannot decode this HEIC or HEIF image.');
  });
  let canvas: HTMLCanvasElement | undefined;
  try {
    signal.throwIfAborted();
    assertImageDecodeDimensions(bitmap.width, bitmap.height);
    const { width, height, limited } = calculateOutputDimensions(bitmap.width, bitmap.height);
    canvas = document.createElement('canvas');
    const output = canvas;
    output.width = width;
    output.height = height;
    const ctx = output.getContext('2d');
    if (!ctx) throw new Error('Cannot decode HEIC in this browser.');
    ctx.drawImage(bitmap, 0, 0, width, height);
    const png = await waitForCallback<Blob | null>(signal, resolve => output.toBlob(resolve, 'image/png'));
    signal.throwIfAborted();
    if (!png) throw new Error('Could not prepare the HEIC image as PNG.');
    if (png.size > MAX_FILE_SIZE_BYTES) throw new Error('Decoded HEIC exceeds the local image limit.');
    const decoded = new File([png], file.name, { type: 'image/png' });
    heicSources.set(decoded, { sourceBytes: file.size, normalizedSize: limited ? { width, height } : undefined });
    return decoded;
  } finally {
    bitmap.close();
    if (canvas) canvas.width = canvas.height = 0;
  }
}
