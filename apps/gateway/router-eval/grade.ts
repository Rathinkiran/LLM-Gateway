export type Kind = 'number' | 'value' | 'letter' | 'label' | 'text';

export interface Prompt {
  id: string;
  source: string;
  kind: Kind;
  /** Never used for learning or for choosing settings. Only for the final comparison. */
  hidden: boolean;
  text: string;
  /** Any of these is right. */
  expected: string[];
}

export interface Answer {
  id: string;
  text: string;
  correct: boolean;
  cutOff: boolean;
  /** The model repeated itself until Ollama stopped it. Missing in the first answers, where it never happened. */
  stuck?: boolean;
  inputTokens: number;
  outputTokens: number;
  ms: number;
}

/** What follows the last "Answer:", without Markdown around it. Without one, there is no final answer. */
function finalAnswer(text: string): string | undefined {
  const at = text.toLowerCase().lastIndexOf('answer:');
  if (at < 0) return undefined;
  const line = text.slice(at + 'answer:'.length).replace(/^[\s*]+/, '').split('\n')[0];
  return line.replace(/^[`*\s]+|[`*\s]+$/g, '');
}

const plain = (text: string) =>
  text.toLowerCase().replace(/\b(?:a|an|the)\b/g, ' ').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/** Python writes the same value in more than one way: 'a' or "a", [1,2] or [1, 2]. Spaces inside strings count. */
function pythonValue(text: string): string {
  const parts = text.match(/'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|[^'"\s]+/g) ?? [];
  return parts
    .map((part) => (/^['"]/.test(part) ? JSON.stringify(part.slice(1, -1).replace(/\\(['"])/g, '$1')) : part))
    .join('');
}

export function isCorrect(prompt: Pick<Prompt, 'kind' | 'expected'>, text: string): boolean {
  const [expected] = prompt.expected;
  switch (prompt.kind) {
    case 'number': {
      const number = finalAnswer(text)?.replaceAll(',', '').match(/-?\d+(?:\.\d+)?/)?.[0];
      return number !== undefined && Number(number) === Number(expected);
    }
    case 'value': {
      const value = finalAnswer(text);
      // A right string without its quotes still counts.
      return value !== undefined && [value, `'${value}'`].some((v) => pythonValue(v) === pythonValue(expected));
    }
    case 'letter':
      return text.trim().match(/^[*(\s]*([A-E])(?![A-Za-z])/)?.[1] === expected;
    case 'label':
      return plain(text) === plain(expected);
    case 'text':
      return prompt.expected.some((answer) => plain(answer) === plain(text));
  }
}
