import { T } from "gt-react";
import { OrbitIcon } from "lucide-react";
import { Button } from "../components/ui/button";

export function ResearchIntro({ open, disabled }: { open: () => void; disabled: boolean }) {
  return (
    <section className="mb-7 space-y-3 rounded-2xl border bg-muted/40 p-5">
      <h2 className="flex items-center gap-2 text-xl font-semibold tracking-tight">
        <OrbitIcon className="size-5 text-primary" />
        <T>Welcome to Kepler</T>
      </h2>
      <p className="text-sm leading-relaxed text-muted-foreground">
        <T>
          Connect an assistant below to ask questions. Connect two providers to compare independent
          reviews. You can also start with a paper and add AI later.
        </T>
      </p>
      <Button variant="outline" onClick={open} disabled={disabled}>
        <T>Start with papers and notes</T>
      </Button>
    </section>
  );
}
