import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  convertImageToPdf,
  convertPdfToImage,
  convertPdfToSvg,
  convertSvgToPdf,
  getPdfPageCount,
} from './pdfConverter';
import { pngPdfWorkerClient } from '../workers/pngPdfWorkerClient';
import { traceWorkerClient } from '../workers/traceWorkerClient';
import { rasterizeSvgToBlob } from './svgRasterizer';

let mockViewportDimensions = { width: 100, height: 100 };
let mockEmbeddedDimensions = { width: 100, height: 100 };

const { mockEmbedPng, mockEmbedJpg, mockRender, mockLoadingDestroy } = vi.hoisted(() => ({
  mockEmbedPng: vi.fn(),
  mockEmbedJpg: vi.fn(),
  mockRender: vi.fn(),
  mockLoadingDestroy: vi.fn(),
}));

function pngBytes(width = 100, height = 100) {
  const bytes = new Uint8Array(Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jR9sAAAAASUVORK5CYII=',
    'base64',
  ));
  const view = new DataView(bytes.buffer);
  view.setUint32(16, width);
  view.setUint32(20, height);
  return bytes;
}

vi.mock('pdfjs-dist', () => ({
  GlobalWorkerOptions: { workerSrc: '' },
  getDocument: () => ({
    promise: Promise.resolve({
      numPages: 1,
      destroy: vi.fn(),
      getPage: () =>
        Promise.resolve({
          getViewport: ({ scale = 1.0 }: { scale?: number } = {}) => ({
            width: mockViewportDimensions.width * scale,
            height: mockViewportDimensions.height * scale,
          }),
          render: mockRender,
        }),
    }),
    destroy: mockLoadingDestroy,
  }),
}));

vi.mock('pdf-lib', () => ({
  concatTransformationMatrix: vi.fn(),
  pushGraphicsState: vi.fn(),
  popGraphicsState: vi.fn(),
  PDFDocument: {
    create: async () => ({
      setTitle: vi.fn(),
      setAuthor: vi.fn(),
      setCreator: vi.fn(),
      setProducer: vi.fn(),
      setCreationDate: vi.fn(),
      setModificationDate: vi.fn(),
      embedPng: mockEmbedPng,
      embedJpg: mockEmbedJpg,
      addPage: () => ({
        drawImage: vi.fn(),
      }),
      save: async () => new Uint8Array([37, 80, 68, 70]), // %PDF
    }),
  },
}));

vi.mock('../workers/traceWorkerClient', () => ({
  traceWorkerClient: {
    traceColor: vi.fn(async () => ({ svg: '<svg></svg>' })),
  },
}));

// Exercise the real PNG builder while replacing only its browser worker transport.
vi.mock('../workers/pngPdfWorkerClient', () => ({
  pngPdfWorkerClient: {
    convert: vi.fn(async (file: Blob, options: { onStage?: (stage: string) => void }) => {
      const { buildPngPdf } = await import('./pngPdf');
      return new Blob([await buildPngPdf(file, options?.onStage)], { type: 'application/pdf' });
    }),
  },
}));

vi.mock('./svgRasterizer', () => ({
  rasterizeSvgToBlob: vi.fn(async () => new Blob([pngBytes()], { type: 'image/png' })),
}));

function installImageMock(loads = true) {
  const image = {
    naturalWidth: 100,
    naturalHeight: 100,
    onload: null as (() => void) | null,
    onerror: null as (() => void) | null,
    removeAttribute: vi.fn(),
    set src(_value: string) {
      queueMicrotask(() => loads ? this.onload?.() : this.onerror?.());
    },
  };
  vi.stubGlobal('Image', vi.fn(function () { return image; }));
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:pdf-image-test');
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
  return image;
}

describe('pdfConverter', () => {
  beforeEach(() => {
    vi.stubGlobal('window', { location: { href: 'http://localhost/' } });
    mockViewportDimensions = { width: 100, height: 100 };
    mockEmbeddedDimensions = { width: 100, height: 100 };
    mockEmbedPng.mockReset().mockImplementation(async () => ({ ...mockEmbeddedDimensions }));
    mockEmbedJpg.mockReset().mockImplementation(async () => ({ ...mockEmbeddedDimensions }));
    mockRender.mockReset().mockImplementation(() => ({ promise: Promise.resolve() }));
    mockLoadingDestroy.mockReset().mockResolvedValue(undefined);
    const context = {
      fillStyle: '',
      fillRect: vi.fn(),
      drawImage: vi.fn(),
    };
    const mockCanvas = {
      width: 0,
      height: 0,
      getContext: () => context,
      toBlob: (callback: (blob: Blob | null) => void, mimeType?: string) => {
        callback(new Blob([pngBytes()], { type: mimeType || 'image/png' }));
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
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it.each(['image/webp', 'image/bmp'])('uses the PDF worker after normalizing %s', async (type) => {
    installImageMock();
    const controller = new AbortController();
    const options = { signal: controller.signal, onStage: vi.fn() };
    vi.mocked(pngPdfWorkerClient.convert).mockClear();
    await convertImageToPdf(new Blob(['image'], { type }), options);
    expect(pngPdfWorkerClient.convert).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ type: 'image/png' }), options,
    );
  });

  it('does not dispatch a normalized image after cancellation during encoding', async () => {
    installImageMock();
    const controller = new AbortController();
    vi.mocked(pngPdfWorkerClient.convert).mockClear();
    vi.spyOn(document.createElement('canvas'), 'toBlob').mockImplementation((callback) => {
      controller.abort();
      callback(new Blob([pngBytes()], { type: 'image/png' }));
    });
    await expect(convertImageToPdf(new Blob(['image'], { type: 'image/webp' }), { signal: controller.signal }))
      .rejects.toMatchObject({ name: 'AbortError' });
    expect(pngPdfWorkerClient.convert).not.toHaveBeenCalled();
  });

  it('converts SVG content to PDF blob', async () => {
    const pdfBlob = await convertSvgToPdf('<svg></svg>');
    expect(pdfBlob).toBeInstanceOf(Blob);
    expect(pdfBlob.type).toBe('application/pdf');
  });

  it('passes the available SVG signal without changing PNG rasterization settings', async () => {
    const options = { signal: new AbortController().signal, onStage: vi.fn() };
    vi.mocked(rasterizeSvgToBlob).mockClear();
    vi.mocked(pngPdfWorkerClient.convert).mockClear();
    await convertSvgToPdf('<svg />', options);
    expect(rasterizeSvgToBlob).toHaveBeenCalledExactlyOnceWith('<svg />', { signal: options.signal, scale: 2, format: 'png' });
    expect(pngPdfWorkerClient.convert).toHaveBeenCalledExactlyOnceWith(expect.any(Blob), options);
  });

  it('does not rasterize an already stopped SVG or dispatch a stopped PNG to the PDF worker', async () => {
    const controller = new AbortController();
    const reason = new Error('Stopped SVG PDF');
    controller.abort(reason);
    vi.mocked(rasterizeSvgToBlob).mockClear();
    vi.mocked(pngPdfWorkerClient.convert).mockClear();
    await expect(convertSvgToPdf('<svg />', { signal: controller.signal })).rejects.toBe(reason);
    expect(rasterizeSvgToBlob).not.toHaveBeenCalled();
    const active = new AbortController();
    vi.mocked(rasterizeSvgToBlob).mockImplementationOnce(async () => {
      active.abort(reason);
      return new Blob([pngBytes()], { type: 'image/png' });
    });
    await expect(convertSvgToPdf('<svg />', { signal: active.signal })).rejects.toBe(reason);
    expect(pngPdfWorkerClient.convert).not.toHaveBeenCalled();
  });

  it('converts image file to PDF blob', async () => {
    const file = new File([pngBytes()], 'test.png', { type: 'image/png' });
    const pdfBlob = await convertImageToPdf(file);
    expect(pdfBlob).toBeInstanceOf(Blob);
    expect(pdfBlob.type).toBe('application/pdf');
    expect(mockEmbedPng).toHaveBeenCalledOnce();
  });

  it('rejects oversized GIF headers before image decoding or PDF embedding', async () => {
    const imageConstructor = vi.fn();
    vi.stubGlobal('Image', imageConstructor);
    const bytes = new Uint8Array(10);
    bytes.set([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]);
    const view = new DataView(bytes.buffer);
    view.setUint16(6, 20000, true);
    view.setUint16(8, 20000, true);
    await expect(convertImageToPdf(new Blob([bytes], { type: 'image/gif' }))).rejects.toThrow(/exceed maximum allowable size/);
    expect(imageConstructor).not.toHaveBeenCalled();
    expect(mockEmbedPng).not.toHaveBeenCalled();
    expect(mockEmbedJpg).not.toHaveBeenCalled();
  });

  it.each([
    [8193, 1],
    [1, 8193],
    [4097, 4096],
  ])('rejects a %ix%i PNG before invoking the decoder', async (width, height) => {
    const file = new File([pngBytes(width, height)], 'oversized.png', { type: 'image/png' });
    await expect(convertImageToPdf(file)).rejects.toThrow(/exceeds the browser canvas limits/);
    expect(mockEmbedPng).not.toHaveBeenCalled();
  });

  it.each([0, 1, 24, 32])('rejects a truncated PNG (%i bytes) before invoking the decoder', async (length) => {
    const file = new File([pngBytes().slice(0, length)], 'truncated.png', { type: 'image/png' });
    await expect(convertImageToPdf(file)).rejects.toThrow(/Invalid PNG structure/);
    expect(mockEmbedPng).not.toHaveBeenCalled();
  });

  it('rejects invalid signatures and zero dimensions before invoking the decoder', async () => {
    for (const bytes of [new Uint8Array(45), pngBytes(0, 100), pngBytes(100, 0)]) {
      await expect(convertImageToPdf(new Blob([bytes], { type: 'image/png' }))).rejects.toThrow();
    }
    expect(mockEmbedPng).not.toHaveBeenCalled();
  });

  it('rejects duplicate headers that could override validated dimensions', async () => {
    const original = pngBytes();
    const duplicateHeader = pngBytes(10000, 10000).slice(8, 33);
    const bytes = new Uint8Array(original.length + duplicateHeader.length);
    bytes.set(original.slice(0, -12));
    bytes.set(duplicateHeader, original.length - 12);
    bytes.set(original.slice(-12), original.length - 12 + duplicateHeader.length);
    await expect(convertImageToPdf(new Blob([bytes], { type: 'image/png' }))).rejects.toThrow(/Invalid PNG structure/);
    expect(mockEmbedPng).not.toHaveBeenCalled();
  });

  it.each([0x6163544c, 0x6663544c, 0x66644154])('rejects animation chunks (%i) before invoking the decoder', async (type) => {
    const bytes = pngBytes();
    new DataView(bytes.buffer).setUint32(37, type);
    await expect(convertImageToPdf(new Blob([bytes], { type: 'image/png' }))).rejects.toThrow(/Animated PNGs are not supported/);
    expect(mockEmbedPng).not.toHaveBeenCalled();
  });

  it('rejects image file to PDF conversion when decoded image exceeds canvas budget', async () => {
    mockEmbeddedDimensions = { width: 10000, height: 10000 };
    const file = new File([pngBytes()], 'huge.png', { type: 'image/png' });
    await expect(convertImageToPdf(file)).rejects.toThrow(
      /Image for PDF exceeds the browser canvas limits/
    );
    mockEmbeddedDimensions = { width: 100, height: 100 };
  });

  it('converts PDF to image', async () => {
    const canvas = document.createElement('canvas');
    const mockFile = new File(['fake_pdf'], 'test.pdf', { type: 'application/pdf' });
    const imageBlob = await convertPdfToImage(mockFile, 'png', 1);
    expect(imageBlob).toBeInstanceOf(Blob);
    expect(canvas.width).toBe(0);
    expect(canvas.height).toBe(0);
    expect(mockLoadingDestroy).toHaveBeenCalledOnce();
  });

  it('rejects an already cancelled PDF conversion before reading the file', async () => {
    const controller = new AbortController();
    controller.abort();
    const file = new File(['pdf'], 'page.pdf');
    const read = vi.spyOn(file, 'arrayBuffer');
    await expect(convertPdfToImage(file, 'png', 1, controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(read).not.toHaveBeenCalled();
    expect(mockRender).not.toHaveBeenCalled();
  });

  it.each(['image', 'svg'])('cancels an active PDF render for %s output and permits retry', async (output) => {
    const controller = new AbortController();
    const remove = vi.spyOn(controller.signal, 'removeEventListener');
    const canvas = document.createElement('canvas');
    const encode = vi.spyOn(canvas, 'toBlob');
    let started!: () => void;
    const rendering = new Promise<void>((resolve) => { started = resolve; });
    let rejectRender!: (error: Error) => void;
    const promise = new Promise<void>((_resolve, reject) => { rejectRender = reject; });
    const cancel = vi.fn(() => rejectRender(new Error('PDF.js render cancelled')));
    mockRender.mockImplementationOnce(() => {
      started();
      return { promise, cancel };
    });
    const file = new File(['pdf'], 'page.pdf');
    const result = output === 'svg'
      ? convertPdfToSvg(file, 1, { signal: controller.signal })
      : convertPdfToImage(file, 'png', 1, controller.signal);
    const rejected = expect(result).rejects.toMatchObject({ name: 'AbortError' });
    await rendering;
    controller.abort();
    await rejected;
    expect(cancel).toHaveBeenCalledOnce();
    expect(mockLoadingDestroy).toHaveBeenCalledOnce();
    expect(encode).not.toHaveBeenCalled();
    expect(canvas.width).toBe(0);
    expect(canvas.height).toBe(0);
    expect(remove).toHaveBeenCalledWith('abort', expect.any(Function));
    await expect(convertPdfToImage(file, 'png')).resolves.toBeInstanceOf(Blob);
  });

  it('discards an encoded PDF page if cancellation occurs during encoding', async () => {
    const controller = new AbortController();
    const canvas = document.createElement('canvas');
    mockRender.mockImplementationOnce(() => ({ promise: Promise.resolve(), cancel: vi.fn() }));
    vi.spyOn(canvas, 'toBlob').mockImplementation((callback) => {
      controller.abort();
      callback(new Blob(['png'], { type: 'image/png' }));
    });
    await expect(convertPdfToImage(new File(['pdf'], 'page.pdf'), 'png', 1, controller.signal))
      .rejects.toMatchObject({ name: 'AbortError' });
    expect(mockLoadingDestroy).toHaveBeenCalledOnce();
    expect(canvas.width).toBe(0);
  });

  it.each(['context', 'render', 'encode', 'empty', 'mime'])('releases the PDF render canvas after %s failure', async (stage) => {
    const canvas = document.createElement('canvas');
    if (stage === 'context') {
      vi.spyOn(canvas, 'getContext').mockReturnValue(null);
    } else if (stage === 'render') {
      mockRender.mockImplementation(() => ({ promise: Promise.reject(new Error('Rendering failed')) }));
    } else if (stage === 'encode') {
      vi.spyOn(canvas, 'toBlob').mockImplementation(() => { throw new Error('Encoding failed'); });
    } else {
      vi.spyOn(canvas, 'toBlob').mockImplementation((callback) => {
        callback(stage === 'empty' ? null : new Blob(['jpeg'], { type: 'image/jpeg' }));
      });
    }

    await expect(convertPdfToImage(new File(['pdf'], 'page.pdf'), 'png')).rejects.toThrow();
    expect(canvas.width).toBe(0);
    expect(canvas.height).toBe(0);
    expect(mockLoadingDestroy).toHaveBeenCalledOnce();
  });

  it('releases the image and canvas after PNG encoding for PDF embedding', async () => {
    const image = installImageMock();
    const canvas = document.createElement('canvas');
    const encode = vi.spyOn(canvas, 'toBlob').mockImplementation((callback) => {
      expect(canvas.width).toBe(100);
      expect(canvas.height).toBe(100);
      callback(new Blob([pngBytes()], { type: 'image/png' }));
    });

    await expect(convertImageToPdf(new Blob(['raster'], { type: 'image/webp' }))).resolves.toBeInstanceOf(Blob);
    expect(encode).toHaveBeenCalledOnce();
    expect(mockEmbedPng).toHaveBeenCalledOnce();
    expect(canvas.width).toBe(0);
    expect(canvas.height).toBe(0);
    expect(URL.revokeObjectURL).toHaveBeenCalledExactlyOnceWith('blob:pdf-image-test');
    expect(image.onload).toBeNull();
    expect(image.onerror).toBeNull();
    expect(image.removeAttribute).toHaveBeenCalledExactlyOnceWith('src');
  });

  it.each(['draw', 'encode'])('rejects a thrown image %s error and releases PDF embedding resources', async (stage) => {
    const image = installImageMock();
    const canvas = document.createElement('canvas');
    const error = new Error(`${stage} failed`);
    if (stage === 'draw') {
      vi.spyOn(canvas.getContext('2d')!, 'drawImage').mockImplementation(() => { throw error; });
    } else {
      vi.spyOn(canvas, 'toBlob').mockImplementation(() => { throw error; });
    }

    await expect(convertImageToPdf(new Blob(['raster'], { type: 'image/webp' }))).rejects.toBe(error);
    expect(mockEmbedPng).not.toHaveBeenCalled();
    expect(canvas.width).toBe(0);
    expect(canvas.height).toBe(0);
    expect(URL.revokeObjectURL).toHaveBeenCalledExactlyOnceWith('blob:pdf-image-test');
    expect(image.onload).toBeNull();
    expect(image.onerror).toBeNull();
    expect(image.removeAttribute).toHaveBeenCalledExactlyOnceWith('src');
  });

  it.each(['decode', 'dimensions', 'context', 'empty'])('cleans up after an image %s failure during PDF embedding', async (stage) => {
    const image = installImageMock(stage !== 'decode');
    const canvas = document.createElement('canvas');
    if (stage === 'dimensions') image.naturalWidth = 20_000;
    if (stage === 'context') vi.spyOn(canvas, 'getContext').mockReturnValue(null);
    if (stage === 'empty') vi.spyOn(canvas, 'toBlob').mockImplementation((callback) => callback(null));

    await expect(convertImageToPdf(new Blob(['raster'], { type: 'image/webp' }))).rejects.toThrow();
    expect(mockEmbedPng).not.toHaveBeenCalled();
    expect(canvas.width).toBe(0);
    expect(canvas.height).toBe(0);
    expect(URL.revokeObjectURL).toHaveBeenCalledExactlyOnceWith('blob:pdf-image-test');
    expect(image.onload).toBeNull();
    expect(image.onerror).toBeNull();
    expect(image.removeAttribute).toHaveBeenCalledExactlyOnceWith('src');
  });

  it('converts PDF to SVG', async () => {
    const mockFile = new File(['fake_pdf'], 'test.pdf', { type: 'application/pdf' });
    const svgBlob = await convertPdfToSvg(mockFile, 1);
    expect(svgBlob).toBeInstanceOf(Blob);
    expect(svgBlob.type).toBe('image/svg+xml');
    expect(traceWorkerClient.traceColor).toHaveBeenLastCalledWith(
      expect.any(File), expect.objectContaining({ maxResolution: 1024, numberOfColors: 8 }), undefined,
      { precision: 2, removeComments: true, removeMetadata: true, minify: false },
    );
  });

  it('retrieves PDF total page count', async () => {
    const mockFile = new File(['fake_pdf'], 'test.pdf', { type: 'application/pdf' });
    const count = await getPdfPageCount(mockFile);
    expect(count).toBe(1);
  });

  it('rejects when browser canvas returns a fallback MIME type for WebP', async () => {
    const mockFile = new File(['fake_pdf'], 'test.pdf', { type: 'application/pdf' });
    // Override canvas.toBlob to simulate browser fallback to image/png
    vi.stubGlobal('document', {
      createElement: () => ({
        getContext: () => ({ fillStyle: '', fillRect: vi.fn() }),
        toBlob: (callback: (b: Blob) => void) => {
          callback(new Blob(['png_bytes'], { type: 'image/png' }));
        },
      }),
    });

    await expect(convertPdfToImage(mockFile, 'webp', 1)).rejects.toThrow(
      /Browser does not support exporting PDF to webp/
    );
  });

  it('adaptively downscales large PDF pages without rejecting them before scaling', async () => {
    mockViewportDimensions = { width: 10000, height: 10000 };
    const mockFile = new File(['fake_pdf'], 'large.pdf', { type: 'application/pdf' });
    const imageBlob = await convertPdfToImage(mockFile, 'png', 1);
    expect(imageBlob).toBeInstanceOf(Blob);
    mockViewportDimensions = { width: 100, height: 100 };
  });

  it('adaptively downscales extremely large PDF pages below 0.01 scale without exceeding canvas budget', async () => {
    mockViewportDimensions = { width: 1_000_000, height: 1_000_000 };
    const mockFile = new File(['fake_pdf'], 'huge.pdf', { type: 'application/pdf' });
    const imageBlob = await convertPdfToImage(mockFile, 'png', 1);
    expect(imageBlob).toBeInstanceOf(Blob);
    mockViewportDimensions = { width: 100, height: 100 };
  });

  describe('PDF page export encoding cancellation', () => {
    const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
    const file = () => new File(['pdf'], 'page.pdf', { type: 'application/pdf' });
    function resources() {
      const canvases: Array<{
        width: number; height: number; writes: number[];
        deliver?: (blob: Blob | null) => void; fill: ReturnType<typeof vi.fn>;
        toBlob: ReturnType<typeof vi.fn>;
      }> = [];
      const tasks: Array<{ promise: Promise<void>; cancel: ReturnType<typeof vi.fn> }> = [];
      mockRender.mockImplementation(() => {
        const task = { promise: Promise.resolve(), cancel: vi.fn() };
        tasks.push(task); return task;
      });
      const create = vi.fn(() => {
        let width = 0, height = 0;
        const canvas = {
          writes: [] as number[], fill: vi.fn(),
          get width() { return width; }, set width(value: number) { width = value; this.writes.push(value); },
          get height() { return height; }, set height(value: number) { height = value; this.writes.push(value); },
          getContext: () => ({ fillStyle: '', fillRect: canvas.fill }),
          deliver: undefined as undefined | ((blob: Blob | null) => void),
          toBlob: vi.fn((callback: (blob: Blob | null) => void) => { canvas.deliver = callback; }),
        };
        canvases.push(canvas); return canvas;
      });
      vi.stubGlobal('document', { createElement: create });
      vi.mocked(traceWorkerClient.traceColor).mockClear();
      return { canvases, tasks, create };
    }
    const convert = (target: string, signal?: AbortSignal, onStage = vi.fn()) => target === 'svg'
      ? convertPdfToSvg(file(), 1, { signal, onStage })
      : convertPdfToImage(file(), target, 1, signal);

    it.each(['png', 'jpg', 'webp', 'svg'])('%s: abort settles before encode delivery and stale callbacks leave a separately held retry untouched', async (target) => {
      const r = resources(), controller = new AbortController(), retry = new AbortController();
      const add = vi.spyOn(controller.signal, 'addEventListener'), remove = vi.spyOn(controller.signal, 'removeEventListener');
      const retryRemove = vi.spyOn(retry.signal, 'removeEventListener');
      const reason = new Error('Stopped PDF export'), onStage = vi.fn();
      const outcomes: unknown[] = [], retryOutcomes: unknown[] = [];
      void convert(target, controller.signal, onStage).then((value) => outcomes.push(value), (error) => outcomes.push(error));
      await vi.waitFor(() => expect(r.canvases[0]?.deliver).toBeTypeOf('function'));
      const old = r.canvases[0], mime = target === 'jpg' ? 'image/jpeg' : `image/${target === 'svg' ? 'png' : target}`;
      const success = new Blob(['encoded'], { type: mime });
      controller.abort(reason); await flush();
      // No native callback has been released at this point.
      expect(outcomes).toEqual([reason]);
      expect(old.writes).toEqual([200, 200, 0, 0]);
      expect(r.tasks[0].cancel).toHaveBeenCalledOnce();
      expect(mockLoadingDestroy).toHaveBeenCalledOnce();
      expect(add).toHaveBeenCalledTimes(2);
      for (const [, listener] of add.mock.calls) {
        expect(remove.mock.calls.filter(([, removed]) => removed === listener)).toHaveLength(1);
      }
      expect(traceWorkerClient.traceColor).not.toHaveBeenCalled(); expect(onStage).not.toHaveBeenCalled();

      const next = convert(target, retry.signal, onStage);
      void next.then((value) => retryOutcomes.push(value), (error) => retryOutcomes.push(error));
      await vi.waitFor(() => expect(r.canvases[1]?.deliver).toBeTypeOf('function'));
      const before = r.canvases.map((canvas) => [...canvas.writes]);
      old.deliver!(new Blob(['wrong MIME'], { type: 'text/plain' }));
      old.deliver!(null); old.deliver!(success); old.deliver!(success); await flush();
      expect(outcomes).toEqual([reason]); expect(retryOutcomes).toEqual([]);
      expect(r.create).toHaveBeenCalledTimes(2); expect(mockRender).toHaveBeenCalledTimes(2);
      expect(r.canvases.map((canvas) => canvas.writes)).toEqual(before);
      expect(r.tasks[0].cancel).toHaveBeenCalledOnce(); expect(r.tasks[1].cancel).not.toHaveBeenCalled();
      expect(mockLoadingDestroy).toHaveBeenCalledOnce(); expect(retryRemove).not.toHaveBeenCalled();
      expect(traceWorkerClient.traceColor).not.toHaveBeenCalled(); expect(onStage).not.toHaveBeenCalled();

      r.canvases[1].deliver!(success);
      const result = await next;
      expect(result.type).toBe(target === 'svg' ? 'image/svg+xml' : mime);
      expect(retryOutcomes).toEqual([result]);
      expect(r.canvases[1].writes).toEqual([200, 200, 0, 0]);
      expect(mockLoadingDestroy).toHaveBeenCalledTimes(2); expect(retryRemove).toHaveBeenCalledTimes(2);
      if (target === 'svg') {
        expect(traceWorkerClient.traceColor).toHaveBeenCalledOnce();
        expect(onStage.mock.calls).toEqual([['Tracing shapes…'], ['Preparing download…']]);
      } else { expect(traceWorkerClient.traceColor).not.toHaveBeenCalled(); expect(onStage).not.toHaveBeenCalled(); }
      old.deliver!(null); old.deliver!(success); await flush();
      expect(mockLoadingDestroy).toHaveBeenCalledTimes(2);
      expect(r.canvases.map((canvas) => canvas.writes)).toEqual([[200, 200, 0, 0], [200, 200, 0, 0]]);
    });

    it.each([null, false, 0, ''])('preserves exact falsy reason %j while native encoding is held', async (reason) => {
      const r = resources(), controller = new AbortController(), outcomes: unknown[] = [];
      void convert('png', controller.signal).then((value) => outcomes.push(value), (error) => outcomes.push(error));
      await vi.waitFor(() => expect(r.canvases[0]?.deliver).toBeTypeOf('function'));
      controller.abort(reason); await flush();
      expect(outcomes).toEqual([reason]); expect(mockLoadingDestroy).toHaveBeenCalledOnce();
      expect(r.canvases[0].writes).toEqual([200, 200, 0, 0]);
    });

    it.each(['png', 'svg'])('%s: guards callback resolution immediately before abort', async (target) => {
      const r = resources(), controller = new AbortController(), reason = new Error('Stopped continuation');
      const outcomes: unknown[] = [], onStage = vi.fn();
      void convert(target, controller.signal, onStage).then((value) => outcomes.push(value), (error) => outcomes.push(error));
      await vi.waitFor(() => expect(r.canvases[0]?.deliver).toBeTypeOf('function'));
      r.canvases[0].deliver!(new Blob(['png'], { type: 'image/png' })); controller.abort(reason); await flush();
      expect(outcomes).toEqual([reason]); expect(traceWorkerClient.traceColor).not.toHaveBeenCalled();
      expect(onStage).not.toHaveBeenCalled(); expect(mockLoadingDestroy).toHaveBeenCalledOnce();
      expect(r.canvases[0].writes).toEqual([200, 200, 0, 0]);
    });

    it('shares the existing destruction promise between abort and finally', async () => {
      const r = resources(), controller = new AbortController(), outcomes: unknown[] = [];
      let finish!: () => void;
      mockLoadingDestroy.mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve; }));
      void convert('png', controller.signal).then((value) => outcomes.push(value), (error) => outcomes.push(error));
      await vi.waitFor(() => expect(r.canvases[0]?.deliver).toBeTypeOf('function'));
      controller.abort(); await flush();
      expect(mockLoadingDestroy).toHaveBeenCalledOnce(); expect(outcomes).toEqual([]);
      expect(r.canvases[0].writes).toEqual([200, 200, 0, 0]);
      finish(); await flush(); expect(outcomes).toEqual([controller.signal.reason]);
    });

    it.each([
      ['png', 'image/png', undefined], ['jpg', 'image/jpeg', 0.92],
      ['jpeg', 'image/jpeg', 0.92], ['webp', 'image/webp', 0.92],
    ] as const)('preserves no-signal %s MIME, quality and white JPEG backing', async (target, mime, quality) => {
      const r = resources(), result = convert(target);
      await vi.waitFor(() => expect(r.canvases[0]?.deliver).toBeTypeOf('function'));
      expect(r.canvases[0].toBlob).toHaveBeenCalledExactlyOnceWith(expect.any(Function), mime, quality);
      if (mime === 'image/jpeg') expect(r.canvases[0].fill).toHaveBeenCalledExactlyOnceWith(0, 0, 200, 200);
      else expect(r.canvases[0].fill).not.toHaveBeenCalled();
      const blob = new Blob(['native'], { type: mime }); r.canvases[0].deliver!(blob);
      await expect(result).resolves.toBe(blob);
      expect(r.canvases[0].writes).toEqual([200, 200, 0, 0]); expect(mockLoadingDestroy).toHaveBeenCalledOnce();
    });
  });

  describe('raster PDF normalization cancellation', () => {
    const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
    function resources() {
      const images: Array<{
        naturalWidth: number; naturalHeight: number; src: string;
        onload: null | (() => void); onerror: null | (() => void);
        removeAttribute: ReturnType<typeof vi.fn>;
      }> = [];
      const canvases: Array<{
        width: number; height: number; writes: number[];
        draw: ReturnType<typeof vi.fn>; toBlob: ReturnType<typeof vi.fn>;
        deliver?: (blob: Blob | null) => void;
      }> = [];
      const image = vi.fn(function () {
        const resource = { naturalWidth: 100, naturalHeight: 60, src: '', onload: null, onerror: null, removeAttribute: vi.fn() };
        resource.removeAttribute.mockImplementation(() => { resource.src = ''; });
        images.push(resource);
        return resource;
      });
      vi.stubGlobal('Image', image);
      const createUrl = vi.spyOn(URL, 'createObjectURL').mockImplementation(() => `blob:normalization-${images.length}`);
      const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
      const createCanvas = vi.fn(() => {
        let width = 0, height = 0;
        const canvas = {
          writes: [] as number[], draw: vi.fn(),
          get width() { return width; }, set width(value: number) { width = value; this.writes.push(value); },
          get height() { return height; }, set height(value: number) { height = value; this.writes.push(value); },
          getContext: () => ({ drawImage: canvas.draw }),
          deliver: undefined as undefined | ((blob: Blob | null) => void),
          toBlob: vi.fn((callback: (blob: Blob | null) => void) => { canvas.deliver = callback; }),
        };
        canvases.push(canvas);
        return canvas;
      });
      vi.stubGlobal('document', { createElement: createCanvas });
      return { images, canvases, image, createUrl, revoke, createCanvas };
    }
    beforeEach(() => {
      vi.mocked(pngPdfWorkerClient.convert).mockReset().mockResolvedValue(new Blob(['pdf'], { type: 'application/pdf' }));
    });

    for (const type of ['image/webp', 'image/bmp']) {
      it.each(['decode', 'encode'])(`${type}: rejects before held %s release and ignores old callbacks during a separately held retry`, async (phase) => {
        const r = resources();
        const stopped = new AbortController(), retry = new AbortController();
        const reason = new Error('Stopped normalization');
        const options = { signal: retry.signal, onStage: vi.fn() };
        const outcomes: unknown[] = [], retryOutcomes: unknown[] = [];
        const oldPng = new Blob(['old PNG'], { type: 'image/png' });
        const retryPng = new Blob(['retry PNG'], { type: 'image/png' });
        const old = convertImageToPdf(new Blob(['old'], { type }), { signal: stopped.signal });
        void old.then((value) => outcomes.push(value), (error) => outcomes.push(error));
        await vi.waitFor(() => expect(r.images).toHaveLength(1));
        const oldLoad = r.images[0].onload!, oldError = r.images[0].onerror!;
        if (phase === 'encode') {
          oldLoad(); await vi.waitFor(() => expect(r.canvases[0]?.deliver).toBeTypeOf('function'));
        }
        const oldEncode = r.canvases[0]?.deliver;
        stopped.abort(reason);
        await flush();
        // This assertion must run while neither old callback has been delivered.
        expect(outcomes).toEqual([reason]);
        expect(r.images[0].onload).toBeNull();
        expect(r.images[0].onerror).toBeNull();
        expect(r.images[0].removeAttribute).toHaveBeenCalledExactlyOnceWith('src');
        expect(r.revoke).toHaveBeenCalledExactlyOnceWith('blob:normalization-1');
        expect(r.canvases).toHaveLength(phase === 'encode' ? 1 : 0);
        if (oldEncode) expect(r.canvases[0].writes).toEqual([100, 60, 0, 0]);

        const next = convertImageToPdf(new Blob(['retry'], { type }), options);
        void next.then((value) => retryOutcomes.push(value), (error) => retryOutcomes.push(error));
        await vi.waitFor(() => expect(r.images).toHaveLength(2));
        const retryLoad = r.images[1].onload;
        if (phase === 'encode') {
          retryLoad!(); await vi.waitFor(() => expect(r.canvases[1]?.deliver).toBeTypeOf('function'));
        }
        const before = r.canvases.map((canvas) => [...canvas.writes]);
        oldLoad(); oldError(); oldLoad(); oldError();
        oldEncode?.(oldPng); oldEncode?.(null); oldEncode?.(oldPng);
        await flush();
        expect(retryOutcomes).toEqual([]);
        expect(pngPdfWorkerClient.convert).not.toHaveBeenCalled();
        expect(r.revoke).toHaveBeenCalledTimes(1);
        expect(r.canvases.map((canvas) => canvas.writes)).toEqual(before);
        expect(r.images[1].removeAttribute).not.toHaveBeenCalled();
        expect(r.images[1].onload).toBe(retryLoad);
        if (phase === 'decode') {
          retryLoad!(); await vi.waitFor(() => expect(r.canvases[0]?.deliver).toBeTypeOf('function'));
        }
        const retryCanvas = r.canvases[r.canvases.length - 1];
        retryCanvas.deliver!(retryPng);
        await next;
        expect(pngPdfWorkerClient.convert).toHaveBeenCalledExactlyOnceWith(retryPng, options);
        expect(options.onStage).not.toHaveBeenCalled();
        expect(r.revoke.mock.calls).toEqual([['blob:normalization-1'], ['blob:normalization-2']]);
        expect(retryCanvas.writes).toEqual([100, 60, 0, 0]);
        expect(r.images[1].removeAttribute).toHaveBeenCalledExactlyOnceWith('src');
        oldEncode?.(oldPng); oldLoad(); await flush();
        expect(pngPdfWorkerClient.convert).toHaveBeenCalledTimes(1);
        expect(r.revoke).toHaveBeenCalledTimes(2);
      });
    }

    it.each([null, false, 0, ''])('preserves exact falsy abort reason %j before decode callback delivery', async (reason) => {
      const r = resources(), controller = new AbortController();
      const outcomes: unknown[] = [];
      void convertImageToPdf(new Blob(['image'], { type: 'image/webp' }), { signal: controller.signal })
        .then((value) => outcomes.push(value), (error) => outcomes.push(error));
      await vi.waitFor(() => expect(r.images).toHaveLength(1));
      controller.abort(reason); await flush();
      expect(outcomes).toEqual([reason]);
      expect(r.revoke).toHaveBeenCalledOnce();
    });

    it('does not allocate for pre-aborted normalization', async () => {
      const r = resources(), controller = new AbortController(); controller.abort();
      await expect(convertImageToPdf(new Blob(['image'], { type: 'image/bmp' }), { signal: controller.signal }))
        .rejects.toMatchObject({ name: 'AbortError' });
      expect(r.image).not.toHaveBeenCalled(); expect(r.createUrl).not.toHaveBeenCalled();
      expect(r.createCanvas).not.toHaveBeenCalled(); expect(pngPdfWorkerClient.convert).not.toHaveBeenCalled();
    });

    it.each(['decode', 'encode'])('guards the %s await continuation when callback resolves immediately before abort', async (phase) => {
      const r = resources(), controller = new AbortController(), reason = new Error('Continuation stopped');
      const result = convertImageToPdf(new Blob(['image'], { type: 'image/bmp' }), { signal: controller.signal });
      const outcomes: unknown[] = [];
      void result.then((value) => outcomes.push(value), (error) => outcomes.push(error));
      await vi.waitFor(() => expect(r.images).toHaveLength(1));
      if (phase === 'encode') {
        r.images[0].onload!(); await vi.waitFor(() => expect(r.canvases[0]?.deliver).toBeTypeOf('function'));
        r.canvases[0].deliver!(new Blob(['png'], { type: 'image/png' }));
      } else r.images[0].onload!();
      controller.abort(reason); await flush();
      expect(r.canvases).toHaveLength(phase === 'decode' ? 0 : 1);
      expect(outcomes).toEqual([reason]);
      expect(pngPdfWorkerClient.convert).not.toHaveBeenCalled();
      expect(r.revoke).toHaveBeenCalledOnce();
    });

    it('keeps no-signal completion and downscaling, including a supported filename with empty MIME', async () => {
      const r = resources();
      const result = convertImageToPdf(new File([pngBytes()], 'unlabelled.png'));
      await vi.waitFor(() => expect(r.images).toHaveLength(1));
      r.images[0].naturalWidth = 10_000; r.images[0].naturalHeight = 1_000;
      r.images[0].onload!(); await vi.waitFor(() => expect(r.canvases[0]?.deliver).toBeTypeOf('function'));
      expect(r.canvases[0].draw).toHaveBeenCalledExactlyOnceWith(r.images[0], 0, 0, 8192, 819);
      const png = new Blob(['normalized'], { type: 'image/png' }); r.canvases[0].deliver!(png);
      await result;
      expect(pngPdfWorkerClient.convert).toHaveBeenCalledExactlyOnceWith(png, {});
      expect(r.canvases[0].writes).toEqual([8192, 819, 0, 0]);
    });

    it.each(['image/png', 'image/jpeg', 'image/jpg'])('does not normalize correctly labelled %s', async (type) => {
      const r = resources();
      await convertImageToPdf(new Blob([pngBytes()], { type }));
      expect(r.image).not.toHaveBeenCalled(); expect(r.createUrl).not.toHaveBeenCalled(); expect(r.createCanvas).not.toHaveBeenCalled();
      if (type === 'image/png') expect(pngPdfWorkerClient.convert).toHaveBeenCalledOnce();
      else { expect(mockEmbedJpg).toHaveBeenCalledOnce(); expect(pngPdfWorkerClient.convert).not.toHaveBeenCalled(); }
    });

    it('captures a synchronous src setter failure and removes the wait listener', async () => {
      const image = installImageMock(), controller = new AbortController();
      const remove = vi.spyOn(controller.signal, 'removeEventListener'), reason = new Error('src setter failed');
      Object.defineProperty(image, 'src', { set() { throw reason; } });
      await expect(convertImageToPdf(new Blob(['image'], { type: 'image/webp' }), { signal: controller.signal })).rejects.toBe(reason);
      expect(remove).toHaveBeenCalledWith('abort', expect.any(Function));
      expect(URL.revokeObjectURL).toHaveBeenCalledOnce(); expect(image.removeAttribute).toHaveBeenCalledOnce();
    });
  });
});
