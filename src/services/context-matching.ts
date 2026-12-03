import { evaluateExpression } from './calculator';

export type TextToolId = 'json' | 'time' | 'calc';

export function matchTextContext(value: string): TextToolId[] {
  const text = value.trim();
  if (!text || text.length > 1_000_000) return [];

  const matches: TextToolId[] = [];
  const timestamp = /^-?\d{10}(?:\d{3})?$/.test(text);
  const zonedDate = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/i.test(text);
  if (timestamp || (zonedDate && Number.isFinite(Date.parse(text)))) matches.push('time');

  if (!timestamp && (text.startsWith('{') || text.startsWith('['))) {
    try {
      JSON.parse(text);
      matches.push('json');
    } catch {
      // Invalid JSON stays searchable as ordinary text and is not auto-routed.
    }
  }

  // Require an operator so ordinary numbers and words are not treated as calculations.
  if (!timestamp && /[+*/()%×÷−-]/.test(text)) {
    try {
      evaluateExpression(text.replaceAll('×', '*').replaceAll('÷', '/'));
      matches.push('calc');
    } catch {
      // Keep malformed expressions in the search field for normal launcher behavior.
    }
  }
  return matches;
}
