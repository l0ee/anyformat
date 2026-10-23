import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MAX_FILE_SIZE_BYTES } from '../engine/universal/types';
import { PngPdfWorkerClient } from './pngPdfWorkerClient';
import type { PngPdfRequest, PngPdfResponse } from './pngPdfTypes';

type WorkerStub = {
  onmessage: ((event: MessageEvent<PngPdfResponse>) => void) | null;
  onerror: (() => void) | null;
  onmessageerror: (() => void) | null;
  postMessage: ReturnType<typeof vi.fn>;
  terminate: ReturnType<typeof vi.fn>;
};

let client: PngPdfWorkerClient;
let workers: WorkerStub[];
let constructor: ReturnType<typeof vi.fn>;
const file = new Blob(['synthetic PNG'], { type: 'image/png' });
const pdf = new Uint8Array([37, 80, 68, 70]);
function deliver(worker: WorkerStub, response: Omit<PngPdfResponse, 'id'>, call = 0) {
  const request = worker.postMessage.mock.calls[call][0] as PngPdfRequest;
  worker.onmessage?.({ data: { id: request.id, ...response } } as MessageEvent<PngPdfResponse>);
}
function succeed(worker: WorkerStub, call = 0) {
  deliver(worker, { status: 'success', bytes: pdf } as Omit<PngPdfResponse, 'id'>, call);
}

beforeEach(() => {
  vi.useFakeTimers();
  workers = [];
  constructor = vi.fn(function () {
    const worker: WorkerStub = { onmessage: null, onerror: null, onmessageerror: null,
      postMessage: vi.fn(), terminate: vi.fn() };
    workers.push(worker);
    return worker;
  });
  vi.stubGlobal('Worker', constructor);
  client = new PngPdfWorkerClient();
});
afterEach(() => {
  client.dispose();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('PNG PDF worker client', () => {
  it('starts lazily, reuses one worker and preserves the result byte range', async () => {
    expect(constructor).not.toHaveBeenCalled();
    const request = client.convert(file);
    expect(constructor).toHaveBeenCalledExactlyOnceWith(expect.any(URL), { type: 'module' });
    expect(workers[0].postMessage).toHaveBeenCalledWith({ id: expect.any(Number), file });
    const backing = new Uint8Array([1, 37, 80, 68, 70, 2]);
    deliver(workers[0], { status: 'success', bytes: backing.subarray(1, 5) } as Omit<PngPdfResponse, 'id'>);
    const blob = await request;
    expect(blob.type).toBe('application/pdf');
    expect(new Uint8Array(await blob.arrayBuffer())).toEqual(pdf);
    const second = client.convert(file);
    succeed(workers[0], 1);
    await second;
    expect(constructor).toHaveBeenCalledOnce();
  });

  it('runs requests sequentially and bounds the waiting queue', async () => {
    const first = client.convert(file);
    const second = client.convert(file);
    await expect(client.convert(file)).rejects.toThrow(/busy/);
    expect(workers[0].postMessage).toHaveBeenCalledTimes(1);
    succeed(workers[0]);
    await first;
    expect(workers[0].postMessage).toHaveBeenCalledTimes(2);
    succeed(workers[0], 1);
    await second;
  });

  it('cancels a queued request without terminating the active worker', async () => {
    const first = client.convert(file);
    const controller = new AbortController();
    const queued = client.convert(file, { signal: controller.signal });
    const rejected = expect(queued).rejects.toMatchObject({ name: 'AbortError' });
    controller.abort();
    await rejected;
    expect(workers[0].terminate).not.toHaveBeenCalled();
    succeed(workers[0]);
    await first;
    expect(workers[0].postMessage).toHaveBeenCalledTimes(1);
  });

  it('removes a completed request abort listener before reusing its worker', async () => {
    const controller = new AbortController();
    const remove = vi.spyOn(controller.signal, 'removeEventListener');
    const first = client.convert(file, { signal: controller.signal });
    succeed(workers[0]);
    await first;
    expect(remove).toHaveBeenCalledWith('abort', expect.any(Function));
    const second = client.convert(file);
    controller.abort();
    expect(workers[0].terminate).not.toHaveBeenCalled();
    succeed(workers[0], 1);
    await second;
  });

  it.each([undefined, 'Reading image…', 'Preparing PDF…'] as const)('terminates active work during %s and ignores its late response', async (stage) => {
    const controller = new AbortController();
    const remove = vi.spyOn(controller.signal, 'removeEventListener');
    const first = client.convert(file, { signal: controller.signal });
    const rejected = expect(first).rejects.toMatchObject({ name: 'AbortError' });
    const oldWorker = workers[0];
    const late = oldWorker.onmessage!;
    const id = oldWorker.postMessage.mock.calls[0][0].id;
    if (stage) deliver(oldWorker, { status: 'stage', stage } as Omit<PngPdfResponse, 'id'>);
    const second = client.convert(file);
    controller.abort();
    await rejected;
    expect(remove).toHaveBeenCalledWith('abort', expect.any(Function));
    expect(oldWorker.terminate).toHaveBeenCalledOnce();
    expect(oldWorker.onmessage).toBeNull();
    late({ data: { id, status: 'success', bytes: pdf } } as MessageEvent<PngPdfResponse>);
    expect(workers).toHaveLength(2);
    succeed(workers[1]);
    await second;
  });

  it('does not create a worker for an already aborted or oversized request', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(client.convert(file, { signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' });
    await expect(client.convert({ size: MAX_FILE_SIZE_BYTES + 1 } as Blob)).rejects.toThrow(/100 MB/);
    expect(constructor).not.toHaveBeenCalled();
  });

  it('reports unavailable workers without main-thread fallback', async () => {
    vi.stubGlobal('Worker', undefined);
    await expect(client.convert(file)).rejects.toThrow(/workers enabled/);
    expect(workers).toHaveLength(0);
  });

  it.each(['construction', 'load', 'message', 'response', 'malformed', 'timeout'])('settles %s failure and permits explicit retry', async (failure) => {
    if (failure === 'construction') constructor.mockImplementationOnce(function () { throw new Error('blocked'); });
    const request = client.convert(file);
    const rejected = expect(request).rejects.toThrow(/Retry/);
    const worker = workers[0];
    if (failure === 'load') worker.onerror?.();
    else if (failure === 'message') worker.onmessageerror?.();
    else if (failure === 'response') deliver(worker, { status: 'error', error: 'Invalid PNG. Retry with a valid file.' } as Omit<PngPdfResponse, 'id'>);
    else if (failure === 'malformed') deliver(worker, { status: 'success', bytes: null } as unknown as Omit<PngPdfResponse, 'id'>);
    else if (failure === 'timeout') vi.advanceTimersByTime(60_000);
    await rejected;
    const retry = client.convert(file);
    succeed(workers[workers.length - 1]);
    await retry;
  });

  it('settles a postMessage exception and permits explicit retry', async () => {
    const first = client.convert(file);
    succeed(workers[0]);
    await first;
    workers[0].postMessage.mockImplementationOnce(() => { throw new Error('clone failed'); });
    await expect(client.convert(file)).rejects.toThrow(/Retry/);
    const retry = client.convert(file);
    succeed(workers[1]);
    await retry;
  });

  it('ignores duplicate responses for a completed request on the reused worker', async () => {
    const first = client.convert(file);
    succeed(workers[0]);
    await first;
    const second = client.convert(file);
    succeed(workers[0]);
    expect(workers[0].terminate).not.toHaveBeenCalled();
    succeed(workers[0], 1);
    await second;
  });

  it('does not fail the next request when a stage callback aborts and throws', async () => {
    const controller = new AbortController();
    const first = client.convert(file, { signal: controller.signal, onStage: () => {
      controller.abort();
      throw new Error('aborted callback');
    } });
    const rejected = expect(first).rejects.toMatchObject({ name: 'AbortError' });
    const second = client.convert(file);
    deliver(workers[0], { status: 'stage', stage: 'Reading image…' } as Omit<PngPdfResponse, 'id'>);
    await rejected;
    succeed(workers[1]);
    await second;
  });

  it('releases the idle worker after five seconds and creates one on the next request', async () => {
    const request = client.convert(file);
    succeed(workers[0]);
    await request;
    vi.advanceTimersByTime(5_000);
    expect(workers[0].terminate).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
    const next = client.convert(file);
    succeed(workers[1]);
    await next;
  });

  it('retires an idle worker that reports an error before reuse', async () => {
    const request = client.convert(file);
    succeed(workers[0]);
    await request;
    workers[0].onerror?.();
    expect(workers[0].terminate).toHaveBeenCalledOnce();
    const next = client.convert(file);
    succeed(workers[1]);
    await next;
  });

  it('disposes active and queued requests and all timers, then remains reusable', async () => {
    const first = client.convert(file);
    const second = client.convert(file);
    const rejected = [first, second].map((request) => expect(request).rejects.toMatchObject({ name: 'AbortError' }));
    client.dispose();
    await Promise.all(rejected);
    expect(workers[0].terminate).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
    const next = client.convert(file);
    succeed(workers[1]);
    await next;
  });
});
