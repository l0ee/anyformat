import { beforeEach, describe, expect, it, vi } from 'vitest';
import { convertUniversalFile, preparedSvgDownload } from './converterEngine';
import { clearSvgTraceCache, prepareSvgTrace } from './svgTraceCache';

vi.mock('../pdfConverter', () => ({
  convertPdfToImage: vi.fn().mockResolvedValue(new Blob(['pdf_to_img'], { type: 'image/png' })),
  convertPdfToSvg: vi.fn().mockResolvedValue(new Blob(['<svg>pdf</svg>'], { type: 'image/svg+xml' })),
  convertImageToPdf: vi.fn().mockResolvedValue(new Blob(['img_to_pdf'], { type: 'application/pdf' })),
  convertSvgToPdf: vi.fn().mockResolvedValue(new Blob(['svg_to_pdf'], { type: 'application/pdf' })),
}));

vi.mock('../../workers/traceWorkerClient', () => ({
  traceWorkerClient: {
    traceColor: vi.fn(async () => ({ svg: '<svg></svg>' })),
  },
}));

vi.mock('../svgRasterizer', () => ({
  rasterizeSvgToBlob: vi.fn(async () => new Blob(['fake_png'], { type: 'image/png' })),
}));

import {
  convertImageToPdf,
  convertPdfToImage,
  convertPdfToSvg,
  convertSvgToPdf,
} from '../pdfConverter';
import { traceWorkerClient } from '../../workers/traceWorkerClient';
import { rasterizeSvgToBlob } from '../svgRasterizer';

describe('converterEngine with PDF support', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearSvgTraceCache();

    const mockCanvas = {
      width: 0,
      height: 0,
      getContext: () => ({
        fillStyle: '',
        fillRect: vi.fn(),
        drawImage: vi.fn(),
      }),
      toBlob: (callback: (blob: Blob | null) => void, mimeType?: string) => {
        callback(new Blob(['fake_img_data'], { type: mimeType || 'image/png' }));
      },
    };

    vi.stubGlobal('document', {
      createElement: (tagName: string) => {
        if (tagName === 'canvas') {
          return mockCanvas;
        }
        return {};
      },
    });

    vi.stubGlobal('Image', class {
      onload: () => void = () => {};
      onerror: () => void = () => {};
      naturalWidth = 100;
      naturalHeight = 100;
      width = 100;
      height = 100;
      set src(_val: string) {
        setTimeout(() => this.onload(), 0);
      }
    });

    vi.stubGlobal('URL', {
      createObjectURL: () => 'blob:fake',
      revokeObjectURL: () => {},
    });
  });

  it('dispatches PDF source conversion to image (pdf -> png)', async () => {
    const file = new File(['pdf_data'], 'doc.pdf', { type: 'application/pdf' });
    const result = await convertUniversalFile(file, 'png');

    expect(convertPdfToImage).toHaveBeenCalledWith(file, 'png', 1, undefined);
    expect(result.mimeType).toBe('image/png');
    expect(result.filename).toBe('doc.png');
  });

  it('requests SVG cleanup in the tracing worker with unchanged tracing settings', async () => {
    const file = new File(['png'], 'image.png', { type: 'image/png' });
    const controller = new AbortController();
    const result = await convertUniversalFile(file, 'svg', undefined, { signal: controller.signal });
    expect(traceWorkerClient.traceColor).toHaveBeenCalledExactlyOnceWith(file, {
      numberOfColors: 8, quantization: 'kmeans', turdSize: 2, alphaMax: 1,
      blurRadius: 0, maxResolution: 1024,
    }, controller.signal, { precision: 2, removeComments: true, removeMetadata: true, minify: false });
    expect(await result.blob.text()).toBe('<svg></svg>');
  });

  it('reuses only the traced bytes and prepares the new filename and progress', async () => {
    const image = (name: string) => new File(['matching pixels'], name, { type: 'image/png' });
    const first = await convertUniversalFile(image('first.png'), 'svg');
    const stages: string[] = [];
    const progress: number[] = [];
    const next = await convertUniversalFile(image('copy.png'), 'svg', percent => progress.push(percent), {
      onStage: stage => stages.push(stage),
    });
    expect(traceWorkerClient.traceColor).toHaveBeenCalledTimes(1);
    expect(next.blob).toBe(first.blob);
    expect(next.filename).toBe('copy.svg');
    expect(stages).toEqual(['Reading file…', 'Preparing download…']);
    expect(progress).toEqual([20, 80, 100]);
  });

  it('only offers prepared downloads for supported raster-to-SVG conversions', async () => {
    const image = (name: string) => new File(['matching bytes'], name, { type: 'image/png' });
    const first = await convertUniversalFile(image('first.png'), 'svg');
    const copy = image('renamed.image.png');
    expect(preparedSvgDownload(copy, 'svg')).toBeUndefined();
    await prepareSvgTrace(copy);
    expect(preparedSvgDownload(copy, 'svg')).toEqual({ ...first, filename: 'renamed.image.svg' });
    expect(preparedSvgDownload(copy, 'jpg')).toBeUndefined();
    for (const other of [image('scan.pdf'), image('file.xyz'), image('draw.svg')]) {
      await prepareSvgTrace(other);
      expect(preparedSvgDownload(other, 'svg')).toBeUndefined();
    }
    expect(traceWorkerClient.traceColor).toHaveBeenCalledTimes(1);
  });

  it('honors cancellation before starting a new trace and before reporting completion', async () => {
    const input = new File(['pixels'], 'source.png', { type: 'image/png' });
    for (const stopAt of [40, 80]) {
      const controller = new AbortController();
      const reason = new Error('Stopped');
      const progress = vi.fn((value: number) => {
        if (value === stopAt) controller.abort(reason);
      });
      await expect(convertUniversalFile(input, 'svg', progress, { signal: controller.signal })).rejects.toBe(reason);
      expect(progress).not.toHaveBeenCalledWith(100);
      expect(traceWorkerClient.traceColor).toHaveBeenCalledTimes(stopAt === 40 ? 0 : 1);
    }
  });

  it('dispatches PDF source conversion to SVG (pdf -> svg)', async () => {
    const file = new File(['pdf_data'], 'doc.pdf', { type: 'application/pdf' });
    const result = await convertUniversalFile(file, 'svg');

    expect(convertPdfToSvg).toHaveBeenCalledWith(file, 1, { signal: undefined, onStage: expect.any(Function) });
    expect(result.mimeType).toBe('image/svg+xml');
    expect(result.filename).toBe('doc.svg');
  });

  it('dispatches PDF source conversion with selected page number', async () => {
    const file = new File(['pdf_data'], 'doc.pdf', { type: 'application/pdf' });
    const result = await convertUniversalFile(file, 'png', undefined, { pageNumber: 3 });

    expect(convertPdfToImage).toHaveBeenCalledWith(file, 'png', 3, undefined);
    expect(result.mimeType).toBe('image/png');
    expect(result.filename).toBe('doc_p3.png');
  });

  it('dispatches raster source conversion to PDF (png -> pdf)', async () => {
    const file = new File(['png_data'], 'image.png', { type: 'image/png' });
    const result = await convertUniversalFile(file, 'pdf');

    expect(convertImageToPdf).toHaveBeenCalledWith(file, { signal: undefined, onStage: expect.any(Function) });
    expect(result.mimeType).toBe('application/pdf');
    expect(result.filename).toBe('image.pdf');
  });

  it('dispatches SVG source conversion to PDF (svg -> pdf)', async () => {
    const file = new File(['<svg></svg>'], 'vector.svg', { type: 'image/svg+xml' });
    const result = await convertUniversalFile(file, 'pdf');

    expect(convertSvgToPdf).toHaveBeenCalledWith('<svg></svg>', { signal: undefined, onStage: expect.any(Function) });
    expect(result.mimeType).toBe('application/pdf');
    expect(result.filename).toBe('vector.pdf');
  });

  it.each(['png', 'jpg', 'webp'])('passes the SVG signal and unchanged export settings for %s', async (target) => {
    const signal = new AbortController().signal;
    const format = target === 'jpg' ? 'jpeg' : target;
    const result = await convertUniversalFile(new File(['<svg />'], 'vector.svg', { type: 'image/svg+xml' }), target, undefined, { signal });
    expect(rasterizeSvgToBlob).toHaveBeenCalledExactlyOnceWith('<svg />', { signal, scale: 2, format });
    expect(result.filename).toBe(`vector.${target}`);
    expect(result.mimeType).toBe(`image/${format}`);
  });

  it.each(['png', 'pdf'])('does not publish a stopped SVG %s result or completion progress', async (target) => {
    const controller = new AbortController();
    const reason = new Error('Stopped after SVG conversion');
    const finish = async () => {
      controller.abort(reason);
      return new Blob(['late']);
    };
    if (target === 'pdf') vi.mocked(convertSvgToPdf).mockImplementationOnce(finish);
    else vi.mocked(rasterizeSvgToBlob).mockImplementationOnce(finish);
    const progress = vi.fn();
    const stage = vi.fn();
    await expect(convertUniversalFile(new File(['<svg />'], 'vector.svg'), target, progress, { signal: controller.signal, onStage: stage })).rejects.toBe(reason);
    expect(progress).not.toHaveBeenCalledWith(100);
    expect(stage).not.toHaveBeenCalledWith('Preparing download…');
  });

  it('clamps huge raster image dimensions to canvas limits during raster-to-raster conversion', async () => {
    let allocatedWidth = 0;
    let allocatedHeight = 0;
    let encodedWidth = 0;
    let encodedHeight = 0;

    const mockCanvas = {
      set width(val: number) { allocatedWidth = val; },
      get width() { return allocatedWidth; },
      set height(val: number) { allocatedHeight = val; },
      get height() { return allocatedHeight; },
      getContext: () => ({
        fillStyle: '',
        fillRect: vi.fn(),
        drawImage: vi.fn(),
      }),
      toBlob: (callback: (blob: Blob | null) => void, mimeType?: string) => {
        encodedWidth = allocatedWidth;
        encodedHeight = allocatedHeight;
        callback(new Blob(['data'], { type: mimeType || 'image/png' }));
      },
    };

    vi.stubGlobal('document', {
      createElement: (tagName: string) => {
        if (tagName === 'canvas') return mockCanvas;
        return {};
      },
    });

    vi.stubGlobal('Image', class {
      onload: () => void = () => {};
      naturalWidth = 8192;
      naturalHeight = 4096;
      width = 8192;
      height = 4096;
      set src(_val: string) {
        setTimeout(() => this.onload(), 0);
      }
    });

    const file = new File(['huge'], 'huge.png', { type: 'image/png' });
    const result = await convertUniversalFile(file, 'jpg');

    expect(encodedWidth).toBeGreaterThan(0);
    expect(encodedHeight).toBeGreaterThan(0);
    expect(encodedWidth).toBeLessThanOrEqual(8192);
    expect(encodedHeight).toBeLessThanOrEqual(8192);
    expect(encodedWidth * encodedHeight).toBeLessThanOrEqual(16777216);
    expect(result.imageOutput).toEqual({ width: encodedWidth, height: encodedHeight, limited: true });
    expect(allocatedWidth).toBe(0);
    expect(allocatedHeight).toBe(0);
  });

  it('rejects an oversized raster header before assigning Image.src', async () => {
    let startedDecoding = false;
    vi.stubGlobal('Image', class {
      onload: () => void = () => {};
      naturalWidth = 10;
      naturalHeight = 10;
      set src(_value: string) {
        startedDecoding = true;
        queueMicrotask(() => this.onload());
      }
    });
    const bytes = new Uint8Array(24);
    const header = new DataView(bytes.buffer);
    header.setUint32(0, 0x89504e47);
    header.setUint32(4, 0x0d0a1a0a);
    header.setUint32(16, 20000);
    header.setUint32(20, 20000);
    await expect(convertUniversalFile(new File([bytes], 'oversized.png', { type: 'image/png' }), 'jpg')).rejects.toThrow(/exceed maximum allowable size/);
    expect(startedDecoding).toBe(false);
  });

  it('rejects conversion when the browser returns a mismatched MIME type (e.g. unsupported WebP)', async () => {
    const mockCanvas = {
      width: 100,
      height: 100,
      getContext: () => ({
        fillStyle: '',
        fillRect: vi.fn(),
        drawImage: vi.fn(),
      }),
      toBlob: (callback: (blob: Blob | null) => void) => {
        // Browser does not support WebP, falls back to image/png
        callback(new Blob(['png_fallback'], { type: 'image/png' }));
      },
    };

    vi.stubGlobal('document', {
      createElement: (tagName: string) => {
        if (tagName === 'canvas') return mockCanvas;
        return {};
      },
    });

    const file = new File(['data'], 'test.png', { type: 'image/png' });
    await expect(convertUniversalFile(file, 'webp')).rejects.toThrow(/Browser returned image\/png instead of requested image\/webp/);
  });

  it.each(['draw', 'encode'])('rejects a canvas %s exception instead of hanging', async (stage) => {
    const fail = () => { throw new Error(`Canvas ${stage} failed`); };
    vi.stubGlobal('document', {
      createElement: () => ({
        width: 0,
        height: 0,
        getContext: () => ({ drawImage: stage === 'draw' ? fail : vi.fn() }),
        toBlob: fail,
      }),
    });
    const file = new File(['data'], 'test.jpg', { type: 'image/jpeg' });
    await expect(convertUniversalFile(file, 'png')).rejects.toThrow(`Canvas ${stage} failed`);
  });

  it('does not start conversion when its signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    const onStage = vi.fn();
    await expect(convertUniversalFile(new File(['data'], 'photo.png'), 'pdf', undefined, { signal: controller.signal, onStage })).rejects.toMatchObject({ name: 'AbortError' });
    expect(convertImageToPdf).not.toHaveBeenCalled();
    expect(onStage).not.toHaveBeenCalled();
  });

  it('discards a PDF result that finishes after stopping', async () => {
    const controller = new AbortController();
    let finish!: (blob: Blob) => void;
    vi.mocked(convertImageToPdf).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const stages: string[] = [];
    const request = convertUniversalFile(new File(['data'], 'photo.png'), 'pdf', undefined, { signal: controller.signal, onStage: (stage) => stages.push(stage) });
    expect(convertImageToPdf).toHaveBeenCalledWith(expect.any(File), { signal: controller.signal, onStage: expect.any(Function) });
    controller.abort();
    const rejection = expect(request).rejects.toMatchObject({ name: 'AbortError' });
    finish(new Blob(['late'], { type: 'application/pdf' }));
    await rejection;
    expect(stages).toEqual(['Reading file…', 'Preparing PDF…']);
  });

  it('reports raster stages without claiming measured time progress', async () => {
    const stages: string[] = [];
    await convertUniversalFile(new File(['data'], 'photo.jpg'), 'png', undefined, { onStage: (stage) => stages.push(stage) });
    expect(stages).toEqual(['Reading file…', 'Reading image…', 'Preparing download…']);
  });

  it('discards a stopped raster export with image settings and releases its resources', async () => {
    const controller = new AbortController();
    let finish!: (blob: Blob | null) => void;
    const canvas = {
      width: 0,
      height: 0,
      getContext: () => ({ drawImage: vi.fn() }),
      toBlob: vi.fn((callback: (blob: Blob | null) => void) => { finish = callback; }),
    };
    const revokeObjectURL = vi.fn();
    vi.stubGlobal('URL', { createObjectURL: () => 'blob:stopped', revokeObjectURL });
    vi.stubGlobal('document', { createElement: () => canvas });
    const onProgress = vi.fn();
    const request = convertUniversalFile(new File(['data'], 'photo.jpg'), 'png', onProgress,
      { image: { width: 50 }, signal: controller.signal });
    await vi.waitFor(() => expect(canvas.toBlob).toHaveBeenCalled());
    expect(canvas.width).toBe(50);
    expect(canvas.height).toBe(50);
    controller.abort();
    const rejection = expect(request).rejects.toMatchObject({ name: 'AbortError' });
    await rejection;
    expect(onProgress).not.toHaveBeenCalledWith(100);
    expect(canvas.width).toBe(0);
    expect(canvas.height).toBe(0);
    expect(revokeObjectURL).toHaveBeenCalledExactlyOnceWith('blob:stopped');
    finish(new Blob(['late'], { type: 'image/png' }));
    await Promise.resolve();
    expect(onProgress).not.toHaveBeenCalledWith(100);
    expect(revokeObjectURL).toHaveBeenCalledTimes(1);
  });

  it.each(['context', 'draw', 'encode', 'empty', 'mime'])('releases resources after canvas %s failure', async (stage) => {
    const fail = () => { throw new Error(`Canvas ${stage} failed`); };
    const canvas = {
      width: 0,
      height: 0,
      getContext: () => stage === 'context' ? null : { drawImage: stage === 'draw' ? fail : vi.fn() },
      toBlob: stage === 'encode' ? fail : (callback: (blob: Blob | null) => void) => callback(stage === 'empty' ? null : new Blob(['wrong'], { type: 'image/jpeg' })),
    };
    const revokeObjectURL = vi.fn();
    vi.stubGlobal('URL', { createObjectURL: () => 'blob:failure', revokeObjectURL });
    vi.stubGlobal('document', {
      createElement: () => canvas,
    });
    const file = new File(['data'], 'test.jpg', { type: 'image/jpeg' });
    await expect(convertUniversalFile(file, 'png')).rejects.toThrow();
    expect(canvas.width).toBe(0);
    expect(canvas.height).toBe(0);
    expect(revokeObjectURL).toHaveBeenCalledExactlyOnceWith('blob:failure');
  });

  it('rejects invalid export settings before allocating an image URL', async () => {
    const createObjectURL = vi.fn();
    vi.stubGlobal('URL', { createObjectURL, revokeObjectURL: vi.fn() });
    await expect(convertUniversalFile(new File(['data'], 'test.png'), 'jpg', undefined, { image: { width: 0 } })).rejects.toThrow(/Width/);
    expect(createObjectURL).not.toHaveBeenCalled();
  });

  it.each(['jpg', 'webp', 'png'])('passes applicable quality and dimensions to the %s encoder', async (target) => {
    const context = { fillStyle: '', fillRect: vi.fn(), drawImage: vi.fn() };
    const toBlob = vi.fn((callback: (blob: Blob | null) => void, mime: string) => callback(new Blob(['image'], { type: mime })));
    const canvas = { width: 0, height: 0, getContext: () => context, toBlob };
    vi.stubGlobal('document', { createElement: () => canvas });
    const result = await convertUniversalFile(new File(['data'], 'test.png'), target, undefined,
      { image: { width: 50, quality: 0.75, background: '#ff0000' } });
    expect(result.imageOutput).toEqual({ width: 50, height: 50, limited: false });
    expect(toBlob).toHaveBeenCalledWith(expect.any(Function), target === 'jpg' ? 'image/jpeg' : `image/${target}`, target === 'png' ? undefined : 0.75);
    expect(context.fillRect).toHaveBeenCalledTimes(target === 'jpg' ? 1 : 0);
    if (target === 'jpg') expect(context.fillStyle).toBe('#ff0000');
    expect(canvas.width).toBe(0);
    expect(canvas.height).toBe(0);
  });

  it('releases the source URL when decoding fails', async () => {
    const revokeObjectURL = vi.fn();
    vi.stubGlobal('URL', { createObjectURL: () => 'blob:decode', revokeObjectURL });
    vi.stubGlobal('Image', class {
      onerror: () => void = () => {};
      set src(_value: string) { queueMicrotask(() => this.onerror()); }
    });
    await expect(convertUniversalFile(new File(['data'], 'test.png'), 'jpg')).rejects.toThrow('Failed to load image file');
    expect(revokeObjectURL).toHaveBeenCalledExactlyOnceWith('blob:decode');
  });
});

describe('raster callback cancellation lifecycle', () => {
  function setup(srcThrows = false) {
    vi.clearAllMocks();
    const controller = new AbortController();
    const addListener = vi.spyOn(controller.signal, 'addEventListener');
    const removeListener = vi.spyOn(controller.signal, 'removeEventListener');
    const sourceRemoved = vi.fn();
    let load!: () => void;
    let failLoad!: () => void;
    let finishEncode!: (blob: Blob | null) => void;
    const image = {
      onload: null as (() => void) | null,
      onerror: null as (() => void) | null,
      naturalWidth: 100,
      naturalHeight: 80,
      set src(_url: string) {
        load = this.onload!;
        failLoad = this.onerror!;
        if (srcThrows) throw new Error('Source assignment failed');
      },
      removeAttribute: sourceRemoved,
    };
    const context = { fillStyle: '', fillRect: vi.fn(), drawImage: vi.fn() };
    const canvas = {
      width: 0,
      height: 0,
      getContext: vi.fn(() => context),
      toBlob: vi.fn((callback: (blob: Blob | null) => void) => { finishEncode = callback; }),
    };
    const createElement = vi.fn(() => canvas);
    const revokeObjectURL = vi.fn();
    vi.stubGlobal('Image', class { constructor() { return image; } });
    vi.stubGlobal('document', { createElement });
    vi.stubGlobal('URL', { createObjectURL: () => 'blob:raster', revokeObjectURL });
    const onProgress = vi.fn();
    const onStage = vi.fn();
    const outcome = vi.fn();
    const request = convertUniversalFile(new File(['data'], 'photo.png'), 'webp', onProgress,
      { signal: controller.signal, onStage, image: { width: 50, quality: 0.75 } });
    // Attach both handlers immediately so a prompt abort cannot be unhandled.
    const observed = request.then(
      (result) => { outcome('resolved', result); return result; },
      (reason: unknown) => { outcome('rejected', reason); return undefined; },
    );
    const expectListenersReleased = (count: number) => {
      expect(addListener).toHaveBeenCalledTimes(count);
      expect(removeListener).toHaveBeenCalledTimes(count);
      for (const [event, listener] of addListener.mock.calls) {
        expect(event).toBe('abort');
        expect(removeListener).toHaveBeenCalledWith('abort', listener);
      }
    };
    const expectCleaned = () => {
      expect(image.onload).toBeNull();
      expect(image.onerror).toBeNull();
      expect(sourceRemoved).toHaveBeenCalledExactlyOnceWith('src');
      expect(revokeObjectURL).toHaveBeenCalledExactlyOnceWith('blob:raster');
      expect(canvas.width).toBe(0);
      expect(canvas.height).toBe(0);
    };
    return {
      controller, canvas, context, image, createElement, onProgress, onStage, outcome, observed,
      expectListenersReleased, expectCleaned,
      ready: () => vi.waitFor(() => expect(load).toBeTypeOf('function')),
      load: () => load(), failLoad: () => failLoad(), finishEncode: (blob: Blob | null) => finishEncode(blob),
    };
  }

  it.each(['decode', 'encode'] as const)('settles an abort during pending %s before its callback and ignores late callbacks', async (pending) => {
    const probe = setup();
    await probe.ready();
    if (pending === 'encode') {
      probe.load();
      await vi.waitFor(() => expect(probe.canvas.toBlob).toHaveBeenCalledOnce());
      expect(probe.canvas.width).toBe(50);
      expect(probe.canvas.height).toBe(40);
    }
    const reason = new Error(`Stopped during ${pending}`);
    probe.controller.abort(reason);
    // Do not release the callback to make cancellation settle.
    await vi.waitFor(() => expect(probe.outcome).toHaveBeenCalledExactlyOnceWith('rejected', reason));
    await probe.observed;
    probe.expectCleaned();
    probe.expectListenersReleased(pending === 'decode' ? 1 : 2);
    const stages = probe.onStage.mock.calls.slice();
    if (pending === 'decode') {
      probe.load();
      probe.failLoad();
    } else {
      probe.finishEncode(new Blob(['late'], { type: 'image/webp' }));
      probe.finishEncode(null);
    }
    await Promise.resolve();
    await Promise.resolve();
    expect(probe.outcome).toHaveBeenCalledExactlyOnceWith('rejected', reason);
    expect(probe.onProgress).not.toHaveBeenCalledWith(100);
    expect(probe.onStage.mock.calls).toEqual(stages);
    if (pending === 'decode') expect(probe.createElement).not.toHaveBeenCalled();
    probe.expectCleaned();
    probe.expectListenersReleased(pending === 'decode' ? 1 : 2);
  });

  it.each([null, 0, 'stop', undefined])('preserves the prescribed abort reason %s', async (reason) => {
    const probe = setup();
    await probe.ready();
    probe.controller.abort(reason);
    await vi.waitFor(() => expect(probe.outcome).toHaveBeenCalledExactlyOnceWith('rejected', probe.controller.signal.reason));
    await probe.observed;
    if (reason === undefined) expect(probe.controller.signal.reason).toMatchObject({ name: 'AbortError' });
    probe.expectCleaned();
    probe.expectListenersReleased(1);
  });

  it('uses an AbortError when an aborted signal exposes no reason', async () => {
    const probe = setup();
    await probe.ready();
    Object.defineProperty(probe.controller.signal, 'reason', { value: undefined });
    probe.controller.abort();
    await vi.waitFor(() => expect(probe.outcome).toHaveBeenCalledExactlyOnceWith('rejected', expect.objectContaining({ name: 'AbortError' })));
    await probe.observed;
    probe.expectCleaned();
    probe.expectListenersReleased(1);
  });

  it.each(['decode', 'encode'] as const)('keeps the abort guard after a %s callback has resolved', async (completed) => {
    const probe = setup();
    await probe.ready();
    if (completed === 'encode') {
      probe.load();
      await vi.waitFor(() => expect(probe.canvas.toBlob).toHaveBeenCalledOnce());
      probe.finishEncode(new Blob(['encoded'], { type: 'image/webp' }));
    } else {
      probe.load();
    }
    const reason = new Error('Stopped before the await continuation');
    probe.controller.abort(reason);
    await probe.observed;
    expect(probe.outcome).toHaveBeenCalledExactlyOnceWith('rejected', reason);
    expect(probe.onProgress).not.toHaveBeenCalledWith(100);
    probe.expectCleaned();
    probe.expectListenersReleased(completed === 'decode' ? 1 : 2);
  });

  it.each(['success', 'decode error', 'src throw', 'encode throw', 'empty', 'mime'] as const)('cleans listeners and resources after %s', async (result) => {
    const probe = setup(result === 'src throw');
    await probe.ready();
    if (result === 'decode error') {
      probe.failLoad();
    } else if (result !== 'src throw') {
      if (result === 'encode throw') probe.canvas.toBlob.mockImplementationOnce(() => { throw new Error('Encode failed'); });
      probe.load();
      await vi.waitFor(() => expect(probe.canvas.toBlob).toHaveBeenCalledOnce());
      if (result !== 'encode throw') {
        probe.finishEncode(result === 'empty' ? null : new Blob(['encoded'], { type: result === 'mime' ? 'image/png' : 'image/webp' }));
      }
    }
    const converted = await probe.observed;
    if (result === 'success') {
      expect(converted?.mimeType).toBe('image/webp');
      expect(converted?.filename).toBe('photo.webp');
      expect(converted?.imageOutput).toEqual({ width: 50, height: 40, limited: false });
      expect(probe.canvas.toBlob).toHaveBeenCalledWith(expect.any(Function), 'image/webp', 0.75);
      expect(probe.onProgress).toHaveBeenCalledWith(100);
    } else {
      const message = {
        'decode error': 'Failed to load image file',
        'src throw': 'Source assignment failed',
        'encode throw': 'Encode failed',
        empty: 'Failed to convert image to webp',
        mime: 'Browser returned image/png instead of requested image/webp',
      }[result];
      expect(probe.outcome).toHaveBeenCalledExactlyOnceWith('rejected', expect.objectContaining({ message: expect.stringContaining(message) }));
      expect(probe.onProgress).not.toHaveBeenCalledWith(100);
    }
    probe.expectCleaned();
    probe.expectListenersReleased(result === 'decode error' || result === 'src throw' ? 1 : 2);
    const outcome = probe.outcome.mock.calls.slice();
    probe.controller.abort(new Error('Too late'));
    probe.load();
    probe.failLoad();
    await Promise.resolve();
    expect(probe.outcome.mock.calls).toEqual(outcome);
    probe.expectCleaned();
  });
});
