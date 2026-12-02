import { useAtomValue } from "@effect/atom-react";
import {
  EnvironmentId,
  type BotDeliverable,
  type BotDeliverableItem,
  type BotDeliverableKind,
} from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { useEnvironmentSettings } from "../../hooks/useSettings";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";

type KindFilter = BotDeliverableKind | "all";

function KindLabel(props: { readonly kind: BotDeliverableKind }) {
  switch (props.kind) {
    case "report":
      return <T>Report</T>;
    case "file":
      return <T>File</T>;
    case "draft_pr":
      return <T>Draft PR</T>;
    case "test_result":
      return <T>Test result</T>;
  }
}

function isHttpLink(reference: string): boolean {
  return reference.startsWith("https://") || reference.startsWith("http://");
}

function ItemRow(props: { readonly item: BotDeliverableItem }) {
  const { item } = props;
  return (
    <li className="flex flex-wrap items-center gap-2 text-2xs">
      <span className="rounded-full bg-muted px-2 py-0.5 font-medium">
        <KindLabel kind={item.kind} />
      </span>
      <span>{item.label}</span>
      {item.kind === "draft_pr" && isHttpLink(item.reference) ? (
        <a
          href={item.reference}
          target="_blank"
          rel="noreferrer"
          className="rounded-sm text-muted-foreground hover:text-foreground hover:underline focus-visible:outline-2 focus-visible:outline-ring"
        >
          {item.reference}
        </a>
      ) : (
        <span className="font-mono text-muted-foreground">{item.reference}</span>
      )}
      {item.passed === undefined ? null : (
        <span className="font-medium">{item.passed ? <T>Passed</T> : <T>Failed</T>}</span>
      )}
    </li>
  );
}

export function BotDeliverablesPanel(props: {
  readonly environmentId: EnvironmentId;
  readonly deliverables: ReadonlyArray<BotDeliverable>;
  readonly canOperate: boolean;
  readonly busyId: string | null;
  readonly kindFilter: KindFilter;
  readonly onKindFilterChange: (filter: KindFilter) => void;
  readonly onPublish: (id: string) => void;
  readonly onRevoke: (id: string) => void;
}) {
  const {
    environmentId,
    deliverables,
    canOperate,
    busyId,
    kindFilter,
    onKindFilterChange,
    onPublish,
    onRevoke,
  } = props;
  const gt = useGT();

  const filters: ReadonlyArray<{ readonly key: KindFilter; readonly label: string }> = [
    { key: "all", label: gt("All") },
    { key: "report", label: gt("Reports") },
    { key: "file", label: gt("Files") },
    { key: "draft_pr", label: gt("Draft PRs") },
    { key: "test_result", label: gt("Tests") },
  ];

  const visible =
    kindFilter === "all"
      ? deliverables
      : deliverables.filter((deliverable) =>
          deliverable.items.some((item) => item.kind === kindFilter),
        );

  return (
    <section aria-label={gt("Bot deliverables")} className="mb-4 rounded-xl border p-4">
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <h2 className="text-sm font-semibold">
          <T>Bot deliverables</T>
        </h2>
        <div className="flex flex-wrap gap-1">
          {filters.map((filter) => (
            <Button
              key={filter.key}
              size="sm"
              variant={kindFilter === filter.key ? "default" : "outline"}
              onClick={() => onKindFilterChange(filter.key)}
            >
              {filter.label}
            </Button>
          ))}
        </div>
      </div>
      {visible.length === 0 ? (
        <p className="text-2xs text-muted-foreground">
          <T>No deliverables yet</T>
        </p>
      ) : (
        <ul className="flex flex-col gap-3">
          {visible.map((deliverable) => {
            const busy = busyId === deliverable.id;
            return (
              <li key={deliverable.id} className="rounded-lg border p-3">
                <div className="mb-1.5 flex flex-wrap items-center gap-2">
                  <span className="text-sm font-medium">{deliverable.title}</span>
                  <span className="rounded-full bg-muted px-2 py-0.5 text-2xs font-medium">
                    v{deliverable.version}
                  </span>
                  <span className="rounded-full bg-muted px-2 py-0.5 text-2xs font-medium">
                    {deliverable.visibility === "signed_link" ? (
                      <T>Signed link</T>
                    ) : (
                      <T>Project only</T>
                    )}
                  </span>
                  {deliverable.provenance.threadId !== undefined ? (
                    <Link
                      to="/$environmentId/$threadId"
                      params={{ environmentId, threadId: deliverable.provenance.threadId }}
                      className="rounded-sm text-2xs text-muted-foreground hover:text-foreground hover:underline focus-visible:outline-2 focus-visible:outline-ring"
                    >
                      {deliverable.provenance.sourceTitle ??
                        gt("Source thread {threadId}", {
                          threadId: deliverable.provenance.threadId,
                        })}
                    </Link>
                  ) : null}
                  {deliverable.provenance.workflowRunId !== undefined ? (
                    <Link
                      to="/workflows"
                      search={{ env: environmentId, run: deliverable.provenance.workflowRunId }}
                      className="rounded-sm text-2xs text-muted-foreground hover:text-foreground hover:underline focus-visible:outline-2 focus-visible:outline-ring"
                    >
                      <T>Source workflow run</T>
                    </Link>
                  ) : null}
                </div>
                <ul className="mb-2 flex flex-col gap-1">
                  {deliverable.items.map((item) => (
                    <ItemRow key={item.id} item={item} />
                  ))}
                </ul>
                <div className="flex flex-wrap items-center gap-2">
                  {deliverable.visibility === "project" ? (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={!canOperate || busy}
                      onClick={() => onPublish(deliverable.id)}
                    >
                      <T>Create signed link</T>
                    </Button>
                  ) : (
                    <>
                      <span className="text-2xs text-muted-foreground">
                        {deliverable.signedExpiresAt !== undefined
                          ? gt("Link expires {expiry}", { expiry: deliverable.signedExpiresAt })
                          : null}
                      </span>
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={!canOperate || busy}
                        onClick={() => onRevoke(deliverable.id)}
                      >
                        <T>Revoke link</T>
                      </Button>
                    </>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

function BotDeliverablesLoader(props: { readonly environmentId: EnvironmentId }) {
  const { environmentId } = props;
  const messages = useMessages();
  const deliverablesQuery = useEnvironmentQuery(
    serverEnvironment.botDeliverablesLive({ environmentId, input: {} }),
    messages,
  );
  const publish = useAtomCommand(serverEnvironment.publishBotDeliverable, {
    label: "publish bot deliverable",
  });
  const revoke = useAtomCommand(serverEnvironment.revokeBotDeliverablePublish, {
    label: "revoke bot deliverable publish",
  });
  const canOperate = useAtomValue(
    serverEnvironment.publishBotDeliverable.permissionAtom(environmentId),
  );
  const [busyId, setBusyId] = useState<string | null>(null);
  const [kindFilter, setKindFilter] = useState<KindFilter>("all");

  const run = async (
    command: (args: { environmentId: EnvironmentId; input: { id: string } }) => Promise<unknown>,
    id: string,
  ) => {
    if (busyId !== null) return;
    setBusyId(id);
    await command({ environmentId, input: { id } });
    setBusyId(null);
  };

  return (
    <BotDeliverablesPanel
      environmentId={environmentId}
      deliverables={deliverablesQuery.data?.deliverables ?? []}
      canOperate={canOperate}
      busyId={busyId}
      kindFilter={kindFilter}
      onKindFilterChange={setKindFilter}
      onPublish={(id) => void run(publish, id)}
      onRevoke={(id) => void run(revoke, id)}
    />
  );
}

export function BotDeliverablesGate(props: { readonly environmentId: EnvironmentId }) {
  const enabled = useEnvironmentSettings(
    props.environmentId,
    (settings) => settings.botDeliverablesEnabled,
  );
  if (!enabled) return null;
  return <BotDeliverablesLoader {...props} />;
}
