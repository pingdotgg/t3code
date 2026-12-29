import type {
  CabriCodeMcpPolicyMode,
  CabriCodeOrgMcpCatalogState,
  CabriCodeOrgMcpServer,
  CabriCodeOrgMcpServerConfig,
  CabriCodeOrgMcpServerCreateInput,
  CabriCodeOrgMcpServerPolicyMode,
  CabriCodeOrgMcpServerUpdateInput,
} from "@t3tools/contracts/cabricodeAdmin";
import type { CabriCodeOrgId } from "@t3tools/contracts/cabricodeCloud";
import { useMutation, useQuery } from "@tanstack/react-query";
import { PlusIcon } from "lucide-react";

import { callAdmin } from "../../lib/adminApi";
import { mcpCatalogQuery } from "../../lib/queries";
import { ConfirmButton } from "../ConfirmButton";
import { FormDialog } from "../FormDialog";
import { updateOrgSettings } from "../OrgSettingsPanel";
import { ErrorNotice, QueryState } from "../QueryState";
import { Badge, type Tone } from "../ui/badge";
import { Button } from "../ui/button";
import { Cell, EmptyRow, Table } from "../ui/table";
import { toast } from "../ui/toast";
import { McpServerFields, mcpServerOf, POLICY_MODES } from "./McpServerFields";

const COLUMNS = ["Name", "Transport", "Target", "Policy mode", "Status", ""];
const MODES: ReadonlyArray<{
  readonly value: CabriCodeMcpPolicyMode;
  readonly label: string;
  readonly hint: string;
}> = [
  {
    value: "unrestricted",
    label: "Unrestricted (org defaults)",
    hint: "Machines get the servers below, and people can add their own beside them.",
  },
  {
    value: "allowlist",
    label: "Allowlist only (block shadow MCP servers)",
    hint: "CabriCode uses the servers below and no others, in projects too. Servers in an agent's own config file, such as .mcp.json, are not covered.",
  },
];
const MODE_TONES: Record<CabriCodeOrgMcpServerPolicyMode, Tone> = {
  required: "warning",
  approved: "success",
  blocked: "danger",
};

export const createMcpServer = (orgId: CabriCodeOrgId, payload: CabriCodeOrgMcpServerCreateInput) =>
  callAdmin((client) => client.mcpCatalog.create({ params: { orgId }, payload }));
export const updateMcpServer = (
  orgId: CabriCodeOrgId,
  serverId: string,
  payload: CabriCodeOrgMcpServerUpdateInput,
) => callAdmin((client) => client.mcpCatalog.update({ params: { orgId, serverId }, payload }));
export const deleteMcpServer = (orgId: CabriCodeOrgId, serverId: string) =>
  callAdmin((client) => client.mcpCatalog.delete({ params: { orgId, serverId } }));
export const syncMcpPolicy = (orgId: CabriCodeOrgId) =>
  callAdmin((client) => client.mcpCatalog.syncPolicy({ params: { orgId } }));

const targetOf = (config: CabriCodeOrgMcpServerConfig) =>
  config.transport === "http" ? config.url : [config.command, ...config.args].join(" ");

interface Catalog {
  readonly orgId: CabriCodeOrgId;
  readonly state: CabriCodeOrgMcpCatalogState;
  readonly readOnly: boolean;
}

function SyncBanner({ orgId, state, readOnly }: Catalog) {
  const sync = useMutation({
    mutationFn: () => syncMcpPolicy(orgId),
    onSuccess: ({ version }) => toast.success(`Policy version ${version} published`),
  });
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-xl border bg-card px-4 py-3 shadow-xs/5">
        {state.inSyncWithPolicy ? (
          <Badge tone="success" dot>
            In sync with published policy
          </Badge>
        ) : (
          <>
            <Badge tone="warning" dot>
              Unpublished MCP changes
            </Badge>
            <span className="min-w-0 flex-1 basis-64 text-muted-foreground">
              Publishing replaces every MCP server in the policy with this catalog, and leaves its
              other rules alone. Machines follow it when CabriCode next starts.
            </span>
          </>
        )}
        {!readOnly && (
          <Button
            variant="primary"
            className="ml-auto"
            disabled={state.inSyncWithPolicy || sync.isPending}
            onClick={() => sync.mutate()}
          >
            Sync &amp; publish to policy
          </Button>
        )}
      </div>
      {sync.isError && <ErrorNotice error={sync.error} />}
    </div>
  );
}

function ModeCard({ orgId, state, readOnly }: Catalog) {
  const save = useMutation({
    mutationFn: (mcpPolicyMode: CabriCodeMcpPolicyMode) =>
      updateOrgSettings(orgId, { mcpPolicyMode }),
    onSuccess: () => toast.success("MCP policy mode saved"),
  });
  const chosen = save.isPending ? save.variables : state.mcpPolicyMode;
  return (
    <fieldset
      disabled={readOnly || save.isPending}
      className="flex min-w-0 flex-col gap-3 rounded-xl border bg-card p-4 shadow-xs/5"
    >
      <legend className="sr-only">MCP policy mode</legend>
      <div aria-hidden className="font-medium">
        MCP policy mode
      </div>
      <div className="grid gap-3 md:grid-cols-2">
        {MODES.map(({ value, label, hint }) => (
          <label
            key={value}
            className="flex cursor-pointer items-start gap-3 rounded-lg border p-3 has-checked:border-primary has-checked:bg-primary/4 has-disabled:cursor-default has-disabled:opacity-64 has-focus-visible:ring-2 has-focus-visible:ring-ring"
          >
            <input
              type="radio"
              name="mcpPolicyMode"
              value={value}
              checked={chosen === value}
              onChange={() => save.mutate(value)}
              className="mt-0.5 size-4 shrink-0 accent-primary outline-none"
            />
            <span className="flex min-w-0 flex-col gap-1">
              <span className="font-medium">{label}</span>
              <span className="text-xs text-muted-foreground">{hint}</span>
            </span>
          </label>
        ))}
      </div>
      <p className="max-w-prose text-xs text-muted-foreground">
        The signed policy URL is public, and so is every server in it. Write secrets as{" "}
        <code className="font-mono">{"${GITHUB_TOKEN}"}</code>, never as they are: each machine
        fills in its own environment variable.
      </p>
      {save.isError && <ErrorNotice error={save.error} />}
    </fieldset>
  );
}

function ServerRow({
  server,
  orgId,
  readOnly,
}: Pick<Catalog, "orgId" | "readOnly"> & { readonly server: CabriCodeOrgMcpServer }) {
  return (
    <tr>
      <Cell>
        <div className="font-medium whitespace-nowrap">{server.name}</div>
        {server.description && (
          <div className="max-w-xs min-w-40 text-xs text-muted-foreground">
            {server.description}
          </div>
        )}
      </Cell>
      <Cell>
        <Badge mono>{server.config.transport}</Badge>
      </Cell>
      <Cell>
        <div className="max-w-sm min-w-56 font-mono text-xs wrap-anywhere">
          {targetOf(server.config)}
        </div>
      </Cell>
      <Cell>
        <Badge tone={MODE_TONES[server.policyMode]}>
          {POLICY_MODES.find(({ value }) => value === server.policyMode)?.label}
        </Badge>
      </Cell>
      <Cell>
        <Badge tone={server.enabled ? "success" : "neutral"} dot>
          {server.enabled ? "Enabled" : "Disabled"}
        </Badge>
      </Cell>
      <Cell>
        {!readOnly && (
          <div className="flex justify-end gap-2">
            <FormDialog
              label="Edit"
              accessibleLabel={`Edit ${server.name}`}
              size="sm"
              title={`Edit ${server.name}`}
              description="Machines keep the published version until you sync the catalog."
              submitLabel="Save server"
              successMessage="MCP server saved"
              onSubmit={(fields) => updateMcpServer(orgId, server.id, mcpServerOf(fields))}
            >
              <McpServerFields server={server} />
            </FormDialog>
            <ConfirmButton
              label="Delete"
              accessibleLabel={`Delete ${server.name}`}
              variant="danger"
              title={`Delete ${server.name}?`}
              description="It leaves the catalog now, and machines once you sync the catalog and CabriCode starts again on them."
              successMessage="MCP server deleted"
              onConfirm={() => deleteMcpServer(orgId, server.id)}
            />
          </div>
        )}
      </Cell>
    </tr>
  );
}

function CatalogView(catalog: Catalog) {
  const { orgId, state, readOnly } = catalog;
  return (
    <div className="flex flex-col gap-4">
      <SyncBanner {...catalog} />
      <ModeCard {...catalog} />
      <section aria-label="MCP servers" className="mt-2 flex flex-col gap-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="text-base font-semibold">MCP servers</h2>
          {!readOnly && (
            <FormDialog
              label="Add MCP server"
              icon={<PlusIcon aria-hidden />}
              title="Add MCP server"
              description="Machines get it once you sync the catalog to the policy."
              submitLabel="Add server"
              successMessage="MCP server added"
              onSubmit={(fields) => createMcpServer(orgId, mcpServerOf(fields))}
            >
              <McpServerFields />
            </FormDialog>
          )}
        </div>
        <Table label="MCP servers" columns={COLUMNS}>
          {state.servers.length === 0 && (
            <EmptyRow columns={COLUMNS.length}>
              {state.mcpPolicyMode === "allowlist"
                ? "No MCP servers yet. Published like this, the allowlist permits none at all."
                : "No MCP servers yet."}
            </EmptyRow>
          )}
          {state.servers.map((server) => (
            <ServerRow key={server.id} server={server} orgId={orgId} readOnly={readOnly} />
          ))}
        </Table>
      </section>
      <details>
        <summary className="w-fit cursor-pointer rounded-sm text-sm font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring">
          Compiled policy preview
        </summary>
        <p className="mt-2 max-w-prose text-xs text-muted-foreground">
          What publishing writes to the policy&apos;s settings. Blocked and disabled servers are
          left out.
        </p>
        <pre
          // Scrolls, so a keyboard has to reach it.
          tabIndex={0}
          aria-label="Compiled policy preview"
          className="mt-2 max-h-96 overflow-auto rounded-lg border bg-muted/40 p-3 font-mono text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          {JSON.stringify(state.compiledSettings, null, 2)}
        </pre>
      </details>
    </div>
  );
}

export function McpCatalog({
  orgId,
  readOnly,
}: {
  readonly orgId: CabriCodeOrgId;
  readonly readOnly: boolean;
}) {
  const catalog = useQuery(mcpCatalogQuery(orgId));
  return (
    <QueryState query={catalog}>
      {(state) => <CatalogView orgId={orgId} state={state} readOnly={readOnly} />}
    </QueryState>
  );
}
