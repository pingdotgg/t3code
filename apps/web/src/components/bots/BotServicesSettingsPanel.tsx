import { useAtomValue } from "@effect/atom-react";
import type { BotProfile, EnvironmentId } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { useState } from "react";

import { botPlatformEnvironment } from "~/state/botPlatform";
import { useEnvironmentQuery } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import { useSettingsScope } from "../settings/SettingsScopeContext";
import { SettingsPageContainer, SettingsSection } from "../settings/settingsLayout";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { BotServiceRow } from "./BotServiceRow";
import { useBotList } from "./useBotPlatform";

function serviceKeyFor(name: string, serverUrl: string): string {
  const slug = name
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug.length > 0 ? slug : new URL(serverUrl).host;
}

function parseHttpsUrl(value: string): URL | null {
  try {
    const url = new URL(value.trim());
    return url.protocol === "https:" ? url : null;
  } catch {
    return null;
  }
}

function AddServiceForm({
  environmentId,
  bots,
}: {
  readonly environmentId: EnvironmentId;
  readonly bots: ReadonlyArray<BotProfile>;
}) {
  const gt = useGT();
  const [name, setName] = useState("");
  const [serverUrl, setServerUrl] = useState("");
  const [busy, setBusy] = useState(false);
  const add = useAtomCommand(botPlatformEnvironment.connectionsAdd);
  const url = parseHttpsUrl(serverUrl);
  const trimmedName = name.trim();
  const canAdd = !busy && trimmedName.length > 0 && url !== null;

  const submit = async () => {
    if (!canAdd) return;
    setBusy(true);
    const result = await add({
      environmentId,
      input: {
        name: trimmedName,
        serverUrl: url.toString(),
        serviceKey: serviceKeyFor(trimmedName, url.toString()),
        enabledBotIds: bots.filter((bot) => bot.isPrimary).map((bot) => bot.id),
      },
    });
    setBusy(false);
    if (result._tag !== "Success") return;
    setName("");
    setServerUrl("");
  };

  return (
    <form
      className="flex flex-col gap-2 px-3 py-3 sm:flex-row sm:px-4"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <Input
        aria-label={gt("Service name")}
        placeholder={gt("For example, Linear")}
        value={name}
        onChange={(event) => setName(event.target.value)}
      />
      <Input
        aria-label={gt("MCP server URL")}
        placeholder="https://mcp.example.com/mcp"
        value={serverUrl}
        onChange={(event) => setServerUrl(event.target.value)}
        aria-invalid={serverUrl.trim().length > 0 && url === null ? true : undefined}
      />
      <Button type="submit" disabled={!canAdd}>
        <T>Add service</T>
      </Button>
    </form>
  );
}

export function BotServicesSettingsPanel() {
  const environmentId = useSettingsScope().environment?.environmentId ?? null;
  if (environmentId === null) return <BotsUnavailable />;
  return <BotServicesForEnvironment environmentId={environmentId} />;
}

function BotsUnavailable() {
  return (
    <SettingsPageContainer>
      <p className="text-sm text-muted-foreground">
        <T>Bot services need an environment that runs bots.</T>
      </p>
    </SettingsPageContainer>
  );
}

function BotServicesForEnvironment({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const bots = useBotList(environmentId);
  const connections = useEnvironmentQuery(
    bots.supported ? botPlatformEnvironment.connectionsList({ environmentId, input: {} }) : null,
  );
  const canAdd = useAtomValue(botPlatformEnvironment.connectionsAdd.permissionAtom(environmentId));

  if (bots.unavailable) return <BotsUnavailable />;
  const liveBots = (bots.data?.bots ?? []).filter((bot) => bot.deletedAt === null);
  const list = connections.data;

  return (
    <SettingsPageContainer>
      <p className="px-3 text-sm text-muted-foreground sm:px-4">
        <T>
          Services are shared MCP servers. Sign in once, then choose which bots may use each one.
          Bots reach them through T3 Code, never directly, and sign-in tokens stay on this server.
        </T>
      </p>
      {canAdd ? (
        <SettingsSection title={gt("Add a service")}>
          <AddServiceForm environmentId={environmentId} bots={liveBots} />
        </SettingsSection>
      ) : null}
      <SettingsSection title={gt("Services")}>
        {list === null || list.connections.length === 0 ? (
          <p className="px-3 py-4 text-sm text-muted-foreground sm:px-4">
            {connections.isPending ? gt("Loading services…") : gt("No services yet.")}
          </p>
        ) : (
          <ul className="divide-y divide-border">
            {list.connections.map((connection) => (
              <BotServiceRow
                key={connection.id}
                environmentId={environmentId}
                connection={connection}
                switches={list.switches}
                bots={liveBots}
                removable
              />
            ))}
          </ul>
        )}
      </SettingsSection>
    </SettingsPageContainer>
  );
}
