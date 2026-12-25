import { useAtomValue } from "@effect/atom-react";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { ArtifactId, ArtifactSummary } from "@t3tools/contracts/artifacts";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useNavigate, useSearch } from "@tanstack/react-router";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { T, useGT, Var } from "gt-react";
import { LayersIcon, SearchIcon } from "lucide-react";
import { useDeferredValue, useState } from "react";

import { isElectron } from "~/env";
import { cn } from "~/lib/utils";
import { useRightPanelStore } from "~/rightPanelStore";
import { artifactEnvironment } from "~/state/artifacts";
import { useProject, useQuietThreadShell } from "~/state/entities";
import { useEnvironments } from "~/state/environments";
import { buildThreadRouteParams } from "~/threadRoutes";

import { Button } from "../ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group";
import { SidebarInset } from "../ui/sidebar";
import { Spinner } from "../ui/spinner";
import { WorkspaceBreadcrumb, WorkspaceBreadcrumbItem } from "../WorkspaceBreadcrumb";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { showArtifact } from "./artifactPanel";
import { ArtifactRow } from "./ArtifactRow";
import { useArtifactAccess } from "./artifactSupport";
import { ArtifactView } from "./ArtifactView";

const PAGE_SIZE = 50;

/** Every artifact on every connected machine. On a phone the list and the artifact take turns. */
export function ArtifactLibraryPage() {
  const gt = useGT();
  const navigate = useNavigate();
  const search = useSearch({ from: "/_chat/artifacts" });
  const { environments } = useEnvironments();
  const [query, setQuery] = useState("");
  const deferredQuery = useDeferredValue(query.trim());
  const supported = environments.filter(
    (environment) => environment.serverConfig?.environment.capabilities.artifacts === true,
  );
  const open =
    search.id === undefined || search.env === undefined
      ? null
      : { environmentId: search.env, artifactId: search.id };

  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none">
      <WorkspacePageHeader electron={isElectron} className="bg-background">
        <WorkspaceBreadcrumb ariaLabel={gt`Artifacts`} className="overflow-hidden">
          <WorkspaceBreadcrumbItem current>
            <h1 className="truncate">
              <T>Artifacts</T>
            </h1>
          </WorkspaceBreadcrumbItem>
        </WorkspaceBreadcrumb>
      </WorkspacePageHeader>
      <div className="flex min-h-0 flex-1">
        <section
          className={cn(
            "flex min-h-0 w-full flex-col gap-3 overflow-y-auto px-4 pt-3 pb-8",
            open !== null && "hidden border-r border-border/60 lg:flex lg:w-96 lg:shrink-0",
            open === null && "mx-auto max-w-4xl",
          )}
        >
          <InputGroup>
            <InputGroupAddon>
              <SearchIcon aria-hidden />
            </InputGroupAddon>
            <InputGroupInput
              type="search"
              value={query}
              onChange={(event) => setQuery(event.currentTarget.value)}
              placeholder={gt`Search artifacts`}
              aria-label={gt`Search artifacts`}
            />
          </InputGroup>
          {supported.length === 0 ? (
            <LibraryEmpty
              title={<T>No machine with artifacts is connected</T>}
              detail={
                <T>
                  Connect to a machine running this version of T4 or newer to see its artifacts.
                </T>
              }
            />
          ) : (
            supported.map((environment) => (
              <EnvironmentArtifacts
                key={`${environment.environmentId}:${deferredQuery}`}
                environmentId={environment.environmentId}
                label={supported.length > 1 ? environment.label : null}
                query={deferredQuery}
                openId={open?.environmentId === environment.environmentId ? open.artifactId : null}
              />
            ))
          )}
        </section>
        {open === null ? null : (
          <LibraryArtifact
            key={`${open.environmentId}:${open.artifactId}`}
            {...open}
            onBack={() => void navigate({ to: "/artifacts", search: {} })}
          />
        )}
      </div>
    </SidebarInset>
  );
}

function LibraryEmpty(props: {
  readonly title: React.ReactNode;
  readonly detail: React.ReactNode;
}) {
  return (
    <Empty>
      <EmptyMedia variant="icon">
        <LayersIcon />
      </EmptyMedia>
      <EmptyHeader>
        <EmptyTitle>{props.title}</EmptyTitle>
        <EmptyDescription>{props.detail}</EmptyDescription>
      </EmptyHeader>
    </Empty>
  );
}

function EnvironmentArtifacts(props: {
  readonly environmentId: EnvironmentId;
  readonly label: string | null;
  readonly query: string;
  readonly openId: ArtifactId | null;
}) {
  const { canRead } = useArtifactAccess(props.environmentId);
  // Each page is its own request, named by where the one before it ended.
  const [cursors, setCursors] = useState<ReadonlyArray<string | null>>([null]);
  if (!canRead) return null;
  return (
    <section className="flex flex-col gap-0.5">
      {props.label === null ? null : (
        <h2 className="px-2 pt-1 pb-0.5 text-xs font-medium text-muted-foreground">
          {props.label}
        </h2>
      )}
      {cursors.map((cursor, index) => (
        <ArtifactPage
          key={cursor ?? "first"}
          environmentId={props.environmentId}
          query={props.query}
          cursor={cursor}
          openId={props.openId}
          onMore={
            index === cursors.length - 1 ? (next) => setCursors([...cursors, next]) : undefined
          }
        />
      ))}
    </section>
  );
}

function ArtifactPage(props: {
  readonly environmentId: EnvironmentId;
  readonly query: string;
  readonly cursor: string | null;
  readonly openId: ArtifactId | null;
  readonly onMore: ((cursor: string) => void) | undefined;
}) {
  const result = useAtomValue(
    artifactEnvironment.list({
      environmentId: props.environmentId,
      input: {
        limit: PAGE_SIZE,
        ...(props.query === "" ? {} : { query: props.query }),
        ...(props.cursor === null ? {} : { cursor: props.cursor }),
      },
    }),
  );
  const page = AsyncResult.getOrElse(result, () => null);
  if (page === null) {
    return AsyncResult.isFailure(result) && !result.waiting ? (
      <p role="alert" className="px-2 py-4 text-sm text-muted-foreground">
        <T>Could not load the artifacts on this machine.</T>
      </p>
    ) : (
      <div className="flex justify-center py-6">
        <Spinner />
      </div>
    );
  }
  if (page.artifacts.length === 0 && props.cursor === null) {
    return props.query === "" ? (
      <LibraryEmpty
        title={<T>No artifacts yet</T>}
        detail={
          <T>
            Ask any agent for a document, a page, a deck or a spreadsheet. It opens beside the chat
            and is kept here with every version.
          </T>
        }
      />
    ) : (
      <p className="px-2 py-4 text-sm text-muted-foreground">
        <T>
          Nothing matches “<Var>{props.query}</Var>”.
        </T>
      </p>
    );
  }
  const { nextCursor } = page;
  return (
    <>
      {page.artifacts.map((artifact) => (
        <LibraryRow
          key={artifact.id}
          environmentId={props.environmentId}
          artifact={artifact}
          selected={artifact.id === props.openId}
        />
      ))}
      {nextCursor !== null && props.onMore ? (
        <Button
          size="sm"
          variant="ghost-muted"
          className="self-center"
          onClick={() => props.onMore?.(nextCursor)}
        >
          <T context="button, loads more artifacts">Show more</T>
        </Button>
      ) : null}
    </>
  );
}

function LibraryRow(props: {
  readonly environmentId: EnvironmentId;
  readonly artifact: ArtifactSummary;
  readonly selected: boolean;
}) {
  const { artifact, environmentId } = props;
  const navigate = useNavigate();
  const project = useProject(
    artifact.projectId === null ? null : scopeProjectRef(environmentId, artifact.projectId),
  );
  return (
    <ArtifactRow
      environmentId={environmentId}
      artifact={artifact}
      place={project?.title}
      selected={props.selected}
      onOpen={() =>
        void navigate({ to: "/artifacts", search: { env: environmentId, id: artifact.id } })
      }
    />
  );
}

function LibraryArtifact(props: {
  readonly environmentId: EnvironmentId;
  readonly artifactId: ArtifactId;
  readonly onBack: () => void;
}) {
  const { environmentId, artifactId } = props;
  const navigate = useNavigate();
  const artifact = AsyncResult.getOrElse(
    useAtomValue(artifactEnvironment.artifact({ environmentId, input: { artifactId } })),
    () => null,
  );
  const madeIn: ScopedThreadRef | null =
    artifact?.threadId == null ? null : scopeThreadRef(environmentId, artifact.threadId);
  const thread = useQuietThreadShell(madeIn);
  // The chat can be deleted while the artifact stays.
  const threadRef = thread === null ? null : madeIn;
  const openThread = () => {
    if (threadRef === null) return;
    showArtifact(threadRef, artifactId);
    useRightPanelStore.getState().revealDesign(threadRef);
    void navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(threadRef) });
  };
  return (
    <section className="flex min-h-0 min-w-0 flex-1 flex-col">
      <ArtifactView
        environmentId={environmentId}
        artifactId={artifactId}
        threadRef={threadRef}
        onBack={props.onBack}
        onAsked={openThread}
        onOpenThread={threadRef === null ? undefined : openThread}
      />
    </section>
  );
}
