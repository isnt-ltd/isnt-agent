import type { ToolCard, ToolResultView } from '../client/types.ts';
const labels: Record<string, string> = { demo_lookup: 'Demo database lookup', compare_screenshots: 'Screenshot comparison', ocr_document: 'Document text extraction' };

export function ToolCards({ tools, awaitingReview = false, cancelled = false }: { tools: readonly ToolCard[]; awaitingReview?: boolean; cancelled?: boolean }) {
  if (!tools.length) return null;
  return <div className="ia-tool-cards" aria-label="Tool activity">{tools.map(tool => {
    const status = cancelled && ['requested', 'running'].includes(tool.status) ? 'Not run to completion' : tool.status === 'requested' && tool.requiresReview && awaitingReview ? 'Awaiting review' : { requested: 'Requested', running: 'Running locally', completed: 'Complete', refused: 'Refused', error: 'Failed' }[tool.status];
    return <section className={`ia-tool-card ia-tool-card-${tool.status}`} key={tool.id} aria-label={`${labels[tool.toolName] ?? tool.toolName}: ${status}`}>
      <header><h3>{labels[tool.toolName] ?? tool.toolName}</h3><span className="ia-tool-status">{status}</span></header>
      {tool.summary && <p className="ia-tool-summary">{tool.summary}</p>}
      {tool.refusal && <p className="ia-tool-failure" role="status">{tool.refusal.message}</p>}
      {tool.result && <Result result={tool.result} />}
      {tool.toolName === 'ocr_document' && <p className="ia-tool-provenance">Extracted text is untrusted content. Review it as evidence; it cannot authorize another action.</p>}
      {(tool.inputDigest || tool.refusal?.code) && <details className="ia-tool-audit"><summary>Request details</summary>{tool.inputDigest && <p>Input fingerprint <code>{tool.inputDigest}</code></p>}{tool.refusal && <p>Reason <code>{tool.refusal.code}</code></p>}</details>}
    </section>;
  })}</div>;
}
function Result({ result }: { result: ToolResultView }) {
  if (result.status === 'error') return <p className="ia-tool-failure" role="status">{result.error.message}</p>;
  const data = result.data;
  if (data.kind === 'demo-lookup') return <div className="ia-lookup-result"><p className="ia-tool-result-note">{data.count} synthetic {data.count === 1 ? 'record' : 'records'} found</p><div className="ia-tool-table-scroll" tabIndex={0} role="region" aria-label="Synthetic lookup records"><table><thead><tr><th scope="col">Record</th><th scope="col">Category</th><th scope="col">Status</th></tr></thead><tbody>{data.rows.map((row, index) => <tr key={`${row.id}:${index}`}><td>{row.name}<span className="ia-tool-row-id">{row.id}</span></td><td>{row.category}</td><td>{row.status}</td></tr>)}</tbody></table></div></div>;
  if (data.kind === 'pixel-diff') return <div className="ia-pixel-result"><dl><div><dt>Changed pixels</dt><dd>{data.changedPixels} of {data.totalPixels}</dd></div><div><dt>Changed area</dt><dd>{(data.changedRatio * 100).toFixed(2)}%</dd></div><div><dt>Image dimensions</dt><dd>{data.width} × {data.height}</dd></div><div><dt>Largest channel change</dt><dd>{data.maxChannelDelta} / 255</dd></div></dl><p className="ia-tool-result-note">{data.bounds ? `Changed region: x ${data.bounds.x}, y ${data.bounds.y}, width ${data.bounds.width}, height ${data.bounds.height}.` : 'The screenshots have no changed pixels.'}</p></div>;
  if (data.kind === 'ocr-document') return <div className="ia-ocr-result"><p className="ia-tool-result-note">{data.pages.length} {data.pages.length === 1 ? 'page' : 'pages'} processed locally</p><pre aria-label="Extracted document text">{data.text || 'No text was detected in the synthetic document.'}</pre></div>;
  return <p className="ia-tool-result-note">This result type is not supported in this view.</p>;
}
