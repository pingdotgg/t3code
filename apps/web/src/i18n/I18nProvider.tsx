import { GTProvider } from "gt-react";
import type { ReactNode } from "react";

export function I18nProvider({ children }: { readonly children: ReactNode }) {
  return <GTProvider>{children}</GTProvider>;
}
