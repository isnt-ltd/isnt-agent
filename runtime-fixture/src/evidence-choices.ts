/** Application-owned choices and attributed field notes. Suggestions have no execution authority. */
export type Question = { id: string; question: string; options: string[]; source: string };
export type Finding = { id: string; option: string; quote: string };
export function interview(questions: Question[], answers: Record<string, string>, draft = false) {
  const ids = new Set<string>();
  const resolved: Record<string, string> = {};
  for (const { id, question, options, source } of questions) {
    if (
      !/^[a-z][a-z0-9-]{0,47}$/.test(id) ||
      Object.hasOwn(Object.prototype, id) ||
      ids.has(id) ||
      !question.trim() ||
      !source.trim() ||
      options.length < 2 ||
      new Set(options).size !== options.length ||
      options.some((option) => !option.trim())
    )
      throw new Error('Invalid interview definition');
    ids.add(id);
    const answer = Object.hasOwn(answers, id) ? answers[id] : draft ? options[0] : undefined;
    if (!answer || !options.includes(answer))
      throw new Error('Resolve the outstanding interview questions');
    resolved[id] = answer;
  }
  if (Object.keys(answers).some((id) => !ids.has(id)))
    throw new Error('Unexpected interview answer');
  return resolved;
}

/** Discard invented evidence. Surface conflicting accounts side by side for a human to resolve. */
export function collectEvidence(questions: Question[], notes: string[], findings: Finding[]) {
  interview(questions, {}, true);
  return Object.fromEntries(
    questions.map(({ id, options }) => {
      const evidence = findings.filter(
        (f) =>
          f.id === id &&
          options.includes(f.option) &&
          typeof f.quote === 'string' &&
          f.quote.trim().length >= 8 &&
          notes.includes(f.quote),
      );
      return [id, { conflict: new Set(evidence.map((f) => f.option)).size > 1, evidence }];
    }),
  );
}
