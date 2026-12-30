import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cutout, encodeAvif } from './photoTools';

class LocalWorker {
  static instances: LocalWorker[] = [];
  constructor() { LocalWorker.instances.push(this); }
  postMessage = vi.fn();
  terminate = vi.fn();
  onmessage: ((event: { data: { result: Blob } }) => void) | null = null;
  onmessageerror: (() => void) | null = null;
}

const pixels = { data: new Uint8ClampedArray(4) } as ImageData;

describe('local photo processors', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    LocalWorker.instances = [];
    vi.stubGlobal('Worker', LocalWorker);
  });
  afterEach(() => {
    vi.runOnlyPendingTimers();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('retires an unreadable worker immediately, reuses the successful retry and releases it when idle', async () => {
    const failed = encodeAvif(pixels, {});
    const [broken] = LocalWorker.instances;
    broken.onmessageerror!();
    await expect(failed).rejects.toThrow('Could not read');
    expect(broken.terminate).toHaveBeenCalledOnce();

    const retry = encodeAvif(pixels, {});
    const next = LocalWorker.instances[1];
    const result = new Blob(['image'], { type: 'image/avif' });
    next.onmessage!({ data: { result } });
    await expect(retry).resolves.toBe(result);
    const edit = encodeAvif(pixels, { quality: 0.5 });
    expect(LocalWorker.instances).toHaveLength(2);
    next.onmessage!({ data: { result } });
    await expect(edit).resolves.toBe(result);
    expect(next.terminate).not.toHaveBeenCalled();
    vi.advanceTimersByTime(15_000);
    expect(next.terminate).toHaveBeenCalledOnce();
  });

  it('terminates aborted and timed-out workers and ignores late replies', async () => {
    const controller = new AbortController();
    const pending = encodeAvif(pixels, {}, controller.signal);
    const [worker] = LocalWorker.instances;
    const late = worker.onmessage!;
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(worker.terminate).toHaveBeenCalledOnce();
    const retry = encodeAvif(pixels, {});
    late({ data: { result: new Blob() } });
    vi.advanceTimersByTime(120_000);
    await expect(retry).rejects.toThrow('timed out');
    expect(LocalWorker.instances[1].terminate).toHaveBeenCalledOnce();
  });

  it('releases the sample canvas if the background-removal context is unavailable', async () => {
    const canvas = { width: 320, height: 320, getContext: () => null };
    vi.stubGlobal('document', { createElement: () => canvas });
    await expect(cutout({} as CanvasRenderingContext2D)).rejects.toThrow('2D context unavailable');
    expect([canvas.width, canvas.height]).toEqual([0, 0]);
    expect(LocalWorker.instances).toHaveLength(0);
  });
});
