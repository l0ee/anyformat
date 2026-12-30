/** Settle application waits on abort; native decoding/encoding may still finish. */
export function waitForCallback<T>(
  signal: AbortSignal | undefined,
  start: (resolve: (value: T) => void, reject: (reason: unknown) => void) => void
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const settle = (complete: () => void) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      complete();
    };
    const onAbort = () => settle(() => reject(signal?.reason !== undefined
      ? signal.reason
      : new DOMException('The operation was aborted.', 'AbortError')));
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) {
      onAbort();
      return;
    }
    try {
      start((value) => settle(() => resolve(value)), (reason) => settle(() => reject(reason)));
    } catch (error) {
      settle(() => reject(error));
    }
  });
}
