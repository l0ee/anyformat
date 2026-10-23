import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PngPdfRequest } from './pngPdfTypes';

const { build } = vi.hoisted(() => ({ build: vi.fn() }));
vi.mock('../engine/pngPdf', () => ({ buildPngPdf: build }));
let scope: {
  onmessage: ((event: MessageEvent<PngPdfRequest>) => Promise<void>) | null;
  onmessageerror: (() => void) | null;
  postMessage: ReturnType<typeof vi.fn>;
};
const file = new Blob(['synthetic PNG']);
const message = (id: number) => ({ data: { id, file } } as MessageEvent<PngPdfRequest>);

beforeEach(async () => {
  vi.resetModules();
  build.mockReset();
  scope = { onmessage: null, onmessageerror: null, postMessage: vi.fn() };
  vi.stubGlobal('self', scope);
  await import('./pngPdfWorker');
});
afterEach(() => vi.unstubAllGlobals());

describe('PNG PDF worker', () => {
  it('surfaces unreadable incoming messages as worker errors', () => {
    expect(() => scope.onmessageerror!()).toThrow(/could not read the file.*Retry/);
  });

  it('reports actual stages and transfers the PDF bytes', async () => {
    const bytes = new Uint8Array([37, 80, 68, 70]);
    build.mockImplementation(async (_file, onStage) => {
      onStage('Reading image…');
      onStage('Preparing PDF…');
      return bytes;
    });
    await scope.onmessage!(message(1));
    expect(build).toHaveBeenCalledWith(file, expect.any(Function));
    expect(scope.postMessage.mock.calls).toEqual([
      [{ id: 1, status: 'stage', stage: 'Reading image…' }, []],
      [{ id: 1, status: 'stage', stage: 'Preparing PDF…' }, []],
      [{ id: 1, status: 'success', bytes }, [bytes.buffer]],
    ]);
  });

  it('rejects concurrent input without starting another decode', async () => {
    let finish!: (bytes: Uint8Array) => void;
    build.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    const pending = scope.onmessage!(message(1));
    await scope.onmessage!(message(2));
    expect(build).toHaveBeenCalledOnce();
    expect(scope.postMessage).toHaveBeenCalledWith({ id: 2, status: 'error', error: expect.stringMatching(/busy/) }, []);
    finish(new Uint8Array([37, 80, 68, 70]));
    await pending;
  });

  it('reports builder errors and permits the next request', async () => {
    build.mockRejectedValueOnce(new Error('Invalid PNG structure for PDF embedding.'));
    await scope.onmessage!(message(1));
    expect(scope.postMessage).toHaveBeenCalledWith({ id: 1, status: 'error', error: 'Invalid PNG structure for PDF embedding.' }, []);
    build.mockResolvedValueOnce(new Uint8Array([37, 80, 68, 70]));
    await scope.onmessage!(message(2));
    expect(scope.postMessage).toHaveBeenLastCalledWith(expect.objectContaining({ id: 2, status: 'success' }), expect.any(Array));
  });
});
