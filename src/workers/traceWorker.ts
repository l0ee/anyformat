import type { TraceWorkerTask, TraceWorkerResult } from '../engine/types';
import { runTrace } from './runTrace';

const ctx: Worker = self as unknown as Worker;

ctx.onmessage = (e: MessageEvent<TraceWorkerTask>) => {
  const task = e.data;
  const { id } = task;

  try {
    const result = runTrace(task);
    const response: TraceWorkerResult = {
      id,
      status: 'success',
      result
    };

    ctx.postMessage(response);
  } catch (err: unknown) {
    const errorMessage = err instanceof Error ? err.message : String(err);
    const response: TraceWorkerResult = {
      id,
      status: 'error',
      error: errorMessage
    };
    ctx.postMessage(response);
  }
};
