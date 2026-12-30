import type { ConversionStage } from '../engine/universal/types';

export interface PngPdfRequest {
  id: number;
  file: Blob;
}

export type PngPdfResponse =
  | { id: number; status: 'stage'; stage: ConversionStage }
  | { id: number; status: 'success'; bytes: Uint8Array<ArrayBuffer> }
  | { id: number; status: 'error'; error: string };
