import { PDFDocument } from 'pdf-lib';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { convertImageToPdf, withPdfRenderer } from './pdfConverter';
import { exportPdfPages, mergeImagesIntoPdf } from './pdfTools';
import { exportBatchZip } from './zipExporter';

const render = vi.hoisted(() => vi.fn());

vi.mock('./pdfConverter', () => ({
  convertImageToPdf: vi.fn(),
  withPdfRenderer: vi.fn((_file, _signal, work) => work(render)),
  convertSvgToPdf: vi.fn(),
}));
vi.mock('./zipExporter', () => ({ exportBatchZip: vi.fn() }));

function options(controller = new AbortController()) {
  return { signal: controller.signal, onProgress: vi.fn() };
}

function jpeg(name: string) {
  return { file: new File(['jpeg'], name), sourceExt: 'jpg' };
}

describe('exportPdfPages', () => {
  const input = new File(['pdf'], 'report.pdf', { type: 'application/pdf' });
  const image = new Blob(['image'], { type: 'image/png' });
  const archive = new Blob(['archive'], { type: 'application/zip' });

  beforeEach(() => {
    vi.resetAllMocks();
    render.mockResolvedValue(image);
    vi.mocked(exportBatchZip).mockResolvedValue(archive);
  });

  it('exports every page in order with safe flat names and reports progress', async () => {
    const file = new File(['pdf'], '../archive/CON.bad:?name.pdf');
    const exportOptions = options();
    const result = await exportPdfPages(file, 3, 'png', undefined, exportOptions);

    expect(result).toEqual({ blob: archive, filename: '_CON.bad__name_pages.zip' });
    expect(withPdfRenderer).toHaveBeenCalledExactlyOnceWith(file, exportOptions.signal, expect.any(Function));
    expect(render.mock.calls).toEqual([['png', 1], ['png', 2], ['png', 3]]);
    expect(exportBatchZip).toHaveBeenCalledExactlyOnceWith([1, 2, 3].map((page) => ({
      filename: `_CON.bad__name_p${page}.png`,
      content: image,
    })));
    expect(exportOptions.onProgress.mock.calls.flat()).toEqual([
      'Converting page 1 of 3…', 'Converting page 2 of 3…', 'Converting page 3 of 3…', 'Preparing ZIP…',
    ]);
  });

  it('exports only the inclusive range in the selected format', async () => {
    const exportOptions = options();
    await exportPdfPages(input, 5, 'svg', { first: 2, last: 3 }, exportOptions);

    expect(withPdfRenderer).toHaveBeenCalledExactlyOnceWith(input, exportOptions.signal, expect.any(Function));
    expect(render.mock.calls).toEqual([['svg', 2], ['svg', 3]]);
    expect(vi.mocked(exportBatchZip).mock.lastCall?.[0].map(({ filename }) => filename)).toEqual([
      'report_p2.svg', 'report_p3.svg',
    ]);
  });

  it.each([
    { first: 0, last: 2 },
    { first: 2.5, last: 3 },
    { first: 3, last: 2 },
    { first: 1, last: 4 },
  ])('rejects invalid range $first–$last without rendering', async (range) => {
    await expect(exportPdfPages(input, 3, 'png', range, options())).rejects.toThrow('valid page range from 1 to 3');
    expect(withPdfRenderer).not.toHaveBeenCalled();
    expect(render).not.toHaveBeenCalled();
    expect(exportBatchZip).not.toHaveBeenCalled();
  });

  it('reports the failing page and does not package partial output', async () => {
    render.mockResolvedValueOnce(image).mockRejectedValueOnce(new Error('Rendering failed.'));

    await expect(exportPdfPages(input, 3, 'png', undefined, options())).rejects.toThrow('Page 2: Rendering failed.');
    expect(render).toHaveBeenCalledTimes(2);
    expect(exportBatchZip).not.toHaveBeenCalled();
  });

  it('stops before rendering another page or packing when cancelled', async () => {
    const controller = new AbortController();
    render.mockImplementationOnce(async () => {
      controller.abort();
      return image;
    });

    await expect(exportPdfPages(input, 3, 'png', undefined, options(controller))).rejects.toMatchObject({ name: 'AbortError' });
    expect(render).toHaveBeenCalledOnce();
    expect(exportBatchZip).not.toHaveBeenCalled();
  });

  it('does not return a ZIP that finishes after cancellation', async () => {
    const controller = new AbortController();
    vi.mocked(exportBatchZip).mockImplementationOnce(async () => {
      controller.abort();
      return archive;
    });

    await expect(exportPdfPages(input, 1, 'png', undefined, options(controller))).rejects.toMatchObject({ name: 'AbortError' });
  });
});

describe('mergeImagesIntoPdf', () => {
  beforeEach(() => vi.resetAllMocks());

  it('returns one real PDF with a page per source in supplied queue order', async () => {
    async function imagePdf(width: number, height: number) {
      const document = await PDFDocument.create();
      document.addPage([width, height]);
      return new Blob([Uint8Array.from(await document.save())], { type: 'application/pdf' });
    }

    vi.mocked(convertImageToPdf)
      .mockResolvedValueOnce(await imagePdf(21, 32))
      .mockResolvedValueOnce(await imagePdf(35, 24));
    const mergeOptions = options();
    const result = await mergeImagesIntoPdf([jpeg('zebra.jpg'), jpeg('aardvark.jpg')], mergeOptions);

    expect(result.filename).toBe('merged-images.pdf');
    expect(result.blob.type).toBe('application/pdf');
    const merged = await PDFDocument.load(await result.blob.arrayBuffer());
    expect(merged.getPages().map((page) => page.getSize())).toEqual([
      { width: 21, height: 32 },
      { width: 35, height: 24 },
    ]);
    expect(vi.mocked(convertImageToPdf).mock.calls.map(([blob]) => blob.type)).toEqual(['image/jpeg', 'image/jpeg']);
    expect(mergeOptions.onProgress.mock.calls.flat()).toEqual([
      'Adding image 1 of 2…', 'Adding image 2 of 2…', 'Preparing PDF…',
    ]);
  });

  it('reports the failed input and does not start another image', async () => {
    vi.mocked(convertImageToPdf).mockRejectedValueOnce(new Error('Could not decode.'));
    await expect(mergeImagesIntoPdf([jpeg('bad.jpg'), jpeg('next.jpg')], options())).rejects.toThrow(
      'Image 1 (bad.jpg): Could not decode.',
    );
    expect(convertImageToPdf).toHaveBeenCalledOnce();
  });

  it('does not begin the next image after cancellation', async () => {
    const controller = new AbortController();
    vi.mocked(convertImageToPdf).mockImplementationOnce(async () => {
      controller.abort();
      return new Blob();
    });

    await expect(mergeImagesIntoPdf([jpeg('first.jpg'), jpeg('second.jpg')], options(controller))).rejects.toMatchObject({ name: 'AbortError' });
    expect(convertImageToPdf).toHaveBeenCalledOnce();
  });
});
