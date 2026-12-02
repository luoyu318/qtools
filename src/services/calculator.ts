export function evaluateExpression(source: string): number {
  if (source.length > 500) throw new Error('算式过长，请控制在 500 个字符以内');
  const text = source.replace(/\s/g, '').replace(/×/g, '*').replace(/÷/g, '/').replace(/−/g, '-');
  let position = 0;
  function atom(): number {
    if (text[position] === '+') { position++; return atom(); }
    if (text[position] === '-') { position++; return -atom(); }
    if (text[position] === '(') {
      position++; const value = sum();
      if (text[position++] !== ')') throw new Error('括号不匹配');
      return value;
    }
    const match = text.slice(position).match(/^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/);
    if (!match) throw new Error('请检查数字和运算符');
    position += match[0].length;
    return Number(match[0]);
  }
  function product(): number {
    let value = atom();
    while (text[position] === '*' || text[position] === '/') {
      const op = text[position++], right = atom();
      if (op === '/' && right === 0) throw new Error('不能除以零');
      value = op === '*' ? value * right : value / right;
    }
    return value;
  }
  function sum(): number {
    let value = product();
    while (text[position] === '+' || text[position] === '-') {
      const op = text[position++], right = product();
      value = op === '+' ? value + right : value - right;
    }
    return value;
  }
  const result = sum();
  if (position !== text.length) throw new Error('存在不支持的字符');
  if (!Number.isFinite(result)) throw new Error('结果超出范围');
  return Number(result.toPrecision(12));
}
