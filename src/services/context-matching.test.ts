import { describe, expect, it } from 'vitest';
import { matchTextContext } from './context-matching';

describe('matchTextContext', () => {
  it('routes valid JSON to the JSON tool', () => {
    expect(matchTextContext('{"name":"Qtools"}')).toEqual(['json']);
  });

  it('routes supported timestamps and zoned date strings', () => {
    expect(matchTextContext('1796169600')).toEqual(['time']);
    expect(matchTextContext('2026-12-02T10:00:00+08:00')).toEqual(['time']);
  });

  it('routes arithmetic expressions while leaving plain numbers and malformed input alone', () => {
    expect(matchTextContext('(6+8)*3')).toEqual(['calc']);
    expect(matchTextContext('42')).toEqual([]);
    expect(matchTextContext('{broken json')).toEqual([]);
    expect(matchTextContext('2+')).toEqual([]);
  });

  it('does not confuse a signed timestamp with an arithmetic expression', () => {
    expect(matchTextContext('-1796169600')).toEqual(['time']);
  });

  it('ignores oversized pasted text', () => {
    expect(matchTextContext('{"x":"' + 'a'.repeat(1_000_000) + '"}')).toEqual([]);
  });
});
