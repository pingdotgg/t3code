import type { ScopedThreadRef } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { useState } from "react";

import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";
import { pluginPanelQuery } from "../rpc/plugins";
import { useEnvironmentQuery } from "../state/query";

export function PluginDataPanel({
  threadRef,
  pluginId,
  panelId,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly pluginId: string;
  readonly panelId: string;
}) {
  const gt = useGT();
  const [filter, setFilter] = useState("");
  const { data, error, isPending, refresh } = useEnvironmentQuery(
    pluginPanelQuery({
      environmentId: threadRef.environmentId,
      input: { pluginId, panelId, threadId: threadRef.threadId },
    }),
  );
  const term = filter.trim().toLocaleLowerCase();
  const rows = data?.rows.filter(({ title, subtitle, detail }) =>
    [title, subtitle, detail].some((value) => value?.toLocaleLowerCase().includes(term)),
  );

  return (
    <section className="min-h-0 flex-1 overflow-auto p-4 text-body">
      <div className="flex items-center gap-2">
        <Input
          aria-label={gt("Filter panel entries")}
          placeholder={gt("Filter entries")}
          value={filter}
          onChange={(event) => setFilter(event.target.value)}
        />
        <Button variant="secondary" size="sm" onClick={refresh} disabled={isPending}>
          <T>Refresh</T>
        </Button>
      </div>
      {error && (
        <p className="mt-3 text-destructive" role="alert">
          {error}
        </p>
      )}
      {isPending && data === null && (
        <p className="mt-3" role="status">
          <T>Loading…</T>
        </p>
      )}
      {data?.summary && <p className="mt-3 text-label">{data.summary}</p>}
      {rows?.length === 0 && (
        <p className="mt-3 text-muted-foreground">
          <T>No entries to show.</T>
        </p>
      )}
      {rows && rows.length > 0 && (
        <ul className="mt-3 divide-y divide-border">
          {rows.map(({ id, title, subtitle, detail }) => {
            const content = (
              <>
                <span className="block wrap-anywhere text-label">{title}</span>
                {subtitle && (
                  <span className="block wrap-anywhere text-muted-foreground">{subtitle}</span>
                )}
              </>
            );
            return (
              <li className="py-2" key={id}>
                {detail ? (
                  <details>
                    <summary className="cursor-pointer list-none">
                      {content}
                      <span className="text-muted-foreground">
                        <T>Details</T>
                      </span>
                    </summary>
                    <p className="mt-2 whitespace-pre-wrap wrap-anywhere">{detail}</p>
                  </details>
                ) : (
                  content
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
