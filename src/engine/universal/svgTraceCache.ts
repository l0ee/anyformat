import { waitForCallback } from '../abortCallback';

// Only the converter's fixed raster-to-SVG preset can use this cache.
// One short-lived result. The weak set does not keep source files alive.
const maxInputBytes = 2 * 1024 * 1024;
const maxResultBytes = 4 * 1024 * 1024;
const lifetimeMs = 60_000;

interface CachedTrace {
  key: string;
  blob: Blob;
  size: number;
  expiresAt: number;
  matches: WeakSet<File>;
}

let last: CachedTrace | undefined;
let expiry: ReturnType<typeof setTimeout> | undefined;
let generation = 0;
const pendingKeys = new WeakMap<File, Promise<string | undefined>>();

function discardResult(): void {
  clearTimeout(expiry);
  last = undefined;
}

export function clearSvgTraceCache(): void {
  // Pending work from the previous queue must not repopulate the cache.
  generation++;
  discardResult();
}

async function readKey(file: File): Promise<string | undefined> {
  if (!file.size || file.size > maxInputBytes) return;
  try {
    if (!globalThis.crypto?.subtle) return;
    const digest = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
    return file.type + ':' + new Uint8Array(digest).join('.');
  } catch {
    // A cache failure must never prevent conversion.
    return;
  }
}

// A click can arrive while the selection check is still reading this file.
function contentKey(file: File): Promise<string | undefined> {
  const pending = pendingKeys.get(file);
  if (pending) return pending;
  const key = readKey(file).finally(() => pendingKeys.delete(file));
  pendingKeys.set(file, key);
  return key;
}

function currentResult() {
  // A background tab can defer timers.
  if (last && Date.now() >= last.expiresAt) discardResult();
  return last;
}

// Only check a likely repeat when the user selects SVG. Size alone is never
// enough to reuse an output, even if the file name and timestamp also match.
export async function prepareSvgTrace(file: File): Promise<void> {
  const candidate = currentResult();
  if (!candidate || candidate.size !== file.size || candidate.matches.has(file)) return;
  const version = generation;
  const key = await contentKey(file);
  const cached = currentResult();
  if (key && version === generation && cached?.key === key) cached.matches.add(file);
}

export function getPreparedSvgTrace(file: File): Blob | undefined {
  const cached = currentResult();
  return cached?.matches.has(file) ? cached.blob : undefined;
}

export async function reuseSvgTrace(
  file: File,
  signal: AbortSignal | undefined,
  trace: () => Promise<Blob>
): Promise<Blob> {
  signal?.throwIfAborted();
  const version = generation;
  const keyRequest = waitForCallback<string | undefined>(signal, (resolve, reject) => {
    contentKey(file).then(resolve, reject);
  });
  // A different byte length rules out a hit. Start decoding during the read.
  const possibleHit = currentResult()?.size === file.size;
  const [key, fresh] = await Promise.all([keyRequest, possibleHit ? undefined : trace()]);
  signal?.throwIfAborted();
  const cached = currentResult();
  if (key && cached?.key === key) {
    cached.matches.add(file);
    return cached.blob;
  }

  const blob = fresh ?? await trace();
  signal?.throwIfAborted();
  if (key && version === generation && blob.size <= maxResultBytes) {
    clearTimeout(expiry);
    last = { key, blob, size: file.size, expiresAt: Date.now() + lifetimeMs, matches: new WeakSet([file]) };
    expiry = setTimeout(discardResult, lifetimeMs);
  }
  return blob;
}
