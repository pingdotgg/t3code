import type { DesktopPreviewAnnotationTheme } from "@dume/contracts/ipc";

const readVariable = (styles: CSSStyleDeclaration, name: string, fallback: string): string =>
  styles.getPropertyValue(name).trim() || fallback;

export function readPreviewAnnotationTheme(): DesktopPreviewAnnotationTheme {
  const root = document.documentElement;
  const styles = getComputedStyle(root);
  return {
    colorScheme: root.classList.contains("dark") ? "dark" : "light",
    radius: readVariable(styles, "--radius", "0.625rem"),
    background: readVariable(styles, "--background", "white"),
    foreground: readVariable(styles, "--contrast-foreground", "#0b3b36"),
    popover: readVariable(styles, "--popover", "white"),
    popoverForeground: readVariable(styles, "--contrast-popover-foreground", "#0b3b36"),
    primary: readVariable(styles, "--primary", "#0b3b36"),
    primaryForeground: readVariable(styles, "--primary-foreground", "white"),
    muted: readVariable(styles, "--muted", "#e4efea"),
    mutedForeground: readVariable(styles, "--contrast-muted-foreground", "#435e58"),
    accent: readVariable(styles, "--accent", "#e4efea"),
    accentForeground: readVariable(styles, "--contrast-accent-foreground", "#0b3b36"),
    border: readVariable(styles, "--contrast-border", "#cfdfd8"),
    input: readVariable(styles, "--contrast-input", "#b9cec5"),
    ring: readVariable(styles, "--ring", "#0b3b36"),
    fontSans: readVariable(styles, "--font-sans", styles.fontFamily || "system-ui, sans-serif"),
    fontMono: readVariable(styles, "--font-mono", "ui-monospace, monospace"),
  };
}
