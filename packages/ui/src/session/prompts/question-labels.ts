/** A question's text as one plain line: the first non-empty line, markdown marks removed. */
export function questionPlainLine(question: string): string {
  return (
    question
      .replace(/[*_`#>]/g, '')
      .split('\n')
      .map((line) => line.trim())
      .find(Boolean) ?? ''
  );
}
