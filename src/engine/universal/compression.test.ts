import { describe, expect, it, vi } from 'vitest';
import { compressToSize } from './compression';
import { cropRect } from './photoTools';

describe('size-constrained export', () => {
  it.each([1, 42, 100])('keeps the highest fitting integer quality for %i bytes', async limit => {
    const encode = vi.fn(async (q: number) => new Blob([new Uint8Array(Math.round(q * 100))]));
    expect((await compressToSize(limit, encode)).size).toBe(limit);
    expect(encode.mock.calls.length).toBeLessThanOrEqual(7);
  });
  it('never returns an oversized fallback or hides cancellation', async () => {
    await expect(compressToSize(10, async () => new Blob(['too large to fit']))).rejects.toThrow('Reduce the width');
    await expect(compressToSize(10, async () => { throw new Error('cancelled'); })).rejects.toThrow('cancelled');
  });
  it('centers the selected crop without stretching the original', () => {
    expect(cropRect(400, 300, 'square')).toEqual({ x: 50, y: 0, w: 300, h: 300 });
    expect(cropRect(400, 300, 'portrait')).toEqual({ x: 80, y: 0, w: 240, h: 300 });
    expect(cropRect(400, 300, 'landscape')).toEqual({ x: 0, y: 37.5, w: 400, h: 225 });
  });
});
