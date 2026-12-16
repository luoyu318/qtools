const HELP_EXAMPLES = Object.freeze({
  upper: ':qtlab upper hello world',
  reverse: ':qtlab reverse 你好世界',
  length: ':qtlab length Qtools',
});
const OPERATION_LABELS = Object.freeze({
  upper: '转为大写',
  reverse: '反转文本',
  length: '计算字符数',
});

function completionResults(operations) {
  return operations.map(operation => ({
    id: `complete-${operation}`,
    title: `${operation} · ${OPERATION_LABELS[operation]}`,
    subtitle: '补全后输入文本参数',
    completion: `qtlab ${operation} `,
  }));
}

function helpResult(operation) {
  const examples = operation ? [HELP_EXAMPLES[operation]] : Object.values(HELP_EXAMPLES);
  const value = examples.join('\n');
  return [{
    id: operation ? `help-${operation}` : 'help',
    title: operation ? `API Lab · ${operation} 用法` : 'API Lab 命令帮助',
    subtitle: `${examples.join(' · ')}；按 Enter 或点击复制示例。`,
    data: { value },
  }];
}

function resultTitle(value) {
  const characters = [...value];
  return characters.length <= 128 ? value : `${characters.slice(0, 127).join('')}…`;
}

export function searchResults(query) {
  if (typeof query !== 'string') return [];
  const normalized = query.trim();
  const command = /^([^\s]+)(?:\s+([^\s]+)(?:\s+([\s\S]+))?)?$/i.exec(normalized);
  const legacy = /^(?:qtlab:(upper|reverse|length):([\s\S]+)|qtlen:([\s\S]+))$/i.exec(normalized);
  const commandRoot = command?.[1].toLowerCase();
  if (commandRoot && 'qtlab'.startsWith(commandRoot)) {
    if (commandRoot !== 'qtlab') return command[2] ? [] : completionResults(Object.keys(HELP_EXAMPLES));
    if (!command[2]) return completionResults(Object.keys(HELP_EXAMPLES));
    const typedOperation = command[2].toLowerCase();
    const matchingOperations = Object.keys(HELP_EXAMPLES).filter(operation => operation.startsWith(typedOperation));
    if (matchingOperations.length && !Object.hasOwn(HELP_EXAMPLES, typedOperation)) return completionResults(matchingOperations);
  }
  if (!command || commandRoot !== 'qtlab') {
    if (!legacy) return [];
  }

  const operation = commandRoot === 'qtlab'
    ? command[2]?.toLowerCase()
    : legacy[1]?.toLowerCase() ?? 'length';
  if (!operation || !Object.hasOwn(HELP_EXAMPLES, operation)) return helpResult();

  const input = (commandRoot === 'qtlab' ? command[3] : legacy[2] ?? legacy[3])?.trim();
  if (!input) return helpResult(operation);

  let value;
  if (operation === 'upper') value = input.toLocaleUpperCase();
  else if (operation === 'reverse') value = [...input].reverse().join('');
  else value = String([...input].length);
  return [{
    id: `result-${operation}`,
    title: resultTitle(value),
    subtitle: `API Lab · ${operation} · 按 Enter 或点击执行并复制结果`,
    data: { value },
  }];
}
