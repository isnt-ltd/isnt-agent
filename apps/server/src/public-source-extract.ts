/** Exact, complete source units for the opt-in automatic extraction draft. */
export interface SourceUnit { id: number; text: string }
export function sourceUnits(source: string): SourceUnit[] | undefined {
  if (!source.trim() || source.length > 4000) return;
  const segments = [...new Intl.Segmenter('en', { granularity: 'sentence' }).segment(source)];
  const units: SourceUnit[] = [];
  const quotes: string[] = [];
  let pending = '';
  for (const { segment } of segments) {
    pending += segment;
    let quoted = false;
    for (let i = 0; i < segment.length; i++) {
      const char = segment[i]!;
      // Apostrophes inside words do not open a quoted span. Other unmatched
      // quotation marks cause abstention rather than a guessed boundary.
      if ((char === "'" || char === '’') && /[\p{L}\p{N}]/u.test(segment[i - 1] ?? '') && /[\p{L}\p{N}]/u.test(segment[i + 1] ?? '')) continue;
      if (['"', "'", '“', '”', '‘', '’', '«', '»'].includes(char)) {
        quoted = true;
        if (char === quotes.at(-1)) quotes.pop();
        else if (char === '“') quotes.push('”');
        else if (char === '‘') quotes.push('’');
        else if (char === '«') quotes.push('»');
        else if (['”', '’', '»'].includes(char)) return;
        else quotes.push(char);
      }
    }
    if (quotes.length) continue;
    // Keep quote attribution, its complete span and one following sentence in
    // one selectable unit. This is conservative syntax, not semantic analysis.
    if (quoted) continue;
    units.push({ id: units.length, text: pending });
    pending = '';
  }
  if (quotes.length) return;
  if (pending) units.push({ id: units.length, text: pending });
  if (!units.length || units.length > 24 || units.map(unit => unit.text).join('') !== source) return;
  return units;
}

export function selectedSource(units: SourceUnit[], value: unknown): string | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const v = value as Record<string, unknown>;
  const keys = ['decision', 'unitIds', 'contextComplete'];
  if (Object.keys(v).length !== keys.length || !keys.every(key => Object.hasOwn(v, key)) ||
      v.decision !== 'extract' || v.contextComplete !== true || !Array.isArray(v.unitIds) || !v.unitIds.length) return;
  const ids = v.unitIds as unknown[];
  if (ids.some((id, index) => !Number.isInteger(id) || (id as number) < 0 || (id as number) >= units.length ||
      (index > 0 && id !== (ids[index - 1] as number) + 1))) return;
  const summary = ids.map(id => units[id as number]!.text).join('').trim();
  if (!summary || summary.length > 2000) return;
  return summary;
}
