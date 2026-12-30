import { useMemo, useState, useSyncExternalStore } from 'react';
import type { ImageExportOptions, UniversalTaskItem } from '../../engine/universal/types';
import { supportsImageExportSettings } from '../../engine/universal/types';
import { getImageExportErrors } from '../../engine/universal/imageTransform';
import { LiveComparison } from './LiveComparison';

interface Props {
  visible: boolean;
  item: UniversalTaskItem;
  value: ImageExportOptions;
  invalid: boolean;
  onChange: (options: ImageExportOptions, target?: string) => void;
}

const control = 'min-h-11 min-w-0 rounded-lg border border-stone-300 bg-white px-3 dark:border-slate-700 dark:bg-slate-900';
const key = 'anyformat.photo-presets.v1';
interface Preset { name: string; target: string; options: ImageExportOptions }

// Native storage events only reach other tabs. Notify open panels in this
// document immediately as well so Save, Update and Use share one snapshot.
const presetsChanged = 'anyformat:presets-changed';
function subscribe(listener: () => void) {
  window.addEventListener('storage', listener);
  window.addEventListener(presetsChanged, listener);
  return () => {
    window.removeEventListener('storage', listener);
    window.removeEventListener(presetsChanged, listener);
  };
}

function getSnapshot() {
  try { return localStorage.getItem(key); } catch { return null; }
}

function readPresets(snapshot: string | null): Preset[] {
  try {
    const data = JSON.parse(snapshot ?? '[]');
    return Array.isArray(data) ? data.filter(p => p && typeof p.name === 'string' && p.name.trim() && p.name.length <= 48 &&
      typeof p.target === 'string' && supportsImageExportSettings('png', p.target) &&
      p.options && typeof p.options === 'object' && !Array.isArray(p.options) &&
      ['keepAspectRatio', 'allowUpscaling', 'flipX', 'flipY', 'removeBackground'].every(
        field => p.options[field] === undefined || typeof p.options[field] === 'boolean') &&
      (p.options.watermark === undefined || (typeof p.options.watermark === 'string' && p.options.watermark.length <= 100)) &&
      [undefined, 0, 90, 180, 270].includes(p.options.rotation) &&
      [undefined, 'square', 'portrait', 'landscape'].includes(p.options.crop) &&
      Object.keys(getImageExportErrors(p.options)).length === 0) : [];
  } catch { return []; }
}

function PresetControls({ item, value, invalid, onChange }: Props) {
  const [name, setName] = useState('');
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, () => null);
  const presets = useMemo(() => readPresets(snapshot), [snapshot]);
  const [message, setMessage] = useState('');
  function store(next: Preset[], status: string) {
    try {
      localStorage.setItem(key, JSON.stringify(next));
      window.dispatchEvent(new Event(presetsChanged));
      setMessage(status);
    } catch { setMessage('Browser storage is unavailable. Enable site storage to save presets.'); }
  }

  return <>
    <p className="mb-2 text-xs">Save the output format and settings, including watermark text, on this device.</p>
    <div className="flex flex-wrap gap-2">
      <input className={control} aria-label="Preset name" placeholder="Preset name" maxLength={48} value={name} onChange={e => setName(e.target.value)} />
      <button className={control} type="button" disabled={!name.trim() || invalid} onClick={() => {
        const next = presets.filter(p => p.name !== name.trim());
        store([...next, { name: name.trim(), target: item.targetExt, options: value }], 'Preset saved.');
      }}>{presets.some(p => p.name === name.trim()) ? 'Update preset' : 'Save preset'}</button>
    </div>
    <p role="status">{message}</p>
    {presets.map(p => <div className="mt-2 flex gap-2" key={p.name}>
      <button type="button" className={control + ' flex-1 truncate'} onClick={() => onChange(p.options, p.target)}>Use {p.name} · {p.target.toUpperCase()}</button>
      <button type="button" className={control} aria-label={'Delete ' + p.name} onClick={() => store(presets.filter(x => x.name !== p.name), 'Preset deleted.')}>Delete</button>
    </div>)}
  </>;
}

export function PhotoControls(props: Props) {
  const { visible, item, value, invalid, onChange } = props;
  const [presetsOpen, setPresetsOpen] = useState(false);
  const [compare, setCompare] = useState(false);
  const update = (patch: ImageExportOptions) => onChange({ ...value, ...patch });
  return <>
    <details className="sm:col-span-2">
      <summary className="min-h-11 cursor-pointer content-center font-semibold">Edit image &amp; remove background</summary>
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="grid gap-1">Center crop
          <select className={control} value={value.crop ?? ''} onChange={e => update({ crop: (e.target.value || undefined) as ImageExportOptions['crop'] })}>
            <option value="">Full image</option><option value="square">Square · 1:1</option>
            <option value="landscape">Landscape · 16:9</option><option value="portrait">Portrait · 4:5</option>
          </select>
        </label>
        <label className="grid gap-1">Rotate clockwise
          <select className={control} value={value.rotation ?? 0} onChange={e => update({ rotation: Number(e.target.value) as ImageExportOptions['rotation'] })}>
            {[0, 90, 180, 270].map(angle => <option value={angle} key={angle}>{angle}°</option>)}
          </select>
        </label>
        <label><input type="checkbox" checked={!!value.flipX} onChange={e => update({ flipX: e.target.checked })} /> Flip horizontally</label>
        <label><input type="checkbox" checked={!!value.flipY} onChange={e => update({ flipY: e.target.checked })} /> Flip vertically</label>
        <label className="grid gap-1">Text watermark
          <input className={control} maxLength={100} placeholder="Optional" value={value.watermark ?? ''} onChange={e => update({ watermark: e.target.value })} />
        </label>
        <div><label><input type="checkbox" checked={!!value.removeBackground} onChange={e => update({ removeBackground: e.target.checked })} /> Remove background</label>
          <p className="text-xs">Local AI · Use PNG, WebP or AVIF for transparency.</p>
        </div>
      </div>
    </details>
    <details className="sm:col-span-2" onToggle={e => setPresetsOpen(e.currentTarget.open)}>
      <summary className="min-h-11 cursor-pointer content-center font-semibold">Saved presets</summary>
      {presetsOpen && <PresetControls {...props} />}
    </details>
    <label className="sm:col-span-2"><input type="checkbox" checked={compare} onChange={e => setCompare(e.target.checked)} /> Compare live with original</label>
    {visible && compare && !invalid && item.status !== 'processing' && <LiveComparison key={JSON.stringify([item.targetExt, value])} item={item} />}
  </>;
}
