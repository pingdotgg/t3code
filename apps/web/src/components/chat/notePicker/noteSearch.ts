export function noteQueryWords(query: string): ReadonlyArray<string> {
  return query.toLowerCase().split(/\s+/u).filter(Boolean);
}

export function noteTitleMatches(title: string, words: ReadonlyArray<string>): boolean {
  const normalizedTitle = title.toLowerCase();
  return words.every((word) => normalizedTitle.includes(word));
}
