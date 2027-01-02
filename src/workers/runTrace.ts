import { traceColorFromImageData } from '../engine/colorTracer';
import { traceMonochromeFromImageData } from '../engine/monochromeTracer';
import { optimizeSvgText } from '../engine/svgOptimizer';
import type { TraceResult, TraceWorkerTask } from '../engine/types';
import { restoreTraceDimensions } from './traceWorkerUtils';

// Keep worker and main-thread fallback output identical.
export function runTrace(task: Omit<TraceWorkerTask, 'id'>): TraceResult {
  const { type, imageData, options, origWidth, origHeight, optimization } = task;
  // At the tracer's native precision, emit the final path syntax directly.
  // Editable Studio traces and other precisions still use the original path data.
  const compact = !!optimization && (optimization.precision ?? 2) === 2;
  let result: TraceResult;
  if (type === 'monochrome') {
    result = traceMonochromeFromImageData(imageData, options, compact);
    if (origWidth && origHeight) result = restoreTraceDimensions(result, origWidth, origHeight);
  } else {
    result = traceColorFromImageData(imageData, options, origWidth, origHeight, compact);
  }
  if (!optimization) return result;
  const cleanup = compact ? { ...optimization, precision: -1 } : optimization;
  return { ...result, svg: optimizeSvgText(result.svg, cleanup) };
}
