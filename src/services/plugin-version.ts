/** SemVer precedence without coercing identifiers to floating point numbers. */
export function pluginVersionOrder(left: string, right: string): number {
  const parts = (value: string) => value.split('+')[0].split('-');
  const [leftCore, ...leftPre] = parts(left), [rightCore, ...rightPre] = parts(right);
  const a = leftCore.split('.'), b = rightCore.split('.');
  if (a.length !== 3 || b.length !== 3 || [...a, ...b].some(value => !/^\d+$/.test(value))) return 0;
  for (let index = 0; index < 3; index++) {
    const x = BigInt(a[index]), y = BigInt(b[index]);
    if (x !== y) return x < y ? -1 : 1;
  }
  if (!leftPre.length || !rightPre.length) return leftPre.length ? -1 : rightPre.length ? 1 : 0;
  const x = leftPre.join('-').split('.'), y = rightPre.join('-').split('.');
  for (let index = 0; index < Math.max(x.length, y.length); index++) {
    if (x[index] === undefined || y[index] === undefined) return x[index] === undefined ? -1 : 1;
    if (x[index] === y[index]) continue;
    const xn = /^\d+$/.test(x[index]), yn = /^\d+$/.test(y[index]);
    if (xn && yn) return BigInt(x[index]) < BigInt(y[index]) ? -1 : 1;
    if (xn !== yn) return xn ? -1 : 1;
    return x[index] < y[index] ? -1 : 1;
  }
  return 0;
}
