import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { formatReferenceToken } from "@t3tools/shared/pipelineReferences";
import { Gem, GitFork, MessagesSquare, Timer } from "lucide-react";
import { msg, T, useMessages } from "gt-react";
import { useState } from "react";

import { useEnvironmentScope } from "~/state/session";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import { CrystalPanel } from "./CrystalPanel";
import { FeishuIntakePanel } from "./FeishuIntakePanel";
import { ReferenceGraph } from "./ReferenceGraph";
import { ScratchTray } from "./ScratchTray";

export interface KnowledgeViewProps {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId | null;
  readonly projectId: ProjectId | null;
  readonly canWrite: boolean;
  readonly insert: (label: string, uri: string) => void;
}

const views = [
  { id: "crystals", label: msg("Crystals"), icon: Gem },
  { id: "graph", label: msg("Reference graph"), icon: GitFork },
  { id: "scratch", label: msg("Scratch tray"), icon: Timer },
  { id: "feishu", label: msg("Feishu intake"), icon: MessagesSquare },
] as const;

export function KnowledgePanel(
  props: Omit<KnowledgeViewProps, "canWrite" | "insert"> & {
    readonly onInsert?: ((token: string) => boolean) | undefined;
  },
) {
  const m = useMessages();
  const canRead = useEnvironmentScope(props.environmentId, AuthOrchestrationReadScope);
  const canWrite = useEnvironmentScope(props.environmentId, AuthOrchestrationOperateScope);
  const [active, setActive] = useState<(typeof views)[number]["id"]>("crystals");
  const [graphUri, setGraphUri] = useState<string | undefined>();
  const [crystalId, setCrystalId] = useState<string | null>(null);
  const insert = (label: string, uri: string) => {
    if (!props.onInsert?.(formatReferenceToken(label, uri))) {
      toastManager.add({
        type: "warning",
        title: m(msg("Open an editable composer to insert a reference.")),
      });
    }
  };
  const context = { ...props, canWrite, insert };
  if (!canRead)
    return (
      <p className="p-4 text-sm text-secondary-label">
        <T>Knowledge requires thread read access.</T>
      </p>
    );
  return (
    <section
      data-knowledge-panel
      aria-label={m(msg("Knowledge"))}
      className="flex h-full min-h-0 flex-col bg-background"
    >
      <nav
        className="flex flex-wrap items-center gap-1 border-b border-border px-3 py-2"
        aria-label={m(msg("Knowledge views"))}
      >
        {views.map(({ id, label, icon: Icon }) => (
          <Button
            key={id}
            size="sm"
            variant={active === id ? "secondary" : "ghost"}
            aria-pressed={active === id}
            onClick={() => setActive(id)}
          >
            <Icon aria-hidden className="size-3.5" />
            {m(label)}
          </Button>
        ))}
      </nav>
      <div className="flex-1 overflow-y-auto px-4 py-4">
        {active === "crystals" ? (
          <CrystalPanel
            {...context}
            selectedId={crystalId}
            onSelect={setCrystalId}
            onGraph={(uri) => {
              setGraphUri(uri);
              setActive("graph");
            }}
          />
        ) : null}
        {active === "graph" ? <ReferenceGraph {...context} initialUri={graphUri} /> : null}
        {active === "feishu" ? <FeishuIntakePanel {...context} /> : null}
        {active === "scratch" ? (
          <ScratchTray
            {...context}
            onSeed={(id) => {
              setCrystalId(id);
              setActive("crystals");
            }}
          />
        ) : null}
      </div>
    </section>
  );
}
