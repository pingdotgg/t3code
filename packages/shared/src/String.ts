export function truncate(text: string, maxLength = 50): string {
  const trimmed = text.trim();
  const characters = Array.from(trimmed);
  if (characters.length <= maxLength) {
    return trimmed;
  }

  let end = Math.trunc(maxLength);
  while (end > 0 && /\p{M}/u.test(characters[end] ?? "")) {
    end -= 1;
  }
  // Regional indicators pair up from the start of their run, so an odd count
  // before the cut means it would split a flag.
  if (/\p{RI}/u.test(characters[end] ?? "")) {
    let pairedIndicators = 0;
    while (/\p{RI}/u.test(characters[end - 1 - pairedIndicators] ?? "")) {
      pairedIndicators += 1;
    }
    end -= pairedIndicators % 2;
  }

  return `${characters.slice(0, end).join("").trimEnd()}...`;
}
