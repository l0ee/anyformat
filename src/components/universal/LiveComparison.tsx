import { useEffect, useState } from 'react';
import type { UniversalTaskItem } from '../../engine/universal/types';
import { convertUniversalFile } from '../../engine/universal/converterEngine';
import { ResultSizeSummary } from '../ResultSizeSummary';

// Each comparison can allocate a full-size raster. Let open rows take turns
// and skip work that was superseded while another row was rendering.
let comparisons = Promise.resolve();

export function LiveComparison({ item }: { item: UniversalTaskItem }) {
  const { file, targetExt, imageOptions, resultBlob } = item;
  const [preview, setPreview] = useState<{ url?: string; size?: number; error?: string }>({});
  useEffect(() => {
    const controller = new AbortController();
    let url: string | undefined;
    const render = async () => {
      if (controller.signal.aborted) return;
      try {
        const blob = resultBlob ?? (await convertUniversalFile(file, targetExt, undefined,
          { image: imageOptions, signal: controller.signal })).blob;
        if (controller.signal.aborted) return;
        url = URL.createObjectURL(blob);
        setPreview({ url, size: blob.size });
      } catch (error) {
        if (!controller.signal.aborted) setPreview({ error: error instanceof Error ? error.message : 'Preview failed.' });
      }
    };
    const timer = window.setTimeout(() => {
      if (resultBlob) void render();
      else comparisons = comparisons.then(render);
    }, 350);
    return () => {
      clearTimeout(timer);
      controller.abort();
      if (url) URL.revokeObjectURL(url);
    };
  }, [file, targetExt, imageOptions, resultBlob]);
  return <section className="sm:col-span-2" aria-label="Live comparison">
    <div className="grid grid-cols-2 gap-2">
      <figure>Original<img className="h-44 w-full object-contain" src={item.previewUrl} alt="Original image" /></figure>
      <figure>{targetExt.toUpperCase()}{preview.url && <img className="h-44 w-full object-contain" src={preview.url} alt="Live export preview" />}</figure>
    </div>
    <div role="status">{preview.size !== undefined
      ? <ResultSizeSummary sourceBytes={item.sourceBytes ?? file.size} resultBytes={preview.size} />
      : preview.error ?? 'Preparing comparison…'}</div>
  </section>;
}
