import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TraceResult, TraceWorkerTask } from '../engine/types';
import { optimizeSvg } from '../engine/svgOptimizer';
import { restoreTraceDimensions } from './traceWorkerUtils';

const { color, monochrome } = vi.hoisted(() => ({ color: vi.fn(), monochrome: vi.fn() }));
vi.mock('../engine/colorTracer', () => ({ traceColorFromImageData: color }));
vi.mock('../engine/monochromeTracer', () => ({ traceMonochromeFromImageData: monochrome }));

const raw: TraceResult = {
  svg: '<!-- Generator: AnyFormat --><svg width="2" height="1" viewBox="0 0 2 1"><desc>Example</desc><path fill="#ff0000" d="M 0.12345 0 L 1.98765 1"/></svg>',
  width: 2, height: 1, pathCount: 1, nodeCount: 2,
  colors: [{ r: 255, g: 0, b: 0, a: 255, hex: '#ff0000', percentage: 100 }],
};
let scope: { onmessage?: (event: MessageEvent<TraceWorkerTask>) => void; postMessage: ReturnType<typeof vi.fn> };
beforeEach(async () => {
  vi.resetModules();
  color.mockReset().mockReturnValue(raw);
  monochrome.mockReset().mockReturnValue(raw);
  scope = { postMessage: vi.fn() };
  vi.stubGlobal('self', scope);
  await import('./traceWorker');
});
afterEach(() => vi.unstubAllGlobals());

function send(task: Partial<TraceWorkerTask> = {}) {
  scope.onmessage!({ data: {
    id: 'trace-1', type: 'color', imageData: {} as ImageData, ...task,
  } } as MessageEvent<TraceWorkerTask>);
}

describe('trace worker output cleanup', () => {
  it('returns the unchanged trace when cleanup was not requested', () => {
    send();
    expect(scope.postMessage).toHaveBeenCalledExactlyOnceWith({ id: 'trace-1', status: 'success', result: raw });
  });

  it.each([{ precision: 2, minify: false }, { precision: 0, minify: true }])(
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
    const restored = restoreTraceDimensions(raw, 200, 100);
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
