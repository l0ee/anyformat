import modelUrl from '../../workers/u2netp.onnx?url';
import { waitForCallback } from '../abortCallback';
import type { ImageExportOptions } from './types';

// Keep one warm worker per codec briefly between edits. A worker is only
// reused after a successful reply, never after failure, timeout or abort.
function createProcessor<T>(createWorker: () => Worker) {
  let idle: Worker | undefined;
  let expiry: ReturnType<typeof setTimeout> | undefined;

  return async (pixels: ImageData, options: object, signal?: AbortSignal) => {
    signal?.throwIfAborted();
    const worker = idle ?? createWorker();
    idle = undefined;
    clearTimeout(expiry);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await waitForCallback<T>(signal, (resolve, reject) => {
        timer = setTimeout(() => reject(new Error('Processing timed out. Try a smaller image.')), 120_000);
        worker.onerror = () => reject(new Error('Could not load the local image processor.'));
        worker.onmessageerror = () => reject(new Error('Could not read the local image processor response.'));
        worker.onmessage = ({ data }) => {
          if (data?.error) reject(new Error(data.error));
          else if (data?.result != null) resolve(data.result);
          else reject(new Error('The local image processor returned no image.'));
        };
        worker.postMessage({ pixels, ...options }, [pixels.data.buffer]);
      });
      signal?.throwIfAborted();
      if (!idle) {
        idle = worker;
        expiry = setTimeout(() => {
          worker.terminate();
          idle = undefined;
        }, 15_000);
      }
      return result;
    } finally {
      clearTimeout(timer);
      worker.onmessage = worker.onmessageerror = worker.onerror = null;
      if (worker !== idle) worker.terminate();
    }
  };
}

const avif = createProcessor<Blob>(() =>
  new Worker(new URL('../../workers/avifWorker.ts', import.meta.url), { type: 'module' }));
const foreground = createProcessor<ImageData>(() =>
  new Worker(new URL('../../workers/cutoutWorker.ts', import.meta.url), { type: 'module' }));

export function encodeAvif(pixels: ImageData, options: ImageExportOptions, signal?: AbortSignal) {
  return avif(pixels, { quality: options.quality ?? 0.92, targetBytes: options.targetBytes }, signal);
}

export async function cutout(ctx: CanvasRenderingContext2D, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const sample = document.createElement('canvas');
  try {
    sample.width = sample.height = 320;
    const small = sample.getContext('2d');
    if (!small) throw new Error('Canvas 2D context unavailable for background removal.');
    small.drawImage(ctx.canvas, 0, 0, 320, 320);
    const model = new URL(modelUrl, document.baseURI).href;
    const mask = await foreground(small.getImageData(0, 0, 320, 320), { model }, signal);
    signal?.throwIfAborted();
    small.putImageData(mask, 0, 0);
    ctx.save();
    try {
      ctx.globalCompositeOperation = 'destination-in';
      ctx.drawImage(sample, 0, 0, ctx.canvas.width, ctx.canvas.height);
    } finally {
      ctx.restore();
    }
  } finally {
    sample.width = sample.height = 0;
  }
}

export function cropRect(width: number, height: number, crop: ImageExportOptions['crop']) {
  const ratio = crop === 'square' ? 1 : crop === 'landscape' ? 16 / 9 : crop === 'portrait' ? 4 / 5 : width / height;
  const w = Math.max(1, Math.round(Math.min(width, height * ratio)));
  const h = Math.max(1, Math.round(Math.min(height, width / ratio)));
  return { x: (width - w) / 2, y: (height - h) / 2, w, h };
}

export function watermark(ctx: CanvasRenderingContext2D, text: string) {
  const { width, height } = ctx.canvas;
  const size = Math.max(1, Math.min(width / 12, height / 18));
  ctx.font = '600 ' + size + 'px sans-serif';
  ctx.textAlign = 'right';
  ctx.fillStyle = 'rgba(255,255,255,.88)';
  ctx.shadowColor = '#000';
  ctx.shadowBlur = size / 6;
  ctx.fillText(text, width * 0.96, height * 0.94, width * 0.92);
}
