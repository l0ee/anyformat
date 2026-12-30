import createEncoder from '@jsquash/avif/codec/enc/avif_enc.js';
import { defaultOptions } from '@jsquash/avif/meta.js';
import { initEmscriptenModule } from '@jsquash/avif/utils.js';
import { compressToSize } from '../engine/universal/compression';

// A dedicated single-threaded encoder works offline without shared memory.
// Import it directly so the build only includes the WASM binary we use.
let encoder: Awaited<ReturnType<typeof createEncoder>> | undefined;

self.onmessage = async ({ data: { pixels, quality, targetBytes } }) => {
  try {
    const codec = encoder ??= await initEmscriptenModule(createEncoder);
    const rgba = new Uint8Array(pixels.data.buffer);
    const render = async (q: number) => {
      const encoded = codec.encode(rgba, pixels.width, pixels.height, {
        ...defaultOptions, quality: Math.round(q * 100), speed: 8,
      });
      if (!encoded) throw new Error('Could not encode this image as AVIF.');
      return new Blob([encoded.slice()], { type: 'image/avif' });
    };
    self.postMessage({ result: await (targetBytes ? compressToSize(targetBytes, render) : render(quality)) });
  } catch (error) {
    self.postMessage({ error: error instanceof Error ? error.message : 'AVIF encoding failed.' });
  }
};
