import type { ReactNode } from "react";

import { Attribution, BrandMark } from "./Brand";
import { ThemeToggle } from "./ThemeToggle";

/** What someone sees outside the dashboard itself: one card, as on the web app's own sign-in page. */
export function CenteredPage({ children }: { readonly children: ReactNode }) {
  return (
    <main className="mx-auto flex min-h-dvh w-full max-w-xl flex-col justify-center px-4 py-10 sm:px-0">
      <section className="dialog-glass flex flex-col gap-6 rounded-2xl border p-6">
        <div className="flex items-center justify-between gap-3">
          <BrandMark />
          <ThemeToggle />
        </div>
        {children}
        <div className="border-t pt-4">
          <Attribution />
        </div>
      </section>
    </main>
  );
}
