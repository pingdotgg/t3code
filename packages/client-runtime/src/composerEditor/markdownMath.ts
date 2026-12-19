type MathRanges = (text: string) => Array<{ start: number; end: number }>;

// Formulas come from the app's Markdown renderer (Words), which each app initializes itself.
// The app's entry into this editor installs it before building a document.
let findMath: MathRanges = () => [];

export function installMarkdownMathRanges(find: MathRanges): void {
  findMath = find;
}

export function markdownMathRanges(text: string): Array<{ start: number; end: number }> {
  return findMath(text);
}
