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
import { Textarea } from "../ui/textarea";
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

function isLoopbackOrTailnetHost(hostname: string): boolean {
  const normalized = hostname.toLowerCase().replace(/\.$/, "");
  if (normalized === "localhost" || normalized === "[::1]" || normalized === "::1") return true;
  if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(normalized)) return true;
  const tailnetV4 = /^100\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(normalized);
  if (tailnetV4 !== null) {
    const second = Number(tailnetV4[1]);
    return second >= 64 && second <= 127;
  }
  if (normalized.replace(/^\[|\]$/g, "").startsWith("fd7a:115c:a1e0:")) return true;
  if (normalized.endsWith(".ts.net")) return true;
  return normalized.length > 0 && !normalized.includes(".") && !normalized.includes(":");
}

function parseServiceUrl(value: string): URL | null {
  try {
    const url = new URL(value.trim());
    if (url.protocol === "https:") return url;
    if (url.protocol === "http:" && isLoopbackOrTailnetHost(url.hostname)) return url;
    return null;
  } catch {
    return null;
  }
}

function parseCustomHeaders(raw: string): Record<string, string> | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return {};
  const headers: Record<string, string> = {};
  for (const line of trimmed.split(/\r?\n/)) {
    const clean = line.trim();
    if (clean.length === 0) continue;
    const colon = clean.indexOf(":");
    if (colon <= 0) return null;
    const key = clean.slice(0, colon).trim();
    const value = clean.slice(colon + 1).trim();
    if (key.length === 0 || !/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(key)) return null;
    headers[key] = value;
  }
  return headers;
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
  const [bearerToken, setBearerToken] = useState("");
  const [headersText, setHeadersText] = useState("");
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [busy, setBusy] = useState(false);
  const add = useAtomCommand(botPlatformEnvironment.connectionsAdd);
  const url = parseServiceUrl(serverUrl);
  const trimmedName = name.trim();
  const trimmedToken = bearerToken.trim();
  const parsedHeaders = parseCustomHeaders(headersText);
  const hasHeaders = parsedHeaders !== null && Object.keys(parsedHeaders).length > 0;
  const canAdd = !busy && trimmedName.length > 0 && url !== null && parsedHeaders !== null;

  const submit = async () => {
    if (!canAdd || parsedHeaders === null) return;
    setBusy(true);
    const result = await add({
      environmentId,
      input: {
        name: trimmedName,
        serverUrl: url.toString(),
        serviceKey: serviceKeyFor(trimmedName, url.toString()),
        enabledBotIds: bots.filter((bot) => bot.isPrimary).map((bot) => bot.id),
        ...(trimmedToken.length > 0 ? { bearerToken: trimmedToken } : {}),
        ...(hasHeaders ? { headers: parsedHeaders } : {}),
      },
    });
    setBusy(false);
    if (result._tag !== "Success") return;
    setName("");
    setServerUrl("");
    setBearerToken("");
    setHeadersText("");
    setShowAdvanced(false);
  };

  return (
    <form
      className="flex flex-col gap-2 px-3 py-3 sm:px-4"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <div className="flex flex-col gap-2 sm:flex-row">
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
      </div>
      <div className="flex items-center gap-2">
        <Input
          type="password"
          autoComplete="off"
          aria-label={gt("Bearer token (optional)")}
          placeholder={gt("Bearer token (optional, leave empty for OAuth or Tailnet)")}
          value={bearerToken}
          onChange={(event) => setBearerToken(event.target.value)}
        />
        <Button
          type="button"
          size="xs"
          variant="ghost"
          onClick={() => setShowAdvanced((open) => !open)}
        >
          {showAdvanced ? gt("Hide headers") : gt("Custom headers")}
        </Button>
      </div>
      {showAdvanced ? (
        <Textarea
          rows={3}
          aria-label={gt("Custom headers")}
          placeholder={gt("One header per line, e.g. X-API-Key: secret")}
          value={headersText}
          onChange={(event) => setHeadersText(event.target.value)}
          aria-invalid={parsedHeaders === null ? true : undefined}
        />
      ) : null}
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
