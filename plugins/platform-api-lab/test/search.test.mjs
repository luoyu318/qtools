import test from 'node:test';
import assert from 'node:assert/strict';
import { searchResults } from '../backend/search.mjs';

test('supports command-mode queries with spaces and surrounding whitespace', () => {
  assert.equal(searchResults('  qtlab upper hello world  ')[0]?.title, 'HELLO WORLD');
  assert.equal(searchResults('qtlab reverse 你好世界')[0]?.title, '界世好你');
  assert.equal(searchResults('qtlab length Qtools')[0]?.title, '6');
});

test('keeps the legacy colon-delimited commands working', () => {
  assert.equal(searchResults('qtlab:upper:hello world')[0]?.title, 'HELLO WORLD');
  assert.equal(searchResults('qtlab:reverse:你好')[0]?.title, '好你');
  assert.equal(searchResults('qtlen:Qtools')[0]?.title, '6');
  assert.equal(searchResults('qtlab:upper:hello world')[0]?.title, searchResults('qtlab upper hello world')[0]?.title);
});

test('offers three command completions for partial and complete command roots', () => {
  for (const query of ['qtl', 'qtlab']) {
    const candidates = searchResults(query);
    assert.equal(candidates.length, 3);
    assert.deepEqual(candidates.map(result => result.completion), [
      'qtlab upper ', 'qtlab reverse ', 'qtlab length ',
    ]);
    assert.ok(candidates.every(result => result.data === undefined));
  }
  assert.deepEqual(searchResults('qtlab up').map(result => result.completion), ['qtlab upper ']);
});

test('shows command help when an operation has no input or is unknown', () => {
  assert.equal(searchResults('qtlab upper')[0]?.title, 'API Lab · upper 用法');
  assert.equal(searchResults('qtlab unknown text')[0]?.title, 'API Lab 命令帮助');
});

test('preserves payload spaces and punctuation', () => {
  assert.equal(searchResults('qtlab upper hello  world:again')[0]?.title, 'HELLO  WORLD:AGAIN');
});

test('handles Unicode code points and keeps large results within host limits', () => {
  assert.equal(searchResults('qtlab reverse A😀中')[0]?.title, '中😀A');
  assert.equal(searchResults('qtlab length A😀中')[0]?.title, '3');
  assert.equal(searchResults('qtlab upper straße')[0]?.title, 'STRASSE');
  const value = 'ß'.repeat(160);
  const result = searchResults(`qtlab upper ${value}`)[0];
  assert.equal(result?.data.value, 'SS'.repeat(160));
  assert.equal([...result.title].length, 128);
  assert.ok(result.id.length <= 80);
});

test('ignores whitespace-only, malformed, and unrelated queries', () => {
  assert.deepEqual(searchResults('   '), []);
  assert.deepEqual(searchResults('qtlabx upper hello'), []);
  assert.deepEqual(searchResults('unrelated'), []);
  assert.deepEqual(searchResults(null), []);
});
