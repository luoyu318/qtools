import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { decodeBase64ToUtf8, encodeUtf8ToBase64 } from './dist/base64.js';

function loadRuntimeApi() {
  const window = {};
  const context = { window, TextEncoder, TextDecoder, Uint8Array, btoa, atob, String, Error, RegExp };
  vm.runInNewContext(readFileSync(new URL('./dist/base64-runtime.js', import.meta.url), 'utf8'), context);
  return window.QtoolsBase64;
}

describe('Base64 plugin UTF-8 conversion', () => {
  it('encodes standard ASCII Base64', () => {
    expect(encodeUtf8ToBase64('Hello, Qtools!')).toBe('SGVsbG8sIFF0b29scyE=');
  });

  it('round-trips Chinese text and supplementary Unicode characters', () => {
    const text = '中文转换 🧩 𠮷';
    expect(decodeBase64ToUtf8(encodeUtf8ToBase64(text))).toBe(text);
  });

  it('supports empty input', () => {
    expect(encodeUtf8ToBase64('')).toBe('');
    expect(decodeBase64ToUtf8('')).toBe('');
  });

  it('accepts unpadded Base64 and whitespace between groups', () => {
    const encoded = encodeUtf8ToBase64('中文🧩').replace(/=+$/, '');
    expect(decodeBase64ToUtf8(`${encoded.slice(0, 4)} ${encoded.slice(4)}`)).toBe('中文🧩');
  });

  it.each(['a', 'YQ=', 'YWI==', 'YQ===', 'Y!Q=', '-_8='])('rejects malformed Base64: %s', (input) => {
    expect(() => decodeBase64ToUtf8(input)).toThrow();
  });

  it('reports bytes that are valid Base64 but invalid UTF-8', () => {
    expect(() => decodeBase64ToUtf8('/w==')).toThrow('不是有效的 UTF-8 文本');
  });

  it('keeps the isolated browser runtime behavior aligned with the tested conversion module', () => {
    const runtime = loadRuntimeApi();
    const samples = ['', 'plain text', '中文转换 🧩 𠮷', '\u0000\nemoji 🚀'];
    for (const text of samples) {
      const encoded = runtime.encodeUtf8ToBase64(text);
      expect(encoded).toBe(encodeUtf8ToBase64(text));
      expect(runtime.decodeBase64ToUtf8(encoded)).toBe(decodeBase64ToUtf8(encoded));
    }
    expect(() => runtime.decodeBase64ToUtf8('/w==')).toThrow('不是有效的 UTF-8 文本');
  });
});
