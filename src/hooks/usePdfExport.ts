import { useEffect, useRef, useState } from 'react';
import { downloadBlob } from '../engine/zipExporter';

interface PdfDownload {
  blob: Blob;
  filename: string;
}

// The export belongs to the queue and must survive switching workspaces.
export function usePdfExport(disabled: boolean) {
  const [busy, setBusy] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [progress, setProgress] = useState('');
  const [error, setError] = useState('');
  const active = useRef<AbortController | null>(null);

  useEffect(() => () => {
    active.current?.abort();
    active.current = null;
  }, []);

  async function run(work: (signal: AbortSignal, onProgress: (message: string) => void) => Promise<PdfDownload>) {
    if (disabled || active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setBusy(true);
    setError('');
    setProgress('Preparing export…');

    try {
      const result = await work(controller.signal, (message) => {
        if (active.current === controller && !controller.signal.aborted) setProgress(message);
      });
      controller.signal.throwIfAborted();
      downloadBlob(result.blob, result.filename);
      setProgress(`Download started: ${result.filename}`);
    } catch (cause) {
      if (active.current !== controller) return;
      if (controller.signal.aborted) {
        setProgress('Export cancelled.');
      } else {
        setProgress('');
        setError(cause instanceof Error ? cause.message : 'The export could not be completed.');
      }
    } finally {
      if (active.current === controller) {
        active.current = null;
        setBusy(false);
        setCancelling(false);
      }
    }
  }

  function cancel() {
    if (!active.current) return;
    setCancelling(true);
    setProgress('Cancelling export…');
    active.current.abort();
  }

  function reset() {
    if (active.current) return;
    setProgress('');
    setError('');
  }

  return { run, cancel, reset, busy, cancelling, progress, error, disabled: disabled || busy };
}

export type PdfExport = ReturnType<typeof usePdfExport>;
