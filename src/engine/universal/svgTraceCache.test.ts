import { afterEach, describe, expect, it, vi } from 'vitest';
import { clearSvgTraceCache, getPreparedSvgTrace, prepareSvgTrace, reuseSvgTrace } from './svgTraceCache';

const file = (bytes = 'A', type = 'image/png') => new File([bytes], 'same.png', { type, lastModified: 0 });
const result = () => new Blob(['<svg/>'], { type: 'image/svg+xml' });

describe('raster-to-SVG result reuse', () => {
  afterEach(() => {
    clearSvgTraceCache();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('matches file contents and type, retaining just the most recent result', async () => {
    const trace = vi.fn(async () => result());
    const run = (input: File) => reuseSvgTrace(input, undefined, trace);
    const first = await run(file());
    expect(await run(new File(['A'], 'renamed.png', { type: 'image/png' }))).toBe(first);
    expect(await run(file('B'))).not.toBe(first);
    expect(await run(file())).not.toBe(first);
    await run(file('A', 'image/jpeg'));
    expect(trace).toHaveBeenCalledTimes(4);
  });

  it('shares an in-flight comparison and clears every reference to a prepared match', async () => {
    const trace = vi.fn(async () => result());
    const first = await reuseSvgTrace(file(), undefined, trace);
    const copy = file();
    const read = vi.spyOn(copy, 'arrayBuffer');
    const preparing = prepareSvgTrace(copy);
    expect(getPreparedSvgTrace(copy)).toBeUndefined();
    expect(await reuseSvgTrace(copy, undefined, trace)).toBe(first);
    await preparing;
    expect(read).toHaveBeenCalledTimes(1);
    expect(trace).toHaveBeenCalledTimes(1);
    expect(getPreparedSvgTrace(copy)).toBe(first);
    clearSvgTraceCache();
    expect(getPreparedSvgTrace(copy)).toBeUndefined();
  });

  it('starts a new trace while reading an input that cannot match the cache', async () => {
    const input = file();
    const bytes = await input.arrayBuffer();
    let release!: () => void;
    vi.spyOn(input, 'arrayBuffer').mockReturnValue(new Promise(resolve => { release = () => resolve(bytes); }));
    const trace = vi.fn(async () => result());
    const pending = reuseSvgTrace(input, undefined, trace);
    expect(trace).toHaveBeenCalledTimes(1);
    release();
    expect(await pending).toBe(await reuseSvgTrace(file(), undefined, trace));
    expect(trace).toHaveBeenCalledTimes(1);
  });

  it('checks the whole content and MIME type and skips files with different sizes', async () => {
    const trace = vi.fn(async () => result());
    const original = file();
    await reuseSvgTrace(original, undefined, trace);
    const longer = file('AA');
    const read = vi.spyOn(longer, 'arrayBuffer');
    for (const changed of [file('B'), file('A', 'image/webp'), longer]) {
      await prepareSvgTrace(changed);
      expect(getPreparedSvgTrace(changed)).toBeUndefined();
    }
    expect(read).not.toHaveBeenCalled();
    await reuseSvgTrace(file('B'), undefined, trace);
    expect(getPreparedSvgTrace(original)).toBeUndefined();
  });

  it('ignores a selection check that finishes after clearing the queue', async () => {
    const trace = vi.fn(async () => result());
    await reuseSvgTrace(file(), undefined, trace);
    const copy = file();
    let release!: () => void;
    const bytes = await copy.arrayBuffer();
    vi.spyOn(copy, 'arrayBuffer').mockReturnValue(new Promise(resolve => { release = () => resolve(bytes); }));
    const preparing = prepareSvgTrace(copy);
    clearSvgTraceCache();
    await reuseSvgTrace(file(), undefined, trace);
    release();
    await preparing;
    expect(getPreparedSvgTrace(copy)).toBeUndefined();
  });

  it('expires after a minute even when background timers are delayed', async () => {
    vi.useFakeTimers();
    const trace = vi.fn(async () => result());
    const run = () => reuseSvgTrace(file(), undefined, trace);
    const first = await run();
    vi.advanceTimersByTime(59_999);
    expect(await run()).toBe(first);
    vi.advanceTimersByTime(1);
    const second = await run();
    expect(second).not.toBe(first);
    vi.setSystemTime(Date.now() + 60_001);
    expect(await run()).not.toBe(second);
    expect(trace).toHaveBeenCalledTimes(3);
  });

  it('discards cleared results and does not refill from a previous queue', async () => {
    const trace = vi.fn(async () => result());
    const run = () => reuseSvgTrace(file(), undefined, trace);
    await run();
    clearSvgTraceCache();
    await reuseSvgTrace(file(), undefined, async () => {
      clearSvgTraceCache();
      return result();
    });
    await run();
    expect(trace).toHaveBeenCalledTimes(2);
  });

  it('skips empty or large inputs without reading them and skips large outputs', async () => {
    const trace = vi.fn(async () => result());
    for (const input of [file(''), new File([new Uint8Array(2 * 1024 * 1024 + 1)], 'big.png')]) {
      const read = vi.spyOn(input, 'arrayBuffer');
      await reuseSvgTrace(input, undefined, trace);
      await reuseSvgTrace(input, undefined, trace);
      expect(read).not.toHaveBeenCalled();
    }
    await reuseSvgTrace(file(), undefined, async () => new Blob([new Uint8Array(4 * 1024 * 1024 + 1)]));
    await reuseSvgTrace(file(), undefined, trace);
    expect(trace).toHaveBeenCalledTimes(5);
  });

  it('still converts when hashing is unavailable or fails', async () => {
    const trace = vi.fn(async () => result());
    const input = file();
    vi.spyOn(input, 'arrayBuffer').mockRejectedValueOnce(new Error('unreadable'));
    await reuseSvgTrace(input, undefined, trace);
    vi.stubGlobal('crypto', { subtle: { digest: vi.fn().mockRejectedValue(new Error('unavailable')) } });
    await reuseSvgTrace(input, undefined, trace);
    vi.stubGlobal('crypto', undefined);
    await reuseSvgTrace(input, undefined, trace);
    expect(trace).toHaveBeenCalledTimes(3);
  });

  it('stops waiting for a file read on abort, even if the result would be cached', async () => {
    const controller = new AbortController();
    const trace = vi.fn(async () => result());
    await reuseSvgTrace(file(), undefined, trace);
    const input = file();
    const read = vi.spyOn(input, 'arrayBuffer').mockReturnValue(new Promise(() => {}));
    const stopped = reuseSvgTrace(input, controller.signal, trace);
    controller.abort();
    await expect(stopped).rejects.toMatchObject({ name: 'AbortError' });
    await expect(reuseSvgTrace(input, controller.signal, trace)).rejects.toMatchObject({ name: 'AbortError' });
    expect(read).toHaveBeenCalledTimes(1);
    expect(trace).toHaveBeenCalledTimes(1);
  });

  it('does not publish or cache failed or cancelled traces', async () => {
    const controller = new AbortController();
    await expect(reuseSvgTrace(file(), undefined, async () => { throw new Error('failed'); })).rejects.toThrow('failed');
    await expect(reuseSvgTrace(file(), controller.signal, async () => {
      controller.abort();
      return result();
    })).rejects.toMatchObject({ name: 'AbortError' });
    const trace = vi.fn(async () => result());
    await reuseSvgTrace(file(), undefined, trace);
    expect(trace).toHaveBeenCalledTimes(1);
  });
});
