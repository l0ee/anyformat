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
  rasterizeSvgToBlob: async () => new Blob([pngBytes()], { type: 'image/png' }),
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
});
