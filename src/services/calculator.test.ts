import { describe, expect, it } from 'vitest';
import { evaluateExpression } from './calculator';

describe('calculator', () => {
  it.each([['(128 + 36) * 2', 328], ['2+3*4', 14], ['-(2+3)/2', -2.5], ['.5 + .25', .75], ['0.1+0.2', .3], ['4×3−2', 10], ['1e3/2', 500]])('evaluates %s', (input, expected) => {
    expect(evaluateExpression(input)).toBe(expected);
  });
  it.each(['1/0', '(2+3', 'alert(1)', '2**3', '', 'fetch("https://example.com")', '1e999'])('rejects unsafe or invalid input %s', input => {
    expect(() => evaluateExpression(input)).toThrow();
  });
});
