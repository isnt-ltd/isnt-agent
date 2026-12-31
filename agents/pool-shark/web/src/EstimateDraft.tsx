import { useEffect, useState } from 'react';
import {
  blankRates,
  createEstimateDraft,
  draftStorageKey,
  estimateHtml,
  estimateLines,
  estimateTotal,
  formatMoney,
  parseEstimateDraft,
  parseQuantity,
  parseRate,
  parseRateCard,
  poolFootprint,
  rateFields,
  rateStorageKey,
  regionForState,
  SITE_VISIT_NOTE,
  validYardPhoto,
  type EstimateDraftData,
  type EstimateScope,
  type PoolConcept,
  type RateCard,
  type Region,
  type YardPhoto,
} from '../../src/estimates.ts';
import './estimate.css';

export type EstimateDraftProps = EstimateScope & {
  address: string;
  state: string;
  yard?: YardPhoto;
};

function load(key: string): unknown {
  try {
    return JSON.parse(localStorage.getItem(key) || 'null');
  } catch {
    return null;
  }
}

function ratesFor(region: Region | null): RateCard {
  return region ? (parseRateCard(load(rateStorageKey(region))) ?? blankRates()) : blankRates();
}

const rateText = (cents: number | null) => (cents === null ? '' : (cents / 100).toFixed(2));

function RateEditor({
  region,
  initial,
  onSave,
}: {
  region: Region;
  initial: RateCard;
  onSave: (rates: RateCard) => void;
}) {
  const [fields, setFields] = useState(() =>
    Object.fromEntries(Object.entries(initial).map(([key, value]) => [key, rateText(value)])),
  );
  const [message, setMessage] = useState('');
  function save() {
    try {
      const rates = Object.fromEntries(
        Object.keys(rateFields).map((key) => [key, parseRate(fields[key])]),
      ) as RateCard;
      localStorage.setItem(rateStorageKey(region), JSON.stringify(rates));
      onSave(rates);
      setMessage('Regional rates saved. Apply them to this draft when ready.');
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Could not save regional rates.');
    }
  }
  return (
    <details className="estimate-rate-card">
      <summary>{region} rate card</summary>
      <p>
        Enter your own USD rates. Leave unknown amounts blank. Saved cards are used for new drafts
        in this region.
      </p>
      <div className="estimate-fields">
        {Object.entries(rateFields).map(([key, label]) => (
          <label key={key}>
            {label} ($)
            <input
              inputMode="decimal"
              value={fields[key]}
              placeholder="Unpriced"
              onChange={(event) =>
                setFields((previous) => ({ ...previous, [key]: event.target.value }))
              }
            />
          </label>
        ))}
      </div>
      <button type="button" onClick={save}>
        Save regional rates
      </button>
      <p role="status">{message}</p>
    </details>
  );
}

function Quantity({
  label,
  value,
  integer,
  onChange,
}: {
  label: string;
  value: number | null;
  integer?: boolean;
  onChange: (value: number | null) => void;
}) {
  const [text, setText] = useState(value === null ? '' : String(value));
  const [error, setError] = useState('');
  return (
    <label>
      {label}
      <input
        inputMode={integer ? 'numeric' : 'decimal'}
        value={text}
        placeholder="Unspecified"
        aria-invalid={!!error}
        onChange={(event) => {
          const next = event.target.value;
          setText(next);
          try {
            const number = parseQuantity(next);
            if (integer && number !== null && !Number.isInteger(number))
              throw new Error('Enter a whole number.');
            onChange(number);
            setError('');
          } catch (cause) {
            onChange(null);
            setError(cause instanceof Error ? cause.message : 'Invalid quantity.');
          }
        }}
      />
      {error && <small className="estimate-error">{error}</small>}
    </label>
  );
}

function YardConcept({
  yard,
  concept,
  onChange,
}: {
  yard: YardPhoto;
  concept: PoolConcept;
  onChange: (concept: PoolConcept) => void;
}) {
  const points = poolFootprint(yard, concept);
  const fields: Array<{
    key: keyof PoolConcept;
    label: string;
    min: number;
    max: number;
    step: number;
  }> = [
    { key: 'lengthFt', label: 'Length (ft)', min: 5, max: 100, step: 1 },
    { key: 'widthFt', label: 'Width (ft)', min: 5, max: 100, step: 1 },
    { key: 'rotation', label: 'Rotation (degrees)', min: 0, max: 359, step: 1 },
    { key: 'x', label: 'Position east (pixels)', min: 0, max: yard.size, step: 0.5 },
    { key: 'y', label: 'Position south (pixels)', min: 0, max: yard.size, step: 0.5 },
  ];
  return (
    <section className="estimate-concept" aria-label="Yard concept">
      <h3>Aerial pool concept</h3>
      <p>
        {yard.year} imagery · {yard.metersPerPixel.toFixed(2)} m/pixel · {concept.lengthFt} ×{' '}
        {concept.widthFt} ft ({concept.lengthFt * concept.widthFt} sq ft)
      </p>
      <svg
        viewBox={`0 0 ${yard.size} ${yard.size}`}
        role="img"
        aria-label={
          points
            ? 'Scaled pool footprint inside usable parcel imagery'
            : 'Aerial yard crop, pool footprint does not fit'
        }
      >
        <image href={yard.photo} width={yard.size} height={yard.size} />
        {points && (
          <polygon
            points={points.map((point) => point.join(',')).join(' ')}
            fill="#67eee0"
            fillOpacity={0.75}
            stroke="#102431"
            strokeWidth={0.6}
          />
        )}
      </svg>
      <div className="estimate-fields">
        {fields.map(({ key, label, min, max, step }) => (
          <label key={key}>
            {label}
            <input
              type="number"
              min={min}
              max={max}
              step={step}
              value={concept[key]}
              onChange={(event) => {
                const number = event.target.valueAsNumber;
                if (Number.isFinite(number))
                  onChange({ ...concept, [key]: Math.min(max, Math.max(min, number)) });
              }}
            />
          </label>
        ))}
      </div>
      <p className={points ? 'estimate-note' : 'estimate-error'} role="status">
        {points
          ? 'Footprint fits the covered parcel pixels.'
          : 'Adjust the pool footprint until it fits completely within covered parcel pixels.'}
      </p>
      <p>{SITE_VISIT_NOTE}</p>
    </section>
  );
}

function DraftEditor({
  jobId,
  imageryDigest,
  subjectId,
  kind,
  state,
  address,
  yard,
}: EstimateDraftProps) {
  const scope = { jobId, imageryDigest, subjectId, kind };
  const region = regionForState(state);
  const storageKey = draftStorageKey(scope);
  const [rates, setRates] = useState(() => ratesFor(region));
  const [draft, setDraft] = useState(
    () =>
      parseEstimateDraft(load(storageKey), scope, region) ??
      createEstimateDraft(scope, region, rates),
  );
  const [notice, setNotice] = useState('');
  const [saved, setSaved] = useState(false);
  const verifiedYard =
    kind === 'installation' &&
    yard &&
    validYardPhoto(yard) &&
    yard.imageryDigest === imageryDigest &&
    yard.address === address
      ? yard
      : undefined;
  const fits =
    kind === 'cleaning' || !!(verifiedYard && poolFootprint(verifiedYard, draft.concept));
  const lines = estimateLines(draft);
  const total = estimateTotal(lines);
  const isReviewed = draft.reviewed && fits;
  useEffect(() => {
    try {
      localStorage.setItem(storageKey, JSON.stringify(draft));
      setSaved(true);
    } catch {
      setSaved(false);
    }
  }, [draft, storageKey]);
  function update(change: Partial<EstimateDraftData>) {
    setDraft((previous) => ({ ...previous, ...change, reviewed: false }));
    setNotice('');
  }
  function download() {
    try {
      const html = estimateHtml(draft, address, verifiedYard);
      const url = URL.createObjectURL(new Blob([html], { type: 'text/html;charset=utf-8' }));
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = `pool-shark-${kind}-estimate.html`;
      anchor.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      setNotice('Draft downloaded. Open the HTML file to review or print it.');
    } catch {
      setNotice('Could not download the estimate. Review the quantities and yard concept.');
    }
  }
  return (
    <section
      className="estimate-draft"
      aria-label={`${kind === 'cleaning' ? 'Cleaning' : 'Installation'} estimate draft`}
    >
      <div className="estimate-title">
        <h2>{kind === 'cleaning' ? 'Cleaning estimate' : 'Installation estimate'}</h2>
        <span>Draft · USD</span>
      </div>
      <p className="estimate-address">{address}</p>
      <p>
        Verified county state: {state}.{' '}
        {region ? `${region} rate snapshot.` : 'No supported regional rate card for this state.'}{' '}
        All amounts are operator-entered.
      </p>
      {region && (
        <>
          <RateEditor region={region} initial={rates} onSave={setRates} />
          <button
            type="button"
            className="estimate-secondary"
            onClick={() => update({ rates: { ...rates } })}
          >
            Apply saved regional rates to this draft
          </button>
        </>
      )}
      <div className="estimate-fields">
        {kind === 'cleaning' ? (
          <Quantity
            label="Cleaning visits"
            integer
            value={draft.visits}
            onChange={(visits) => update({ visits })}
          />
        ) : (
          <>
            <label>
              Materials pricing
              <select
                value={draft.materialsBasis}
                onChange={(event) =>
                  update({ materialsBasis: event.target.value as 'fixed' | 'sqft' })
                }
              >
                <option value="fixed">Fixed materials</option>
                <option value="sqft">Per square foot</option>
              </select>
            </label>
            {draft.materialsBasis === 'sqft' && (
              <Quantity
                label="Materials (sq ft)"
                value={draft.materialsSqFt}
                onChange={(materialsSqFt) => update({ materialsSqFt })}
              />
            )}
            <Quantity
              label="Labor hours"
              value={draft.hours}
              onChange={(hours) => update({ hours })}
            />
            <Quantity
              label="Equipment days"
              value={draft.days}
              onChange={(days) => update({ days })}
            />
          </>
        )}
      </div>
      <div className="estimate-table">
        <table>
          <thead>
            <tr>
              <th scope="col">Item</th>
              <th scope="col">Qty</th>
              <th scope="col">Rate</th>
              <th scope="col">Amount</th>
            </tr>
          </thead>
          <tbody>
            {lines.map((line) => (
              <tr key={line.description}>
                <th scope="row">
                  {line.description}
                  <small>{line.unit}</small>
                </th>
                <td>{line.quantity ?? '—'}</td>
                <td>{formatMoney(line.rate)}</td>
                <td>{formatMoney(line.amount)}</td>
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr>
              <th scope="row" colSpan={3}>
                Total
              </th>
              <td>{formatMoney(total)}</td>
            </tr>
          </tfoot>
        </table>
      </div>
      {total === null && (
        <p className="estimate-note">
          Some quantities or rates are missing. The full estimate total remains unpriced.
        </p>
      )}
      {kind === 'installation' &&
        (verifiedYard ? (
          <YardConcept
            yard={verifiedYard}
            concept={draft.concept}
            onChange={(concept) => update({ concept })}
          />
        ) : (
          <p className="estimate-error">
            A verified aerial yard photo is required for an installation concept.
          </p>
        ))}
      <label className="estimate-review">
        <input
          type="checkbox"
          checked={isReviewed}
          disabled={!fits}
          onChange={(event) =>
            setDraft((previous) => ({ ...previous, reviewed: event.target.checked }))
          }
        />{' '}
        I reviewed the quantities, rate snapshot and{' '}
        {kind === 'installation' ? 'aerial concept' : 'estimate'}.
      </label>
      <div className="estimate-footer">
        <button type="button" disabled={!isReviewed} onClick={download}>
          Download printable draft
        </button>
        <small role="status">
          {saved ? 'Saved on this device' : 'Draft could not be saved locally'}
        </small>
      </div>
      <p role="status">{notice}</p>
    </section>
  );
}

export function EstimateDraft(props: EstimateDraftProps) {
  return <DraftEditor key={draftStorageKey(props) + ':' + props.state} {...props} />;
}
