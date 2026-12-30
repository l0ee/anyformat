import { useId, useState } from 'react';
import { SUPPORTED_FORMATS, isSupportedConversion, type UniversalTaskItem } from '../../engine/universal/types';
import type { PdfExport } from '../../hooks/usePdfExport';

interface Props {
  items: UniversalTaskItem[];
  pdfExport: PdfExport;
}

const controlClass = 'min-h-11 w-full min-w-0 rounded-lg border border-stone-300 bg-white px-3 dark:border-slate-700 dark:bg-slate-900';
const buttonClass = 'min-h-11 rounded-xl border border-stone-300 px-3 py-2 text-sm font-semibold text-pink-700 hover:bg-pink-50 disabled:opacity-50 dark:border-slate-700 dark:text-pink-300 dark:hover:bg-slate-800';

function PdfPagesForm({ item, disabled, onExport }: {
  item: UniversalTaskItem;
  disabled: boolean;
  onExport: (target: string, range?: { first: number; last: number }) => void;
}) {
  const [mode, setMode] = useState('all');
  const [first, setFirst] = useState('1');
  const [last, setLast] = useState<string | null>(null);
  const [target, setTarget] = useState(() => isSupportedConversion('pdf', item.targetExt) ? item.targetExt : 'png');
  const pageCount = item.pageCount;
  const unavailable = pageCount === undefined;

  return (
    <form onSubmit={(event) => {
      event.preventDefault();
      if (!disabled && pageCount !== undefined) {
        onExport(target, mode === 'range' ? { first: Number(first), last: Number(last ?? pageCount) } : undefined);
      }
    }}>
      <fieldset disabled={disabled || unavailable} className="grid min-w-0 gap-3">
        <legend className="sr-only">PDF page export settings</legend>
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="grid gap-1">
            Pages
            <select value={mode} onChange={(event) => setMode(event.target.value)} className={controlClass}>
              <option value="all">All pages</option>
              <option value="range">Page range</option>
            </select>
          </label>
          <label className="grid gap-1">
            Page image format
            <select value={target} onChange={(event) => setTarget(event.target.value)} className={controlClass}>
              {SUPPORTED_FORMATS.pdf.canExportTo.map((format) => (
                <option key={format} value={format}>{format === 'jpg' ? 'JPEG' : format.toUpperCase()}</option>
              ))}
            </select>
          </label>
          {mode === 'range' && (
            <>
              <label className="grid gap-1">
                First page
                <input type="number" min={1} max={pageCount} required value={first}
                  onChange={(event) => setFirst(event.target.value)} className={controlClass} />
              </label>
              <label className="grid gap-1">
                Last page
                <input type="number" min={1} max={pageCount} required value={last ?? pageCount ?? ''}
                  onChange={(event) => setLast(event.target.value)} className={controlClass} />
              </label>
            </>
          )}
        </div>
        <button type="submit" className={`${buttonClass} justify-self-start`}>Export pages to ZIP</button>
      </fieldset>
      {unavailable && item.error && <p className="mt-2 text-xs">The PDF page count is unavailable.</p>}
    </form>
  );
}

export function PdfTools({ items, pdfExport }: Props) {
  const titleId = useId();
  const [selectedId, setSelectedId] = useState('');
  const { run, cancel, busy, cancelling, progress, error, disabled } = pdfExport;
  const pdfs = items.filter((item) => item.sourceExt === 'pdf');
  const selectedPdf = pdfs.find((item) => item.id === selectedId) ?? pdfs[0];
  const images = items.filter((item) => isSupportedConversion(item.sourceExt, 'pdf'));
  if (!selectedPdf && images.length < 2 && !busy) return null;

  return (
    <section aria-labelledby={titleId} className="mb-4 space-y-3 rounded-xl border border-stone-300 p-3 text-sm text-stone-800 dark:border-slate-700 dark:text-slate-200">
      <h3 id={titleId} className="font-semibold">PDF tools</h3>
      {selectedPdf && (
        <div className="grid gap-3">
          <label className="grid min-w-0 gap-1">
            PDF source
            <select value={selectedPdf.id} disabled={disabled}
              onChange={(event) => setSelectedId(event.target.value)} className={controlClass}>
              {pdfs.map((item) => <option key={item.id} value={item.id}>{item.name}{item.pageCount === undefined ? '' : ` (${item.pageCount} pages)`}</option>)}
            </select>
          </label>
          <PdfPagesForm key={selectedPdf.id} item={selectedPdf} disabled={disabled}
            onExport={(target, range) => {
              const pageCount = selectedPdf.pageCount;
              if (pageCount === undefined) return;
              void run(async (signal, onProgress) => {
                const { exportPdfPages } = await import('../../engine/pdfTools');
                return exportPdfPages(selectedPdf.file, pageCount, target, range, { signal, onProgress });
              });
            }} />
        </div>
      )}
      {images.length > 1 && (
        <div className="space-y-2">
          <p className="text-xs">Merge {images.length} original images in queue order, one per page. Image settings apply only to individual exports.</p>
          <button type="button" disabled={disabled} className={buttonClass}
            onClick={() => void run(async (signal, onProgress) => {
              const { mergeImagesIntoPdf } = await import('../../engine/pdfTools');
              return mergeImagesIntoPdf(images, { signal, onProgress });
            })}>Merge images into one PDF</button>
        </div>
      )}
      <p role="status" aria-atomic="true" className="empty:sr-only">{progress}</p>
      {error && <p role="alert" className="text-rose-700 dark:text-rose-300">{error}</p>}
      {busy && (
        <button type="button" disabled={cancelling} className="workflow-stop-button" onClick={cancel}>Cancel export</button>
      )}
    </section>
  );
}
