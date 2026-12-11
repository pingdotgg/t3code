/**
 * T3's stylesheet for app controls, sent as `hostContext.styles.css.controls`. Apps mark controls
 * with `data-variant` / `data-slot` and stay host-agnostic; this styles them with the theme.
 */
export const MCP_APP_HOST_CONTROLS_CSS = `
html, body {
  -webkit-font-smoothing: antialiased;
  font-size: var(--font-text-sm-size, 13px);
  line-height: 1.45;
}
button[data-variant],
input[data-slot="input"],
select[data-slot="select"] {
  font-family: inherit;
  font-size: var(--font-text-sm-size, 13px);
  line-height: 1.25;
  border-radius: var(--border-radius-md, 8px);
  transition: background-color 120ms ease, border-color 120ms ease, box-shadow 120ms ease, transform 100ms ease, opacity 120ms ease;
}
button[data-variant] {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  height: 32px;
  padding: 0 11px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
  user-select: none;
  border: 1px solid transparent;
}
button[data-variant]:active:not(:disabled) {
  transform: scale(0.97);
}
button[data-variant]:disabled {
  opacity: 0.6;
  pointer-events: none;
}
button[data-variant]:focus-visible,
input[data-slot="input"]:focus-visible,
select[data-slot="select"]:focus-visible {
  outline: none;
  box-shadow: 0 0 0 2px var(--color-ring-primary);
}
button[data-variant="primary"] {
  background: var(--color-background-inverse);
  color: var(--color-text-inverse);
  border-color: var(--color-background-inverse);
  box-shadow: inset 0 1px 0 rgb(255 255 255 / 0.16), var(--shadow-sm);
}
button[data-variant="primary"]:hover:not(:disabled) {
  opacity: 0.9;
}
button[data-variant="outline"] {
  background: var(--color-background-primary);
  color: var(--color-text-primary);
  border-color: var(--color-border-secondary);
  box-shadow: inset 0 1px 0 rgb(255 255 255 / 0.08), 0 1px 2px rgb(0 0 0 / 0.05);
}
button[data-variant="outline"]:hover:not(:disabled) {
  background: var(--color-background-secondary);
}
button[data-variant="ghost"] {
  background: transparent;
  color: var(--color-text-secondary);
  border-color: transparent;
}
button[data-variant="ghost"]:hover:not(:disabled) {
  background: var(--color-background-tertiary);
  color: var(--color-text-primary);
}
button[data-size="sm"] {
  height: 28px;
  padding: 0 9px;
  font-size: var(--font-text-xs-size, 12px);
}
input[data-slot="input"],
select[data-slot="select"] {
  height: 32px;
  padding: 0 10px;
  background: var(--color-background-primary);
  color: var(--color-text-primary);
  border: 1px solid var(--color-border-secondary);
  box-shadow: var(--shadow-hairline);
  outline: none;
}
input[data-slot="input"]::placeholder {
  color: var(--color-text-secondary);
}
[data-slot="card"] {
  background: var(--color-background-secondary);
  border: 1px solid var(--color-border-primary);
  border-radius: var(--border-radius-lg, 10px);
  box-shadow: var(--shadow-hairline);
  transition: border-color 120ms ease, background-color 120ms ease, box-shadow 120ms ease;
}
[data-slot="card"][data-selected="true"] {
  border-color: var(--color-ring-primary);
  box-shadow: 0 0 0 1px var(--color-ring-primary), var(--shadow-sm);
}
[data-slot="tabs"] {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 3px;
  background: var(--color-background-tertiary);
  border-radius: var(--border-radius-md, 8px);
}
[data-slot="tab"] {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  height: 26px;
  padding: 0 10px;
  font-size: var(--font-text-xs-size, 12px);
  font-weight: 500;
  color: var(--color-text-secondary);
  background: transparent;
  border: 0;
  border-radius: var(--border-radius-sm, 6px);
  cursor: pointer;
  transition: background-color 120ms ease, color 120ms ease, box-shadow 120ms ease;
}
[data-slot="tab"]:hover {
  color: var(--color-text-primary);
}
[data-slot="tab"][data-active="true"] {
  background: var(--color-background-primary);
  color: var(--color-text-primary);
  box-shadow: var(--shadow-sm);
}
[data-slot="badge"] {
  display: inline-flex;
  align-items: center;
  height: 20px;
  padding: 0 7px;
  font-size: 11px;
  font-weight: 500;
  color: var(--color-text-secondary);
  background: var(--color-background-tertiary);
  border: 1px solid var(--color-border-primary);
  border-radius: var(--border-radius-full, 9999px);
}
`.trim();
