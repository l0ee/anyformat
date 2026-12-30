import mjs from '../../node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.mjs?url';
import wasm from '../../node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.wasm?url';
import { InferenceSession, Tensor, env } from 'onnxruntime-web/wasm';

env.wasm.wasmPaths = { mjs: new URL(mjs, self.location.href).href, wasm: new URL(wasm, self.location.href).href };
env.wasm.numThreads = 1;
let session: InferenceSession | undefined;
self.onmessage = async ({ data: { pixels, model } }) => {
  try {
    session ??= await InferenceSession.create(model, { executionProviders: ['wasm'] });
    const n = 320 * 320;
    const input = new Float32Array(n * 3);
    const mean = [0.485, 0.456, 0.406];
    const std = [0.229, 0.224, 0.225];
    for (let c = 0; c < 3; c++) {
      for (let i = 0; i < n; i++) input[c * n + i] = (pixels.data[i * 4 + c] / 255 - mean[c]) / std[c];
    }
    const output = await session.run({ [session.inputNames[0]]: new Tensor('float32', input, [1, 3, 320, 320]) });
    const mask = output[session.outputNames[0]].data as Float32Array;
    let min = Infinity, max = -Infinity;
    for (const v of mask) { min = Math.min(min, v); max = Math.max(max, v); }
    if (!(max > min)) throw new Error('No foreground detected.');
    for (let i = 0; i < n; i++) pixels.data[i * 4 + 3] = (mask[i] - min) * 255 / (max - min);
    self.postMessage({ result: pixels });
  } catch (error) {
    self.postMessage({ error: error instanceof Error ? error.message : 'Background removal failed. Check that the local model is available.' });
  }
};
