import { useEffect, useId, useRef, useState } from 'react';
import type { LookupRecord, OperatorClient } from './types.ts';

export function LookupInput({ client, serviceId, label, value, onChange, disabled, invalid, describedBy }: { client: OperatorClient; serviceId: string; label: string; value: LookupRecord | null; onChange(value: LookupRecord | null): void; disabled: boolean; invalid?: boolean; describedBy?: string }) {
  const id = useId(); const input = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState(value?.label ?? ''); const [records, setRecords] = useState<LookupRecord[]>([]);
  const [open, setOpen] = useState(false); const [active, setActive] = useState(-1); const [loading, setLoading] = useState(false); const [error, setError] = useState('');
  useEffect(() => { if (value) setQuery(value.label); }, [value?.id, value?.label]);
  useEffect(() => {
    if (!open || disabled) return;
    const abort = new AbortController(); setLoading(true); setError(''); setRecords([]);
    const timer = setTimeout(() => {
      void client.searchLookup({ serviceId, query, limit: 10 }, abort.signal).then(result => { if (!abort.signal.aborted) { setRecords(result.records); setActive(-1); } }).catch(error => { if (!abort.signal.aborted) { setRecords([]); setError(error instanceof Error ? error.message : 'Search is unavailable.'); } }).finally(() => { if (!abort.signal.aborted) setLoading(false); });
    }, 180);
    return () => { clearTimeout(timer); abort.abort(); };
  }, [client, serviceId, query, open, disabled]);
  useEffect(() => { if (active >= 0) document.getElementById(`${id}-option-${active}`)?.scrollIntoView({ block: 'nearest' }); }, [active, id]);
  function choose(record: LookupRecord) { onChange(record); setQuery(record.label); setOpen(false); setActive(-1); input.current?.focus(); }
  return <div className="io-lookup"><label htmlFor={id}>{label}</label><input ref={input} id={id} role="combobox" aria-autocomplete="list" aria-expanded={open} aria-controls={open ? `${id}-results` : undefined} aria-activedescendant={open && active >= 0 ? `${id}-option-${active}` : undefined} aria-invalid={invalid || undefined} aria-describedby={describedBy} value={query} maxLength={100} disabled={disabled} autoComplete="off" placeholder="Search name, ID or branch" onFocus={() => setOpen(true)} onBlur={() => setOpen(false)} onChange={event => { setQuery(event.target.value); onChange(null); setOpen(true); setActive(-1); }} onKeyDown={event => {
    if (event.key === 'Escape') { event.preventDefault(); setOpen(false); setActive(-1); }
    else if (event.key === 'ArrowDown') { event.preventDefault(); setOpen(true); setActive(index => Math.min(index + 1, records.length - 1)); }
    else if (event.key === 'ArrowUp') { event.preventDefault(); setOpen(true); setActive(index => index < 0 ? records.length - 1 : Math.max(0, index - 1)); }
    else if (event.key === 'Enter' && open) { event.preventDefault(); if (active >= 0 && records[active]) choose(records[active]); }
  }} />
    {open && <div className="io-lookup-popup"><ul id={`${id}-results`} role="listbox" aria-label={`${label} matches`} aria-busy={loading}>{records.map((record, index) => <li role="option" aria-selected={index === active} id={`${id}-option-${index}`} key={record.id} className={index === active ? 'is-active' : ''} onMouseDown={event => event.preventDefault()} onClick={() => choose(record)}><strong>{record.label}</strong><span>{record.id} · {record.description}</span></li>)}</ul><p role="status">{loading ? 'Searching synthetic catalog…' : error || `${records.length} matching records. Use arrow keys and Enter to select.`}</p></div>}
    {value && <p className="io-input-note">Selected {value.id}. Source: {value.provenance.sourceId}, {value.provenance.version}.</p>}
  </div>;
}
