(() => {
  const INVALID_BASE64 = '输入不是有效的标准 Base64 内容。';

  function encodeUtf8ToBase64(text) {
    const bytes = new TextEncoder().encode(text);
    const chunks = [];
    for (let offset = 0; offset < bytes.length; offset += 0x8000) {
      chunks.push(String.fromCharCode(...bytes.subarray(offset, offset + 0x8000)));
    }
    return btoa(chunks.join(''));
  }

  function decodeBase64ToUtf8(input) {
    const compact = input.replace(/\s+/g, '');
    if (compact.length === 0) return '';
    const match = /^(?<payload>[A-Za-z0-9+/]*)(?<padding>={0,2})$/.exec(compact);
    if (!match) throw new Error(INVALID_BASE64);
    const payload = match.groups.payload;
    const padding = match.groups.padding.length;
    const remainder = payload.length % 4;
    if (remainder === 1) throw new Error(INVALID_BASE64);
    const requiredPadding = remainder === 0 ? 0 : 4 - remainder;
    if (padding > 0 && (compact.length % 4 !== 0 || padding !== requiredPadding)) throw new Error(INVALID_BASE64);
    let binary;
    try { binary = atob(payload + '='.repeat(requiredPadding)); }
    catch { throw new Error(INVALID_BASE64); }
    const bytes = Uint8Array.from(binary, character => character.charCodeAt(0));
    try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
    catch { throw new Error('Base64 数据不是有效的 UTF-8 文本。'); }
  }

  window.QtoolsBase64 = Object.freeze({ encodeUtf8ToBase64, decodeBase64ToUtf8 });
})();
