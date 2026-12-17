import type { ReactNode } from "react";

export function T({ children }: { readonly children?: ReactNode }) {
  return <>{children}</>;
}

export function Var({ children }: { readonly children?: ReactNode }) {
  return <>{children}</>;
}

// oxlint-disable-next-line t3code/no-hookless-use-function -- gt-react shim for standalone mobile WebView bundle
export function useLocale(): string {
  return "en";
}

function renderTemplate(strings: TemplateStringsArray, values: readonly unknown[]): string {
  let out = "";
  for (let i = 0; i < strings.length; i++) {
    out += strings[i] ?? "";
    if (i < values.length) {
      const val = values[i];
      if (val !== null && typeof val === "object" && !Array.isArray(val)) {
        const first = Object.values(val as Record<string, unknown>)[0];
        out += first == null ? "" : String(first);
      } else if (val != null) {
        out += String(val);
      }
    }
  }
  return out;
}

export function part(strings: TemplateStringsArray, ...values: unknown[]): string {
  return renderTemplate(strings, values);
}

export function plural(
  { count }: { readonly count: number },
  forms: { readonly one?: string; readonly other: string },
): string {
  return count === 1 && forms.one !== undefined ? forms.one : forms.other;
}

function gtImpl(
  strings: TemplateStringsArray | Record<string, unknown> | string,
  ...values: unknown[]
): unknown {
  if (typeof strings === "string") return strings;
  if (!Array.isArray(strings)) return gtImpl;
  return renderTemplate(strings as TemplateStringsArray, values);
}

// oxlint-disable-next-line t3code/no-hookless-use-function -- gt-react shim for standalone mobile WebView bundle
export function useGT() {
  return gtImpl;
}
