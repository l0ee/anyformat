import { buildPngPdf } from '../engine/pngPdf';
import type { PngPdfRequest, PngPdfResponse } from './pngPdfTypes';

const workerScope = self as unknown as Worker;
let busy = false;

workerScope.onmessageerror = () => {
  throw new Error('PNG to PDF could not read the file. Retry the conversion.');
};

workerScope.onmessage = async (event: MessageEvent<PngPdfRequest>) => {
  const { id, file } = event.data;
  const send = (response: PngPdfResponse, transfer: Transferable[] = []) => workerScope.postMessage(response, transfer);
  if (busy) {
    send({ id, status: 'error', error: 'PNG to PDF is busy. Retry after the current conversion finishes.' });
    return;
  }
  busy = true;
  try {
    const bytes = await buildPngPdf(file, (stage) => send({ id, status: 'stage', stage }));
    send({ id, status: 'success', bytes }, [bytes.buffer]);
  } catch (error) {
    send({ id, status: 'error', error: error instanceof Error ? error.message : 'PNG to PDF failed. Retry the conversion.' });
  } finally {
    busy = false;
  }
};
