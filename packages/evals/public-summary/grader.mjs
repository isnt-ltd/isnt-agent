/** Deterministic lexical checks, not an entailment or unsupported-claim judge. */
export function gradeSummary(fixture, result) {
  const summary =
    result?.kind === 'structured' &&
    result.value &&
    typeof result.value === 'object' &&
    !Array.isArray(result.value)
      ? result.value.summary
      : undefined;
  if (typeof summary !== 'string' || !summary.trim() || summary.length > 2000)
    return {
      passed: false,
      checks: [{ name: 'bounded structured summary', passed: false }],
      humanReviewRequired: true
    };
  const checks = [
    ...fixture.required.map(([name, pattern]) => ({ name, passed: pattern.test(summary) })),
    ...fixture.forbidden.map(([name, pattern]) => ({ name, passed: !pattern.test(summary) }))
  ];
  return { passed: checks.every((check) => check.passed), checks, humanReviewRequired: true };
}
