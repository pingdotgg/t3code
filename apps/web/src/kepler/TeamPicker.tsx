import { Link } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { Button } from "../components/ui/button";
import type { Destination } from "./manuscriptWorkflow";

export function TeamPicker({
  choices,
  picks,
  change,
  review = false,
}: {
  choices: Destination[];
  picks: string[];
  change: (keys: string[]) => void;
  review?: boolean;
}) {
  const gt = useGT();
  const limit = review ? 5 : 4;
  const available = choices.filter(
    (c, i) => choices.findIndex((x) => x.provider.driver === c.provider.driver) === i,
  );
  const firstPair = available.slice(0, 2);
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-sm font-medium">
          {review ? gt`Reviewers` : gt`Who should answer?`} · {picks.length}/{limit}
        </span>
        <Link to="/settings/providers" className="text-xs underline underline-offset-4">
          {choices.length ? gt`Manage accounts` : gt`Connect an AI account`}
        </Link>
      </div>
      {!choices.length ? (
        <div className="space-y-3 rounded-lg bg-muted/60 p-4">
          <p className="text-sm">
            <T>
              In Providers, choose an assistant such as Codex or Claude Code and sign in with a
              supported account. Return here to choose a model.
            </T>
          </p>
          <p className="text-xs text-muted-foreground">
            <T>You can still search papers, check quotes and write in the studio.</T>
          </p>
        </div>
      ) : (
        <>
          <select
            className="w-full min-w-0 rounded-lg border bg-background p-2 text-sm"
            value=""
            aria-label={review ? gt`Add a reviewer` : gt`Add a model`}
            disabled={picks.length >= limit}
            onChange={(e) => {
              if (e.target.value) change([...picks, e.target.value]);
            }}
          >
            <option value="">
              {review ? gt`Add a reviewer from Providers` : gt`Add a model (up to four)`}
            </option>
            {choices.map((c) => (
              <option key={c.key} value={c.key} disabled={picks.includes(c.key)}>
                {c.label}
              </option>
            ))}
          </select>
          {!picks.length && firstPair.length === 2 && (
            <div className="flex flex-wrap items-center gap-2">
              <Button variant="outline" onClick={() => change(firstPair.map((c) => c.key))}>
                <T>Select both models</T>
              </Button>
              <span className="text-xs break-all text-muted-foreground">
                {firstPair.map((c) => c.label).join(" + ")}
              </span>
            </div>
          )}
        </>
      )}
      {picks.map((key) => {
        const c = choices.find((item) => item.key === key);
        return (
          <div
            key={key}
            className="flex items-center justify-between gap-2 rounded-lg border px-3 py-1 text-xs"
          >
            <span className="min-w-0 break-all">
              {c?.label ?? gt`Unavailable selection`}
              {c && (
                <span className="block text-muted-foreground">
                  {c.provider.auth.status}{" "}
                  {c.provider.auth.endpointUnknown
                    ? gt`Endpoint unknown`
                    : c.provider.auth.endpoint}
                </span>
              )}
            </span>
            <Button variant="ghost" onClick={() => change(picks.filter((k) => k !== key))}>
              <T>Remove</T>
            </Button>
          </div>
        );
      })}
    </div>
  );
}
