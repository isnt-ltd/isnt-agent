/** Existing profiles retain their established browser restoration key. */
export function publicSummarySessionKey(policy?: string): string {
  const original = 'isnt.public-summary.session.v1';
  return policy === 'reviewed-excerpt-v3' || policy === 'source-extract-v4' ? original + '.' + policy : original;
}
