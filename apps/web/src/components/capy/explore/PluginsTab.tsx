import { useAtomValue } from "@effect/atom-react";
import {
  AuthSettingsWriteScope,
  type EnvironmentId,
  type McpServerConfig,
  type McpServerTransport,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";
import { ArrowRightIcon } from "lucide-react";
import { useState } from "react";

import { useProjects } from "../../../state/entities";
import { useEnvironmentQuery } from "../../../state/query";
import { serverEnvironment } from "../../../state/server";
import { useEnvironmentScope } from "../../../state/session";
import { McpServerIcon } from "../../McpServerIcon";
import { useMcpServerDialog } from "../../settings/McpServerDialog";
import { ExploreGrid, ExploreItem, ExploreNotice, ExploreSection, ExploreTile } from "./ExploreKit";
import { MCP_CATALOG, type McpCatalogEntry } from "./mcpCatalog";

const PREVIEW_COUNT = 4;
const DEFAULT_RECOMMENDED = new Set(["github", "context7", "playwright", "linear"]);

function sameTransport(a: McpServerTransport, b: McpServerTransport): boolean {
  if (a.type === "http" && b.type === "http") {
    return a.url.replace(/\/$/, "") === b.url.replace(/\/$/, "");
  }
  if (a.type === "stdio" && b.type === "stdio") {
    return a.command === b.command && a.args.join(" ") === b.args.join(" ");
  }
  return false;
}

/** Plugins are the environment's MCP servers, plus a catalog of well-known ones to add. */
export function PluginsTab({
  environmentId,
  query,
}: {
  environmentId: EnvironmentId;
  query: string;
}) {
  const gt = useGT();
  const messages = useMessages();
  const navigate = useNavigate();
  const projects = useProjects();
  const settings = useAtomValue(serverEnvironment.settingsValueAtom(environmentId));
  const gateway = useEnvironmentQuery(
    serverEnvironment.mcpGatewayServers({ environmentId, input: {} }),
    messages,
  );
  const canManage = useAtomValue(
    serverEnvironment.mcpGatewaySignInStart.permissionAtom(environmentId),
  );
  const canWrite = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const canEdit = canManage && canWrite && settings !== null;
  const configs: Readonly<Record<string, McpServerConfig>> = settings?.mcpServers ?? {};
  const names = new Set(Object.keys(configs));
  const servers = useMcpServerDialog({ environmentId, names });
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());

  const iconOf = new Map(
    (gateway.data?.servers ?? []).flatMap((server) =>
      server.icon === undefined ? [] : [[server.name, server.icon] as const],
    ),
  );
  const installedName = (entry: McpCatalogEntry) =>
    names.has(entry.name)
      ? entry.name
      : Object.entries(configs).find(([, config]) =>
          sameTransport(config.transport, entry.transport),
        )?.[0];

  const openEntry = (entry: McpCatalogEntry) => {
    if (!canEdit) {
      void navigate({ to: "/settings/tools" });
      return;
    }
    const name = installedName(entry);
    const config = name === undefined ? undefined : configs[name];
    if (name !== undefined && config !== undefined) {
      servers.edit(name, config);
      return;
    }
    servers.importServer(
      { name: entry.name, transport: entry.transport, valuesToEnter: [], dropped: [], sources: [] },
      entry.name,
    );
  };

  const normalizedQuery = query.trim().toLowerCase();
  const matchesQuery = (...values: ReadonlyArray<string>) =>
    normalizedQuery === "" || values.some((value) => value.toLowerCase().includes(normalizedQuery));

  // Whole words of each project's name and folder, so "app" in a path does not match "apps".
  const projectWords = projects.map((project) => ({
    title: project.title,
    words: new Set(
      `${project.title} ${project.workspaceRoot.split(/[\\/]/).pop() ?? ""}`
        .toLowerCase()
        .split(/[^a-z0-9]+/),
    ),
  }));
  const recommendations = MCP_CATALOG.flatMap((entry) => {
    if (installedName(entry) !== undefined) return [];
    const match = projectWords.find((project) =>
      entry.keywords.some((keyword) => project.words.has(keyword)),
    );
    return match ? [{ entry, project: match.title }] : [];
  }).slice(0, PREVIEW_COUNT);
  // Without a project match, suggest the servers most coding setups use.
  const fallbackRecommendations = MCP_CATALOG.filter(
    (entry) => DEFAULT_RECOMMENDED.has(entry.name) && installedName(entry) === undefined,
  );

  const renderEntry = (entry: McpCatalogEntry, description?: string) => {
    const installed = installedName(entry) !== undefined;
    const icon = iconOf.get(installedName(entry) ?? "");
    return (
      <ExploreItem
        key={entry.name}
        onClick={() => openEntry(entry)}
        tile={
          <ExploreTile installed={installed} {...(icon ? {} : { color: entry.color })}>
            {icon ? <McpServerIcon icon={icon} className="size-6" /> : entry.brand.slice(0, 1)}
          </ExploreTile>
        }
        title={entry.brand}
        description={description ?? messages(entry.description)}
        trailing={installed ? gt`Added` : null}
      />
    );
  };

  const viewAll = (section: string, total: number) =>
    total > PREVIEW_COUNT ? (
      <button
        type="button"
        onClick={() =>
          setExpanded((current) => {
            const next = new Set(current);
            if (next.has(section)) next.delete(section);
            else next.add(section);
            return next;
          })
        }
        className="flex items-center gap-1 rounded-md px-1.5 py-1 text-xs font-medium text-muted-foreground hover:text-foreground"
      >
        {expanded.has(section) ? gt`Show less` : gt`View all`}
        <ArrowRightIcon className="size-3" />
      </button>
    ) : null;

  const catalogSection = (section: McpCatalogEntry["section"], title: string) => {
    const entries = MCP_CATALOG.filter((entry) => entry.section === section);
    const shown = expanded.has(section) ? entries : entries.slice(0, PREVIEW_COUNT);
    return (
      <ExploreSection title={title} action={viewAll(section, entries.length)}>
        <ExploreGrid>{shown.map((entry) => renderEntry(entry))}</ExploreGrid>
      </ExploreSection>
    );
  };

  const installed = Object.entries(configs).filter(([name, config]) =>
    matchesQuery(name, config.transport.type === "http" ? config.transport.url : ""),
  );

  if (normalizedQuery !== "") {
    const results = MCP_CATALOG.filter((entry) =>
      matchesQuery(entry.brand, entry.name, messages(entry.description)),
    );
    return (
      <>
        {installed.length > 0 ? (
          <InstalledSection
            installed={installed}
            iconOf={iconOf}
            onEdit={canEdit ? servers.edit : undefined}
          />
        ) : null}
        <ExploreSection title={gt`Results`} count={results.length}>
          {results.length === 0 ? (
            <ExploreNotice>{gt`No plugins match`}</ExploreNotice>
          ) : (
            <ExploreGrid>{results.map((entry) => renderEntry(entry))}</ExploreGrid>
          )}
        </ExploreSection>
        {servers.dialog}
      </>
    );
  }

  return (
    <>
      {recommendations.length > 0 || fallbackRecommendations.length > 0 ? (
        <ExploreSection title={gt`Recommended for you`}>
          <ExploreGrid>
            {recommendations.length > 0
              ? recommendations.map(({ entry, project }) =>
                  renderEntry(entry, gt`Matches ${{ project }} in your projects`),
                )
              : fallbackRecommendations.map((entry) => renderEntry(entry))}
          </ExploreGrid>
        </ExploreSection>
      ) : null}
      {installed.length > 0 ? (
        <InstalledSection
          installed={installed}
          iconOf={iconOf}
          onEdit={canEdit ? servers.edit : undefined}
        />
      ) : null}
      {catalogSection("featured", gt`Featured`)}
      {catalogSection("popular", gt`Popular`)}
      {servers.dialog}
    </>
  );
}

function InstalledSection({
  installed,
  iconOf,
  onEdit,
}: {
  installed: ReadonlyArray<readonly [string, McpServerConfig]>;
  iconOf: ReadonlyMap<string, string>;
  onEdit: ((name: string, config: McpServerConfig) => void) | undefined;
}) {
  const gt = useGT();
  return (
    <ExploreSection title={gt`Installed`} count={installed.length}>
      <ExploreGrid>
        {installed.map(([name, config]) => (
          <ExploreItem
            key={name}
            {...(onEdit ? { onClick: () => onEdit(name, config) } : {})}
            tile={
              <ExploreTile installed>
                <McpServerIcon
                  icon={iconOf.get(name)}
                  command={config.transport.type === "stdio"}
                  className="size-5"
                />
              </ExploreTile>
            }
            title={name}
            description={
              config.transport.type === "http"
                ? config.transport.url
                : [config.transport.command, ...config.transport.args].join(" ")
            }
            trailing={config.enabled ? null : gt`Off`}
          />
        ))}
      </ExploreGrid>
    </ExploreSection>
  );
}
