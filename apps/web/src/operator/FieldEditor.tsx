import { useId } from 'react';
import type { ComponentType } from 'react';
import { LookupInput } from './LookupInput.tsx';
import type { FieldValue, OperatorClient, ReviewField } from './types.ts';

export interface FieldEditorProps { field: ReviewField; value: FieldValue; onChange(value: FieldValue): void; client: OperatorClient; disabled: boolean; error?: string; errorId?: string; }
export type FieldEditorRegistry = Record<string, ComponentType<FieldEditorProps>>;
export function FieldEditor(props: FieldEditorProps & { registry?: FieldEditorRegistry }) {
  const { field, value, onChange, client, disabled, error, errorId, registry } = props; const id = useId();
  const label = `Corrected ${field.label}`; const attributes = { id, disabled, 'aria-invalid': Boolean(error) || undefined, 'aria-describedby': error ? errorId ?? `${id}-error` : undefined };
  let editor;
  if (field.kind === 'custom' && value.kind === 'custom') {
    const Custom = registry?.[value.schemaId]; editor = Custom ? <Custom {...props} /> : <p className="io-warning">This type ({value.schemaId}) has no registered editor. Escalate it for a host-specific review.</p>;
  } else if (field.kind === 'lookup' && value.kind === 'lookup') editor = <LookupInput client={client} serviceId={field.lookupServiceId ?? ''} label={label} value={value.value} disabled={disabled} invalid={Boolean(error)} describedBy={error ? errorId ?? `${id}-error` : undefined} onChange={record => onChange({ kind: 'lookup', value: record })} />;
  else if (value.kind === 'text') editor = <><label htmlFor={id}>{label}</label><input {...attributes} type="text" maxLength={2000} value={value.value} onChange={event => onChange({ kind: 'text', value: event.target.value })} /></>;
  else if (value.kind === 'number') editor = <><label htmlFor={id}>{label}{value.unit ? ` (${value.unit})` : ''}</label><input {...attributes} type="number" min={field.min} max={field.max} step={field.step ?? 'any'} value={Number.isNaN(value.value) ? '' : value.value} onChange={event => onChange({ ...value, value: event.target.value === '' ? Number.NaN : Number(event.target.value) })} /></>;
  else if (value.kind === 'date') editor = <><label htmlFor={id}>{label}</label><input {...attributes} type="date" value={value.value} onChange={event => onChange({ kind: 'date', value: event.target.value })} /></>;
  else if (value.kind === 'boolean') editor = <><label htmlFor={id}>{label}</label><select {...attributes} value={String(value.value)} onChange={event => onChange({ kind: 'boolean', value: event.target.value === 'true' })}><option value="true">Yes</option><option value="false">No</option></select></>;
  else if (value.kind === 'enum') editor = <><label htmlFor={id}>{label}</label><select {...attributes} value={value.value} onChange={event => onChange({ kind: 'enum', value: event.target.value })}>{field.choices?.map(choice => <option key={choice.value} value={choice.value}>{choice.label}</option>)}</select></>;
  else editor = <p className="io-warning">The proposed value does not match its field type. Escalate this review.</p>;
  return <div className="io-value-editor">{editor}{error && !errorId && <p className="io-field-error" id={`${id}-error`}>{error}</p>}</div>;
}
