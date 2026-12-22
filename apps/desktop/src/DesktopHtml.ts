export const escapeHtml = (value: string) =>
  value.replace(
    /[&<>"']/g,
    (char) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char] ?? char,
  );

// Replace once so text from the user or a translation cannot introduce another slot.
export function renderHtml(template: string, values: Record<string, string>) {
  return template.replace(/__([a-zA-Z]+)__/g, (_, key: string) => {
    const value = values[key];
    if (value === undefined) throw new Error(`Missing HTML value: ${key}`);
    return value;
  });
}
