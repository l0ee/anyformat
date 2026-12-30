import { useState } from 'react';

export function BatchNames({ disabled, onRename }: { disabled: boolean; onRename: (prefix: string) => void }) {
  const [prefix, setPrefix] = useState('');
  const valid = /^[\p{L}\p{N}_ -]+$/u.test(prefix.trim());
  return <details className="text-sm">
    <summary className="min-h-11 cursor-pointer content-center font-semibold">Rename batch outputs</summary>
    <fieldset disabled={disabled} className="flex flex-wrap items-center gap-2">
      <input aria-label="Filename prefix" placeholder="Filename prefix" className="min-h-11 min-w-0 rounded-lg border bg-transparent px-3"
        maxLength={60} value={prefix} onChange={e => setPrefix(e.target.value)} />
      <button type="button" disabled={!valid} className="min-h-11 rounded-lg border px-3 disabled:opacity-50" onClick={() => onRename(prefix.trim())}>Apply names</button>
      <button type="button" className="min-h-11 px-3" onClick={() => { setPrefix(''); onRename(''); }}>Restore original names</button>
    </fieldset>
    <p className="text-xs">{valid ? prefix.trim() + '-001, ' + prefix.trim() + '-002…' : 'Use letters, numbers, spaces, hyphens or underscores.'} Numbers follow the current queue order, including hidden files. Apply again to include new files.</p>
  </details>;
}
