export function SearchHighlight({ text, query }: { text: string; query: string }) {
  const terms = [...new Set(query.trim().split(/\s+/).filter(Boolean))]
    .sort((left, right) => right.length - left.length)
    .map(term => term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  if (!terms.length) return <>{text}</>;

  const pattern = new RegExp(terms.join('|'), 'gi');
  const parts = [];
  let start = 0;
  for (const match of text.matchAll(pattern)) {
    const index = match.index!;
    if (index > start) parts.push(text.slice(start, index));
    parts.push(<mark className="search-highlight" key={index}>{match[0]}</mark>);
    start = index + match[0].length;
  }
  if (start < text.length) parts.push(text.slice(start));
  return <>{parts}</>;
}
