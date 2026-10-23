import { MAX_FILE_SIZE_BYTES, MAX_FILE_SIZE_LABEL, type ConversionOptions } from '../engine/universal/types';
import type { PngPdfRequest, PngPdfResponse } from './pngPdfTypes';

type PdfOptions = Pick<ConversionOptions, 'signal' | 'onStage'>;
interface PendingPdf {
  id: number;
  file: Blob | null;
  options: PdfOptions;
  resolve: (blob: Blob) => void;
  reject: (error: unknown) => void;
  onAbort?: () => void;
  timer?: ReturnType<typeof setTimeout>;
}

const TASK_TIMEOUT_MS = 60_000;
const IDLE_TIMEOUT_MS = 5_000;
const WORKER_FAILURE = 'PNG to PDF could not finish in the background. Retry the conversion or reload the page.';

export class PngPdfWorkerClient {
  private worker: Worker | null = null;
  private active: PendingPdf | null = null;
  private queued: PendingPdf[] = [];
  private idleTimer?: ReturnType<typeof setTimeout>;
  private nextId = 0;

  convert(file: Blob, options: PdfOptions = {}): Promise<Blob> {
    if (options.signal?.aborted) return Promise.reject(options.signal.reason);
    if (typeof Worker === 'undefined') {
      return Promise.reject(new Error('PNG to PDF requires background workers. Try a current browser with workers enabled.'));
    }
    if (file.size > MAX_FILE_SIZE_BYTES) {
      return Promise.reject(new Error(`File exceeds the ${MAX_FILE_SIZE_LABEL} size limit.`));
    }
    // The application converts sequentially; allow only one waiting caller.
    if (this.queued.length >= 1) {
      return Promise.reject(new Error('PNG to PDF is busy. Retry after the current conversion finishes.'));
    }
    return new Promise<Blob>((resolve, reject) => {
      const request: PendingPdf = { id: ++this.nextId, file, options: { ...options }, resolve, reject };
      request.onAbort = () => {
        const running = this.active === request;
        if (running) {
          this.active = null;
          this.retireWorker();
        } else {
          this.queued = this.queued.filter((item) => item !== request);
        }
        const reason = request.options.signal?.reason;
        this.cleanup(request);
        reject(reason);
        this.dispatch();
      };
      options.signal?.addEventListener('abort', request.onAbort, { once: true });
      this.queued.push(request);
      this.dispatch();
    });
  }

  dispose(): void {
    const requests = [...this.queued, ...(this.active ? [this.active] : [])];
    this.queued = [];
    this.active = null;
    this.retireWorker();
    for (const request of requests) {
      this.cleanup(request);
      request.reject(new DOMException('The operation was aborted.', 'AbortError'));
    }
  }

  private cleanup(request: PendingPdf): void {
    if (request.timer !== undefined) clearTimeout(request.timer);
    request.options.signal?.removeEventListener('abort', request.onAbort!);
    request.file = null;
    request.options = {};
    request.onAbort = undefined;
    request.timer = undefined;
  }

  private retireWorker(): void {
    if (this.idleTimer !== undefined) clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
    if (this.worker) {
      const worker = this.worker;
      this.worker = null;
      worker.onmessage = null;
      worker.onerror = null;
      worker.onmessageerror = null;
      try { worker.terminate(); } catch { /* Requests must still settle if termination fails. */ }
    }
  }

  private finish(result: { error: unknown } | { blob: Blob }, request = this.active): void {
    if (!request || this.active !== request) return;
    this.active = null;
    this.cleanup(request);
    if ('error' in result) {
      this.retireWorker();
      request.reject(result.error);
    } else {
      request.resolve(result.blob);
    }
    this.dispatch();
  }

  private dispatch(): void {
    if (this.active) return;
    if (!this.queued.length) {
      if (this.worker && this.idleTimer === undefined) {
        this.idleTimer = setTimeout(() => this.retireWorker(), IDLE_TIMEOUT_MS);
      }
      return;
    }
    if (this.idleTimer !== undefined) clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
    const request = this.queued.shift()!;
    this.active = request;
    try {
      if (!this.worker) {
        const worker = new Worker(new URL('./pngPdfWorker.ts', import.meta.url), { type: 'module' });
        this.worker = worker;
        worker.onmessage = (event: MessageEvent<PngPdfResponse>) => {
          if (this.worker !== worker || !this.active) return;
          const active = this.active;
          const message = event.data;
          if (!message || !Number.isSafeInteger(message.id)) {
            this.finish({ error: new Error(WORKER_FAILURE) }, active);
            return;
          }
          if (message.id !== active.id) return;
          try {
            if (message.status === 'stage' && ['Reading image…', 'Preparing PDF…'].includes(message.stage)) {
              active.options.onStage?.(message.stage);
            } else if (message.status === 'error' && typeof message.error === 'string') {
              this.finish({ error: new Error(message.error) }, active);
            } else if (message.status === 'success' && message.bytes instanceof Uint8Array && message.bytes.byteLength > 0) {
              this.finish({ blob: new Blob([message.bytes], { type: 'application/pdf' }) }, active);
            } else {
              this.finish({ error: new Error(WORKER_FAILURE) }, active);
            }
          } catch (error) {
            this.finish({ error }, active);
          }
        };
        const onFailure = () => {
          if (this.worker !== worker) return;
          if (this.active) this.finish({ error: new Error(WORKER_FAILURE) });
          else this.retireWorker();
        };
        worker.onerror = onFailure;
        worker.onmessageerror = onFailure;
      }
      request.timer = setTimeout(() => {
        this.finish({ error: new Error('PNG to PDF timed out. Retry the conversion or try a smaller image.') }, request);
      }, TASK_TIMEOUT_MS);
      this.worker.postMessage({ id: request.id, file: request.file! } satisfies PngPdfRequest);
      request.file = null;
    } catch {
      this.finish({ error: new Error(WORKER_FAILURE) }, request);
    }
  }
}

export const pngPdfWorkerClient = new PngPdfWorkerClient();
