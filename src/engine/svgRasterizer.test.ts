import { afterEach, describe, expect, it, vi } from 'vitest';
import { rasterizeSvgToBlob, rasterizeSvgToDataUrl, svgToCanvas } from './svgRasterizer';
import { MAX_CANVAS_EDGE, MAX_CANVAS_PIXELS } from './canvasLimits';
import type { RasterizeOptions } from './types';

interface RasterizerMocks {
  canvas: HTMLCanvasElement;
  createCanvas: ReturnType<typeof vi.fn>;
  toBlob: ReturnType<typeof vi.fn>;
  toDataURL: ReturnType<typeof vi.fn>;
}

function installRasterizerMocks(
  rootAttributes: Record<string, string>,
  rootName = 'svg',
  canvasBlobType?: string,
  canvasDataUrlType?: string
): RasterizerMocks {
  const context = {
    fillStyle: '',
    fillRect: vi.fn(),
    drawImage: vi.fn()
  } as unknown as CanvasRenderingContext2D;

  const toBlob = vi.fn((callback: BlobCallback, mimeType?: string) => {
    callback(new Blob(['rasterized'], { type: canvasBlobType || mimeType || 'image/png' }));
  });
  const toDataURL = vi.fn((mimeType?: string) =>
    `data:${canvasDataUrlType || mimeType || 'image/png'};base64,AA==`,
  );
  const canvas = {
    width: 0,
    height: 0,
    getContext: vi.fn(() => context),
    toBlob,
    toDataURL,
  } as unknown as HTMLCanvasElement;
  const createCanvas = vi.fn(() => canvas);

  vi.stubGlobal('document', { createElement: createCanvas });
  vi.stubGlobal(
    'DOMParser',
    class MockDOMParser {
      parseFromString() {
        return {
          documentElement: {
            localName: rootName,
            namespaceURI: 'http://www.w3.org/2000/svg',
            getAttribute: (name: string) =>
              (Object.prototype.hasOwnProperty.call(rootAttributes, name) ? rootAttributes[name] : null)
          }
        };
      }
    }
  );
  vi.stubGlobal(
    'Image',
    class MockImage {
      crossOrigin = '';
      onload: (() => void) | null = null;
      onerror: ((event: unknown) => void) | null = null;

      set src(_value: string) {
        queueMicrotask(() => this.onload?.());
      }
    }
  );
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:svg-rasterizer-test');
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);

  return { canvas, createCanvas, toBlob, toDataURL };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('prepared raster export cleanup', () => {
  it('releases the canvas after encoding completes', async () => {
    const { canvas } = installRasterizerMocks({ width: '64', height: '48' });
    const blob = await rasterizeSvgToBlob('<svg />', { format: 'png' });
    expect(blob.type).toBe('image/png');
    expect(canvas.width).toBe(0);
    expect(canvas.height).toBe(0);
    expect(URL.revokeObjectURL).toHaveBeenCalledExactlyOnceWith('blob:svg-rasterizer-test');
  });

  it.each(['draw', 'encode', 'empty', 'mime'])('rejects and releases resources after %s failure', async (stage) => {
    const { canvas, toBlob } = installRasterizerMocks({ width: '64', height: '48' });
    if (stage === 'draw') {
      vi.spyOn(canvas.getContext('2d')!, 'drawImage').mockImplementation(() => { throw new Error('draw failed'); });
    } else if (stage === 'encode') {
      toBlob.mockImplementation(() => { throw new Error('encode failed'); });
    } else {
      toBlob.mockImplementation((callback: BlobCallback) => callback(stage === 'empty' ? null : new Blob(['jpeg'], { type: 'image/jpeg' })));
    }
    await expect(rasterizeSvgToBlob('<svg />', { format: 'png' })).rejects.toThrow();
    expect(canvas.width).toBe(0);
    expect(canvas.height).toBe(0);
    expect(URL.revokeObjectURL).toHaveBeenCalledExactlyOnceWith('blob:svg-rasterizer-test');
  });
});

describe('SVG data URL export cleanup', () => {
  it.each([
    [undefined, 'image/png', 0.92],
    ['png', 'image/png', 0.92],
    ['jpeg', 'image/jpeg', 0.8],
    ['webp', 'image/webp', 0.8],
  ] as const)('preserves %s output and releases the canvas after encoding', async (format, mimeType, quality) => {
    const { canvas, toDataURL } = installRasterizerMocks({ width: '64', height: '48' });
    const expectedDataUrl = `data:${mimeType};base64,AA==`;
    toDataURL.mockImplementation(() => {
      // Releasing the canvas before encoding would destroy the source pixels.
      expect(canvas.width).toBe(64);
      expect(canvas.height).toBe(48);
      return expectedDataUrl;
    });

    await expect(rasterizeSvgToDataUrl('<svg />', { format, quality })).resolves.toBe(expectedDataUrl);
    expect(toDataURL).toHaveBeenCalledExactlyOnceWith(mimeType, quality);
    expect(canvas.width).toBe(0);
    expect(canvas.height).toBe(0);
    expect(URL.revokeObjectURL).toHaveBeenCalledExactlyOnceWith('blob:svg-rasterizer-test');
  });

  it('preserves an encoding exception and releases the canvas', async () => {
    const { canvas, toDataURL } = installRasterizerMocks({ width: '64', height: '48' });
    const error = new Error('Encoding failed');
    toDataURL.mockImplementation(() => { throw error; });

    await expect(rasterizeSvgToDataUrl('<svg />')).rejects.toBe(error);
    expect(canvas.width).toBe(0);
    expect(canvas.height).toBe(0);
    expect(URL.revokeObjectURL).toHaveBeenCalledExactlyOnceWith('blob:svg-rasterizer-test');
  });

  it('rejects invalid SVG roots before allocating or encoding a canvas', async () => {
    const { createCanvas, toDataURL } = installRasterizerMocks({ width: '64', height: '48' }, 'html');

    await expect(rasterizeSvgToDataUrl('<html />')).rejects.toThrow(/root must be an <svg>/i);
    expect(createCanvas).not.toHaveBeenCalled();
    expect(toDataURL).not.toHaveBeenCalled();
    expect(URL.createObjectURL).not.toHaveBeenCalled();
    expect(URL.revokeObjectURL).not.toHaveBeenCalled();
  });

  it('releases resources once when image loading fails before encoding', async () => {
    const { canvas, toDataURL } = installRasterizerMocks({ width: '64', height: '48' });
    vi.stubGlobal('Image', class FailingImage {
      crossOrigin = '';
      onload: (() => void) | null = null;
      onerror: ((event: unknown) => void) | null = null;

      set src(_value: string) {
        queueMicrotask(() => this.onerror?.('decode failed'));
      }
    });

    await expect(rasterizeSvgToDataUrl('<svg />')).rejects.toThrow('Failed to load SVG image into canvas: decode failed');
    expect(toDataURL).not.toHaveBeenCalled();
    expect(canvas.width).toBe(0);
    expect(canvas.height).toBe(0);
    expect(URL.createObjectURL).toHaveBeenCalledTimes(1);
    expect(URL.revokeObjectURL).toHaveBeenCalledExactlyOnceWith('blob:svg-rasterizer-test');
  });
});

describe('svgToCanvas sizing', () => {
  it('keeps subpixel source dimensions usable and preserves their ratio for explicit sizing', async () => {
    const { canvas } = installRasterizerMocks({ width: '0.2', height: '0.4' });

    await svgToCanvas('<svg />');
    expect(canvas.width).toBe(1);
    expect(canvas.height).toBe(1);

    await svgToCanvas('<svg />', { width: 100 });
    expect(canvas.width).toBe(100);
    expect(canvas.height).toBe(200);
  });

  it.each([
    { scale: 0.001 },
    { width: 0.2, height: 0.4 },
    { width: 0.2 },
    { height: 0.2 },
  ])('allocates at least one pixel per edge for positive output options %j', async (options) => {
    const { canvas } = installRasterizerMocks({ width: '100', height: '50' });

    await svgToCanvas('<svg />', options);

    expect(canvas.width).toBe(1);
    expect(canvas.height).toBe(1);
  });

  it.each([
    ['4097', '8192'],
    ['8192', '4097'],
  ])('keeps rounded %s by %s output within the pixel budget', async (width, height) => {
    const { canvas } = installRasterizerMocks({ width, height });

    await svgToCanvas('<svg />');

    expect(canvas.width).toBeGreaterThanOrEqual(1);
    expect(canvas.height).toBeGreaterThanOrEqual(1);
    expect(canvas.width).toBeLessThanOrEqual(MAX_CANVAS_EDGE);
    expect(canvas.height).toBeLessThanOrEqual(MAX_CANVAS_EDGE);
    expect(canvas.width * canvas.height).toBeLessThanOrEqual(MAX_CANVAS_PIXELS);
    expect(canvas.width / canvas.height).toBeCloseTo(Number(width) / Number(height), 3);
  });

  it('uses dimensions from the root SVG element, not child geometry', async () => {
    const { canvas } = installRasterizerMocks({ width: '320', height: '160', viewBox: '0 0 320 160' });
    const source = '<svg width="320" height="160"><rect width="8" height="900" /></svg>';

    await svgToCanvas(source);

    expect(canvas.width).toBe(320);
    expect(canvas.height).toBe(160);
  });

  it.each([
    ['1in', '25.4mm'],
    ['2.54cm', '72pt'],
    ['6pc', '96px'],
    ['101.6q', '1in']
  ])('converts absolute root lengths %s and %s to CSS pixels', async (width, height) => {
    const { canvas } = installRasterizerMocks({ width, height });

    await svgToCanvas('<svg />');

    expect(canvas.width).toBe(96);
    expect(canvas.height).toBe(96);
  });

  it('uses the root viewBox as the dimension fallback and preserves its aspect ratio', async () => {
    const { canvas } = installRasterizerMocks({ viewBox: '25 -5, 640 480' });

    await svgToCanvas('<svg viewBox="25 -5, 640 480" />');

    expect(canvas.width).toBe(640);
    expect(canvas.height).toBe(480);
  });

  it('uses the viewBox ratio to derive a missing root dimension', async () => {
    const { canvas } = installRasterizerMocks({ width: '10cm', viewBox: '0 0 400 200' });

    await svgToCanvas('<svg width="10cm" viewBox="0 0 400 200" />');

    expect(canvas.width).toBe(378);
    expect(canvas.height).toBe(189);
  });

  it('resolves relative root lengths from a valid viewBox', async () => {
    const { canvas } = installRasterizerMocks({ width: '100%', height: '100%', viewBox: '0 0 300 150' });

    await svgToCanvas('<svg width="100%" height="100%" viewBox="0 0 300 150" />');

    expect(canvas.width).toBe(300);
    expect(canvas.height).toBe(150);
  });

  it('preserves the source aspect ratio when only one output dimension is specified', async () => {
    const { canvas } = installRasterizerMocks({ width: '400', height: '200' });

    await svgToCanvas('<svg />', { width: 200 });

    expect(canvas.width).toBe(200);
    expect(canvas.height).toBe(100);
  });

  it('rejects invalid or unbounded dimensions before allocating a canvas', async () => {
    const { createCanvas } = installRasterizerMocks({ width: '0', height: '100' });

    await expect(svgToCanvas('<svg />')).rejects.toThrow(/positive and finite/i);
    expect(createCanvas).not.toHaveBeenCalled();
  });

  it('rejects relative dimensions when no viewBox can resolve them', async () => {
    const { createCanvas } = installRasterizerMocks({ width: '100%', height: '100%' });

    await expect(svgToCanvas('<svg />')).rejects.toThrow(/valid viewBox/i);
    expect(createCanvas).not.toHaveBeenCalled();
  });

  it('rejects an SVG without a valid root size or viewBox', async () => {
    const { createCanvas } = installRasterizerMocks({ width: '100' });

    await expect(svgToCanvas('<svg />')).rejects.toThrow(/height cannot be resolved/i);
    expect(createCanvas).not.toHaveBeenCalled();
  });

  it('rejects non-SVG document roots', async () => {
    const { createCanvas } = installRasterizerMocks({ width: '100', height: '100' }, 'html');

    await expect(svgToCanvas('<html />')).rejects.toThrow(/root must be an <svg>/i);
    expect(createCanvas).not.toHaveBeenCalled();
  });

  it('clamps output to both the canvas edge and pixel budgets before allocation', async () => {
    const { canvas } = installRasterizerMocks({ width: '16384', height: '8192' });

    await svgToCanvas('<svg />');

    expect(canvas.width).toBeLessThanOrEqual(8_192);
    expect(canvas.height).toBeLessThanOrEqual(8_192);
    expect(canvas.width * canvas.height).toBeLessThanOrEqual(16_777_216);
    expect(canvas.width / canvas.height).toBeCloseTo(2, 3);
  });

  it('clamps extremely wide output to the edge limit and a nonzero height', async () => {
    const { canvas } = installRasterizerMocks({ width: '1000000000000px', height: '1px' });

    await svgToCanvas('<svg />');

    expect(canvas.width).toBe(8_192);
    expect(canvas.height).toBe(1);
  });

  it('rejects invalid scale and output dimensions before allocating a canvas', async () => {
    const { createCanvas } = installRasterizerMocks({ width: '100', height: '50' });

    await expect(svgToCanvas('<svg />', { scale: Number.POSITIVE_INFINITY })).rejects.toThrow(/scale/i);
    await expect(svgToCanvas('<svg />', { width: 0 })).rejects.toThrow(/Output width/i);
    expect(createCanvas).not.toHaveBeenCalled();
  });
});

describe('SVG raster blob encoding', () => {
  it('rejects a canvas fallback whose actual MIME does not match the requested format', async () => {
    const { toBlob } = installRasterizerMocks({ width: '20', height: '10' }, 'svg', 'image/png');

    await expect(rasterizeSvgToBlob('<svg width="20" height="10" />', { format: 'webp' })).rejects.toThrow(
      'Browser returned image/png instead of image/webp.',
    );
    expect(toBlob).toHaveBeenCalledWith(expect.any(Function), 'image/webp', 0.92);
  });

  it('rejects a PNG data URL fallback when JPEG was requested', async () => {
    const { canvas, toDataURL } = installRasterizerMocks({ width: '20', height: '10' }, 'svg', undefined, 'image/png');

    await expect(rasterizeSvgToDataUrl('<svg width="20" height="10" />', { format: 'jpeg' })).rejects.toThrow(
      'Browser returned image/png instead of image/jpeg.',
    );
    expect(toDataURL).toHaveBeenCalledWith('image/jpeg', 0.92);
    expect(canvas.width).toBe(0);
    expect(canvas.height).toBe(0);
    expect(URL.revokeObjectURL).toHaveBeenCalledExactlyOnceWith('blob:svg-rasterizer-test');
  });
});

describe('SVG callback cancellation lifecycle', () => {
  function setup() {
    const mocks = installRasterizerMocks({ width: '64', height: '48' });
    const controller = new AbortController();
    const add = vi.spyOn(controller.signal, 'addEventListener');
    const remove = vi.spyOn(controller.signal, 'removeEventListener');
    const images: Array<{
      onload: (() => void) | null;
      onerror: ((error: unknown) => void) | null;
      removeAttribute: ReturnType<typeof vi.fn>;
    }> = [];
    const loads: Array<() => void> = [];
    const failures: Array<(error: unknown) => void> = [];
    const encodes: BlobCallback[] = [];
    // Plain mock properties need accessors for exact release counting.
    for (const edge of ['width', 'height'] as const) {
      let size = 0;
      Object.defineProperty(mocks.canvas, edge, { configurable: true, get: () => size, set: (value: number) => { size = value; } });
    }
    const width = vi.spyOn(mocks.canvas, 'width', 'set');
    const height = vi.spyOn(mocks.canvas, 'height', 'set');
    vi.stubGlobal('Image', class {
      onload: (() => void) | null = null;
      onerror: ((error: unknown) => void) | null = null;
      removeAttribute = vi.fn();
      constructor() { images.push(this); }
      set src(_value: string) {
        loads.push(this.onload!);
        failures.push(this.onerror!);
      }
    });
    mocks.toBlob.mockImplementation((callback: BlobCallback) => { encodes.push(callback); });
    const options: RasterizeOptions = { signal: controller.signal, format: 'webp', scale: 2, quality: 0.75 };
    const observe = (promise: Promise<unknown>) => {
      const outcome = vi.fn();
      const settled = promise.then(
        (value) => { outcome('resolved', value); },
        (reason: unknown) => { outcome('rejected', reason); },
      );
      return { outcome, settled };
    };
    const cleaned = (listeners: number) => {
      expect(images[0].onload).toBeNull();
      expect(images[0].onerror).toBeNull();
      expect(images[0].removeAttribute).toHaveBeenCalledExactlyOnceWith('src');
      expect(URL.revokeObjectURL).toHaveBeenCalledExactlyOnceWith('blob:svg-rasterizer-test');
      expect(width.mock.calls.filter(([value]) => value === 0)).toHaveLength(1);
      expect(height.mock.calls.filter(([value]) => value === 0)).toHaveLength(1);
      expect(add).toHaveBeenCalledTimes(listeners);
      expect(remove).toHaveBeenCalledTimes(listeners);
      for (const [event, listener] of add.mock.calls) {
        expect(event).toBe('abort');
        expect(remove).toHaveBeenCalledWith('abort', listener);
      }
    };
    return { ...mocks, controller, options, images, loads, failures, encodes, observe, cleaned };
  }

  it.each(['canvas', 'blob', 'data URL'])('rejects an early abort before %s allocations', async (output) => {
    const probe = setup();
    const reason = new Error('Already stopped');
    probe.controller.abort(reason);
    const render = output === 'canvas' ? svgToCanvas : output === 'blob' ? rasterizeSvgToBlob : rasterizeSvgToDataUrl;
    await expect(render('<svg />', probe.options)).rejects.toBe(reason);
    expect(probe.createCanvas).not.toHaveBeenCalled();
    expect(URL.createObjectURL).not.toHaveBeenCalled();
    expect(probe.images).toHaveLength(0);
  });

  it.each(['decode', 'encode'] as const)('settles held %s before release and ignores duplicates during a retry', async (phase) => {
    const probe = setup();
    const first = probe.observe(rasterizeSvgToBlob('<svg />', probe.options));
    if (phase === 'encode') {
      probe.loads[0]();
      await vi.waitFor(() => expect(probe.encodes).toHaveLength(1));
    }
    const reason = new Error(`Stopped during ${phase}`);
    probe.controller.abort(reason);
    await vi.waitFor(() => expect(first.outcome).toHaveBeenCalledExactlyOnceWith('rejected', reason));
    await first.settled;
    probe.cleaned(phase === 'decode' ? 1 : 2);

    // Use a different canvas for the active retry; stale callbacks must not release it.
    const retryCanvas = { width: 0, height: 0, getContext: () => probe.canvas.getContext('2d'), toBlob: probe.toBlob };
    probe.createCanvas.mockReturnValueOnce(retryCanvas);
    const retry = probe.observe(rasterizeSvgToBlob('<svg />', { ...probe.options, signal: new AbortController().signal }));
    probe.loads[1]();
    await vi.waitFor(() => expect(probe.encodes).toHaveLength(phase === 'decode' ? 1 : 2));
    if (phase === 'decode') {
      probe.loads[0](); probe.loads[0](); probe.failures[0]('late decode error');
    } else {
      probe.encodes[0](new Blob(['late'], { type: 'image/webp' })); probe.encodes[0](null);
    }
    await Promise.resolve();
    expect(retry.outcome).not.toHaveBeenCalled();
    expect(retryCanvas.width).toBe(128);
    expect(retryCanvas.height).toBe(96);
    const blob = new Blob(['retry'], { type: 'image/webp' });
    probe.encodes[probe.encodes.length - 1](blob);
    await retry.settled;
    expect(retry.outcome).toHaveBeenCalledExactlyOnceWith('resolved', blob);
    expect(first.outcome).toHaveBeenCalledExactlyOnceWith('rejected', reason);
    expect(retryCanvas.width).toBe(0);
  });

  it.each([null, 0, 'stop', undefined])('preserves abort reason %s', async (reason) => {
    const probe = setup();
    const request = probe.observe(rasterizeSvgToBlob('<svg />', probe.options));
    probe.controller.abort(reason);
    await vi.waitFor(() => expect(request.outcome).toHaveBeenCalledExactlyOnceWith('rejected', probe.controller.signal.reason));
    await request.settled;
    probe.cleaned(1);
  });

  it('uses an AbortError fallback when a pending signal exposes no reason', async () => {
    const probe = setup();
    const request = probe.observe(rasterizeSvgToBlob('<svg />', probe.options));
    Object.defineProperty(probe.controller.signal, 'reason', { value: undefined });
    probe.controller.abort();
    await vi.waitFor(() => expect(request.outcome).toHaveBeenCalledExactlyOnceWith('rejected', expect.objectContaining({ name: 'AbortError' })));
    await request.settled;
    probe.cleaned(1);
  });

  it.each(['decode', 'encode', 'canvas to blob', 'canvas to data URL'] as const)('guards the %s await continuation and releases its canvas', async (boundary) => {
    const probe = setup();
    const request = probe.observe((boundary === 'canvas to data URL' ? rasterizeSvgToDataUrl : rasterizeSvgToBlob)('<svg />', probe.options));
    probe.loads[0]();
    if (boundary === 'encode') {
      await vi.waitFor(() => expect(probe.encodes).toHaveLength(1));
      probe.encodes[0](new Blob(['encoded'], { type: 'image/webp' }));
    } else if (boundary.startsWith('canvas to')) {
      // svgToCanvas resolves, transferring ownership before its caller continues.
      await Promise.resolve();
    }
    const reason = new Error('Stopped before continuation');
    probe.controller.abort(reason);
    await request.settled;
    expect(request.outcome).toHaveBeenCalledExactlyOnceWith('rejected', reason);
    if (boundary !== 'encode') expect(probe.toBlob).not.toHaveBeenCalled();
    expect(probe.toDataURL).not.toHaveBeenCalled();
    probe.cleaned(boundary === 'encode' ? 2 : 1);
  });

  it.each(['success', 'decode error', 'src throw', 'encode throw', 'empty', 'mime'] as const)('cleans resources and listeners after %s', async (result) => {
    const probe = setup();
    if (result === 'src throw') {
      vi.stubGlobal('Image', class {
        onload: (() => void) | null = null;
        onerror: ((error: unknown) => void) | null = null;
        removeAttribute = vi.fn();
        constructor() { probe.images.push(this); }
        set src(_value: string) { throw new Error('Source assignment failed'); }
      });
    }
    if (result === 'encode throw') probe.toBlob.mockImplementation(() => { throw new Error('Encode failed'); });
    const request = probe.observe(rasterizeSvgToBlob('<svg />', probe.options));
    if (result === 'decode error') probe.failures[0]('decode failed');
    else if (result !== 'src throw') {
      probe.loads[0]();
      await vi.waitFor(() => expect(probe.toBlob).toHaveBeenCalledOnce());
      if (result !== 'encode throw') probe.encodes[0](result === 'empty' ? null : new Blob(['image'], { type: result === 'mime' ? 'image/png' : 'image/webp' }));
    }
    await request.settled;
    expect(request.outcome).toHaveBeenCalledExactlyOnceWith(result === 'success' ? 'resolved' : 'rejected', result === 'success' ? expect.any(Blob) : expect.any(Error));
    if (result === 'success') expect(probe.toBlob).toHaveBeenCalledWith(expect.any(Function), 'image/webp', 0.75);
    probe.cleaned(result === 'decode error' || result === 'src throw' ? 1 : 2);
  });
});
