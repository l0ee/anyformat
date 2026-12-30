import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { decodeHeic, heicSources } from './heic';

const decode = vi.hoisted(() => vi.fn());
vi.mock('heic-to/csp', () => ({ heicTo: decode }));

describe('local HEIC preparation', () => {
  const input = new File(['fixture'], 'photo.heic', { type: 'image/heic' });
  const bitmap = { width: 8200, height: 64, close: vi.fn() };
  const drawImage = vi.fn();
  const canvas = {
    width: 0,
    height: 0,
    getContext: () => ({ drawImage }),
    toBlob: vi.fn(),
  };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('document', { createElement: () => canvas });
    decode.mockResolvedValue(bitmap);
    canvas.toBlob.mockImplementation((done: BlobCallback) => done(new Blob(['PNG'])));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('bounds the normalization canvas and preserves the original size for display', async () => {
    const file = await decodeHeic(input);
    expect(drawImage).toHaveBeenCalledExactlyOnceWith(bitmap, 0, 0, 8192, 63);
    expect([file.name, file.type]).toEqual(['photo.heic', 'image/png']);
    expect(heicSources.get(file)).toEqual({ sourceBytes: input.size, normalizedSize: { width: 8192, height: 63 } });
    expect(bitmap.close).toHaveBeenCalledOnce();
    expect([canvas.width, canvas.height]).toEqual([0, 0]);
  });

  it('distinguishes encoding errors and releases temporary resources', async () => {
    canvas.toBlob.mockImplementationOnce((done: BlobCallback) => done(null));
    await expect(decodeHeic(input)).rejects.toThrow('as PNG');
    expect(bitmap.close).toHaveBeenCalledOnce();
    expect([canvas.width, canvas.height]).toEqual([0, 0]);
  });

  it('releases the queue and closes a bitmap returned after cancellation', async () => {
    const controller = new AbortController();
    let complete!: (value: typeof bitmap) => void;
    decode.mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
    const pending = decodeHeic(input, controller.signal);
    await vi.waitFor(() => expect(decode).toHaveBeenCalledOnce());
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    complete(bitmap);
    await vi.waitFor(() => expect(bitmap.close).toHaveBeenCalledOnce());
    expect(drawImage).not.toHaveBeenCalled();
  });

  it('recovers from a stalled decoder and can prepare the next file', async () => {
    vi.useFakeTimers();
    decode.mockImplementationOnce(() => new Promise(() => {}));
    const pending = expect(decodeHeic(input)).rejects.toThrow('timed out');
    await vi.advanceTimersByTimeAsync(60_000);
    await pending;
    await expect(decodeHeic(input)).resolves.toMatchObject({ type: 'image/png' });
  });
});
