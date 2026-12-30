import { PhotoControls } from './PhotoControls';
import { useState, useId } from 'react';
import type { ImageExportOptions, UniversalTaskItem } from '../../engine/universal/types';
import { getImageExportErrors } from '../../engine/universal/imageTransform';

interface Props {
  item: UniversalTaskItem;
  value: ImageExportOptions;
  targetExt: string;
  disabled: boolean;
  onChange: (value: ImageExportOptions, target?: string) => void;
  onApplyAll: () => void;
}

// Preserve partial decimals such as "0.0" while editing. Truncate sub-byte
// fractions without floating-point multiplication rounding a limit up or down.
function targetBytes(text: string, unit: number) {
  if (!/^(?:\d+(?:[.,]\d*)?|[.,]\d+)$/.test(text)) return NaN;
  const [whole, fraction = ''] = text.split(/[.,]/);
  const digits = unit === 1000 ? 3 : 6;
  return Number(whole + fraction.padEnd(digits, '0').slice(0, digits));
}

export function ImageExportSettings({ item, value, targetExt, disabled, onChange, onApplyAll }: Props) {
  const lossy = ['jpg', 'jpeg', 'webp', 'avif'].includes(targetExt);
  const [unit, setUnit] = useState(1000);
  const [draft, setDraft] = useState<{ text: string; bytes: number }>();
  const [open, setOpen] = useState(false);
  const id = useId();
  const errors = getImageExportErrors(value);
  const invalid = Object.keys(errors).length > 0;
  return (
    <details onToggle={e => setOpen(e.currentTarget.open)} className="image-export-settings mt-3 basis-full rounded-xl border border-stone-300 px-3 dark:border-slate-700">
      <summary className="min-h-11 content-center cursor-pointer text-sm font-semibold">Image settings{invalid && <span className="ml-2 text-rose-700 dark:text-rose-300">— Check settings</span>}</summary>
      <fieldset disabled={disabled} className="mt-3 grid min-w-0 grid-cols-1 gap-3 text-sm sm:grid-cols-2">
        <legend className="sr-only">Image export settings</legend>
        {(['width', 'height'] as const).map((dimension) => (
          <label key={dimension} className="grid gap-1">
            {dimension === 'width' ? 'Width (px)' : 'Height (px)'}
            <input type="number" min="1" step="1" placeholder="Original"
              value={value[dimension] === undefined || !Number.isFinite(value[dimension]) ? '' : value[dimension]}
              aria-invalid={!!errors[dimension]} aria-describedby={errors[dimension] ? `${id}-${dimension}-error` : undefined}
              className="min-h-11 min-w-0 rounded-lg border border-stone-300 bg-transparent px-3"
              onChange={(event) => onChange({ ...value, [dimension]: event.target.validity.badInput ? NaN : event.target.value === '' ? undefined : event.target.valueAsNumber })} />
            {errors[dimension] && <span id={`${id}-${dimension}-error`} className="text-xs text-rose-700 dark:text-rose-300">{errors[dimension]}</span>}
          </label>
        ))}
        <label><input type="checkbox" checked={value.keepAspectRatio !== false} onChange={(event) => onChange({ ...value, keepAspectRatio: event.target.checked })} /> Keep aspect ratio (fit within dimensions)</label>
        <label><input type="checkbox" checked={value.allowUpscaling ?? false} onChange={(event) => onChange({ ...value, allowUpscaling: event.target.checked })} /> Allow upscaling</label>
        {lossy && <label className="grid content-start gap-1">Compression
          <select className="min-h-11 rounded-lg border bg-white px-3 dark:bg-slate-900"
            value={value.targetBytes !== undefined ? 'target' : value.quality === 1 ? 'best' : value.quality === 0.8 ? 'balanced' : 'custom'}
            onChange={e => onChange({ ...value, targetBytes: e.target.value === 'target' ? 500000 : undefined,
              quality: e.target.value === 'best' ? 1 : e.target.value === 'balanced' ? 0.8 : 0.92 })}>
            <option value="custom">Custom quality</option><option value="best">Best quality</option>
            <option value="balanced">Balanced</option><option value="target">Target size</option>
          </select>
        </label>}
        {lossy && value.targetBytes !== undefined && <div className="grid min-w-0 grid-cols-[1fr_auto] items-end gap-2">
          <label className="grid min-w-0 gap-1">Maximum size
            <input inputMode="decimal" className="min-h-11 min-w-0 rounded-lg border bg-transparent px-3"
              aria-invalid={!!errors.targetBytes} aria-describedby={errors.targetBytes ? `${id}-target-error` : undefined}
              value={draft && Object.is(draft.bytes, value.targetBytes) ? draft.text
                : Number.isFinite(value.targetBytes) ? value.targetBytes / unit : ''}
              onBlur={() => setDraft(undefined)}
              onChange={e => {
                const text = e.target.value;
                const bytes = targetBytes(text, unit);
                setDraft({ text, bytes });
                onChange({ ...value, targetBytes: bytes });
              }} />
          </label>
          <select aria-label="Size unit" className="min-h-11 rounded-lg border bg-white px-3 dark:bg-slate-900" value={unit}
            onChange={e => { setDraft(undefined); setUnit(Number(e.target.value)); }}>
            <option value={1000}>KB</option><option value={1000000}>MB</option>
          </select>
          <p className="col-span-2 text-xs">1 KB = 1,000 bytes. Lower dimensions can help meet a small target.</p>
          {errors.targetBytes && <p id={`${id}-target-error`} role="alert" className="col-span-2 text-rose-700 dark:text-rose-300">{errors.targetBytes}</p>}
        </div>}
        {lossy && value.targetBytes === undefined && <label className="grid gap-1">Quality: {Math.round((value.quality ?? 0.92) * 100)}%
          <input type="range" min="1" max="100" value={Math.round((value.quality ?? 0.92) * 100)} onChange={(event) => onChange({ ...value, quality: Number(event.target.value) / 100 })} />
        </label>}
        {['jpg', 'jpeg'].includes(targetExt) && <label className="flex items-center gap-2">JPEG background
          <input type="color" value={value.background ?? '#ffffff'} onChange={(event) => onChange({ ...value, background: event.target.value })} />
        </label>}
        {(errors.quality || errors.background) && <p role="alert" className="text-xs text-rose-700 dark:text-rose-300 sm:col-span-2">{errors.quality || errors.background}</p>}
        <p className="text-xs sm:col-span-2">Leave both dimensions blank to keep the original size. With aspect ratio locked, one dimension scales the other automatically. Browser limits may reduce large outputs to 8,192 pixels per edge and 16 megapixels.</p>
        <PhotoControls visible={open && !disabled} item={item} value={value} invalid={invalid} onChange={onChange} />
        <button type="button" disabled={invalid} className="min-h-11 rounded-lg border px-3 disabled:opacity-50" onClick={onApplyAll}>Apply to compatible files</button>
        <button type="button" className="min-h-11 rounded-lg border px-3" onClick={() => onChange({})}>Reset image settings</button>
      </fieldset>
    </details>
  );
}
