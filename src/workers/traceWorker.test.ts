import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TraceWorkerTask } from '../engine/types';
import { optimizeSvg } from '../engine/svgOptimizer';
import { restoreTraceDimensions } from './traceWorkerUtils';
import { quadrantImage } from '../../test/fixtures/quadrantImage';
import { traceColorFromImageData } from '../engine/colorTracer';
import { traceMonochromeFromImageData } from '../engine/monochromeTracer';

const imageData = quadrantImage(24, 20);
const options = { numberOfColors: 4, optTolerance: 0, strokeWidth: 1.5 };
const raw = traceColorFromImageData(imageData, options);

let scope: { onmessage?: (event: MessageEvent<TraceWorkerTask>) => void; postMessage: ReturnType<typeof vi.fn> };
beforeEach(async () => {
  vi.resetModules();
  scope = { postMessage: vi.fn() };
  vi.stubGlobal('self', scope);
  await import('./traceWorker');
});
afterEach(() => vi.unstubAllGlobals());

function send(task: Partial<TraceWorkerTask> = {}) {
  scope.onmessage!({ data: {
    id: 'trace-1', type: 'color', imageData, options, ...task,
  } } as MessageEvent<TraceWorkerTask>);
}

describe('trace worker output cleanup', () => {
  it('returns the unchanged trace when cleanup was not requested', () => {
    expect(raw.svg).toContain(' C ');
    send();
    expect(scope.postMessage).toHaveBeenCalledExactlyOnceWith({ id: 'trace-1', status: 'success', result: raw });
  });

  it.each([{}, { precision: 2, minify: false }, { precision: 0, minify: true }, { precision: -1 }])(
    'performs the same cleanup before returning the trace: %j', (optimization) => {
      send({ optimization });
      expect(scope.postMessage).toHaveBeenCalledExactlyOnceWith({
        id: 'trace-1', status: 'success', result: { ...raw, svg: optimizeSvg(raw.svg, optimization).svg },
      });
    },
  );

  it('cleans up after restoring monochrome output dimensions', () => {
    const optimization = { precision: 2 };
    send({ type: 'monochrome', origWidth: 200, origHeight: 100, optimization });
    const restored = restoreTraceDimensions(traceMonochromeFromImageData(imageData, options), 200, 100);
    expect(scope.postMessage).toHaveBeenCalledExactlyOnceWith({
      id: 'trace-1', status: 'success', result: { ...restored, svg: optimizeSvg(restored.svg, optimization).svg },
    });
  });

  it('reports cleanup errors and permits another request', () => {
    send({ optimization: { precision: 101 } });
    expect(scope.postMessage).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'error' }));
    send({ optimization: { precision: 2 } });
    expect(scope.postMessage).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'success' }));
  });
});
