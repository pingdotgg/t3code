// Substitute once so the preview's own HTML, CSS and text pass through verbatim.
// Callers escape or sanitize each value for its position in the document.
export function previewHtml(template: string, values: Record<string, string>) {
  // Browsers append whitespace after </body> to the text of preformatted pages.
  const source = template.replace(/<\/body>\s*<\/html>\s*$/, "</body></html>");
  return source.replace(/__([a-z]+)__/g, (_, key: string) => {
    const value = values[key];
    if (value === undefined) throw new Error(`Missing preview value: ${key}`);
    return value;
  });
}
