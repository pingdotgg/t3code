import { useAtomValue } from "@effect/atom-react";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type {
  BotConnectedAppCatalogEntry,
  BotConnectedAppScope,
  BotWithLiveState,
  EnvironmentId,
} from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { BookTextIcon, KeyRoundIcon, PlugIcon, SaveIcon } from "lucide-react";
import { useState } from "react";

import { botsEnvironment } from "../../state/bots";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";

export function BotConnectedAppsTab({
  environmentId,
  bot,
}: {
  readonly environmentId: EnvironmentId;
  readonly bot: BotWithLiveState;
}) {
  const gt = useGT();
  const catalogQuery = useEnvironmentQuery(
    botsEnvironment.connectedAppsCatalog({ environmentId, input: {} }),
  );
  const canConfigure = useAtomValue(
    botsEnvironment.connectedAppsConfigure.permissionAtom(environmentId),
  );
  const canUpdateBot = useAtomValue(botsEnvironment.update.permissionAtom(environmentId));
  const configureApp = useAtomCommand(botsEnvironment.connectedAppsConfigure, {
    reportFailure: false,
  });
  const updateBot = useAtomCommand(botsEnvironment.update, { reportFailure: false });

  const apps = catalogQuery.data?.apps ?? [];
  const [expandedAppId, setExpandedAppId] = useState<string | null>(null);
  const [recipeAppId, setRecipeAppId] = useState<string | null>(null);
  const [mcpUrlByAppId, setMcpUrlByAppId] = useState<Readonly<Record<string, string>>>({});
  const [scopeByAppId, setScopeByAppId] = useState<Readonly<Record<string, BotConnectedAppScope>>>(
    {},
  );
  const [secretByAppId, setSecretByAppId] = useState<Readonly<Record<string, string>>>({});
  const [savingAppId, setSavingAppId] = useState<string | null>(null);

  const recipeQuery = useEnvironmentQuery(
    recipeAppId === null
      ? null
      : botsEnvironment.connectedAppsSetupRecipe({
          environmentId,
          input: { appId: recipeAppId },
        }),
  );

  const handleToggleBotApp = async (appId: string, enabled: boolean) => {
    const nextIds = enabled
      ? [...new Set([...bot.connectedAppIds, appId])]
      : bot.connectedAppIds.filter((id) => id !== appId);
    const result = await updateBot({
      environmentId,
      input: { botId: bot.id, connectedAppIds: nextIds },
    });
    if (result._tag === "Failure") {
      const failure = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt("Failed to update bot apps"),
        description: failure instanceof Error ? failure.message : gt("Update failed."),
      });
    }
  };

  const handleSaveConfig = async (app: BotConnectedAppCatalogEntry, clearSecret = false) => {
    if (!canConfigure || savingAppId !== null) return;
    setSavingAppId(app.id);
    const hasEditedUrl = mcpUrlByAppId[app.id] !== undefined;
    const mcpUrlDraft = mcpUrlByAppId[app.id] ?? "";
    const scopeDraft = scopeByAppId[app.id] ?? app.defaultScope;
    const secretDraft = (secretByAppId[app.id] ?? "").trim();

    const result = await configureApp({
      environmentId,
      input: {
        appId: app.id,
        ...(hasEditedUrl
          ? { mcpUrl: mcpUrlDraft.trim().length > 0 ? mcpUrlDraft.trim() : null }
          : {}),
        scope: scopeDraft,
        ...(clearSecret
          ? { clearSecret: true }
          : secretDraft.length > 0
            ? { secret: secretDraft }
            : {}),
      },
    });
    setSavingAppId(null);

    if (result._tag === "Failure") {
      const failure = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt("Failed to configure {name}", { name: app.name }),
        description: failure instanceof Error ? failure.message : gt("Configuration failed."),
      });
      return;
    }

    // Never keep secrets in component state after save.
    setSecretByAppId((current) => {
      const next = { ...current };
      delete next[app.id];
      return next;
    });
    toastManager.add({
      type: "success",
      title: clearSecret
        ? gt("Cleared secret for {name}", { name: app.name })
        : gt("Saved configuration for {name}", { name: app.name }),
    });
  };

  return (
    <div className="flex h-full flex-col gap-3 overflow-y-auto p-4">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-semibold text-foreground">
          <T>Connected Apps</T>
        </span>
        <Badge size="sm" variant="secondary">
          {gt("{count} enabled", { count: bot.connectedAppIds.length })}
        </Badge>
      </div>

      {!canConfigure ? (
        <p className="rounded-lg border border-dashed px-3 py-2 text-xs text-muted-foreground">
          <T>You do not have permission to edit environment app credentials.</T>
        </p>
      ) : null}

      {apps.length === 0 ? (
        <p className="py-4 text-xs text-muted-foreground">
          {catalogQuery.isPending ? <T>Loading catalog...</T> : <T>No connected apps available.</T>}
        </p>
      ) : (
        <ul className="space-y-2">
          {apps.map((app) => {
            const isEnabledForBot = bot.connectedAppIds.includes(app.id);
            const isExpanded = expandedAppId === app.id;
            const currentUrl = mcpUrlByAppId[app.id] ?? app.mcpUrl ?? "";
            const currentScope = scopeByAppId[app.id] ?? app.defaultScope;
            const currentSecret = secretByAppId[app.id] ?? "";
            const isSaving = savingAppId === app.id;

            return (
              <li
                key={app.id}
                className="list-none space-y-2 rounded-lg border p-3 text-xs [content-visibility:auto] [contain-intrinsic-block-size:auto_88px]"
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <PlugIcon className="size-3.5 shrink-0 text-muted-foreground" />
                      <span className="font-medium text-foreground">{app.name}</span>
                      <Badge
                        size="sm"
                        variant={
                          app.status === "connected"
                            ? "success"
                            : app.status === "needs_config"
                              ? "warning"
                              : "secondary"
                        }
                      >
                        {app.status.replaceAll("_", " ")}
                      </Badge>
                      <Badge size="sm" variant="outline">
                        {app.authKind}
                      </Badge>
                    </div>
                    <p className="mt-1 text-muted-foreground">{app.description}</p>
                  </div>

                  <Switch
                    size="sm"
                    checked={isEnabledForBot}
                    disabled={!canUpdateBot}
                    aria-label={gt("Enable {name} for this bot", { name: app.name })}
                    onCheckedChange={(checked) => void handleToggleBotApp(app.id, checked)}
                  />
                </div>

                <div className="flex flex-wrap items-center gap-1.5">
                  <Button
                    variant="outline"
                    size="xs"
                    disabled={!canConfigure}
                    onClick={() => {
                      if (isExpanded) {
                        setExpandedAppId(null);
                        setSecretByAppId((current) => {
                          const next = { ...current };
                          delete next[app.id];
                          return next;
                        });
                      } else {
                        setExpandedAppId(app.id);
                      }
                    }}
                  >
                    <KeyRoundIcon />
                    <T>Configure</T>
                  </Button>
                  <Button
                    variant="ghost-muted"
                    size="xs"
                    onClick={() =>
                      setRecipeAppId((current) => (current === app.id ? null : app.id))
                    }
                  >
                    <BookTextIcon />
                    <T>Setup guide</T>
                  </Button>
                  {app.hasSecret ? (
                    <Badge size="sm" variant="secondary">
                      <T>Secret saved</T>
                    </Badge>
                  ) : null}
                </div>

                {recipeAppId === app.id && recipeQuery.data?.recipe.appId === app.id ? (
                  <div className="space-y-1.5 rounded-md border bg-muted/25 p-2.5">
                    <p className="font-medium text-foreground">{recipeQuery.data.recipe.summary}</p>
                    <ol className="list-decimal space-y-1 pl-4 text-muted-foreground">
                      {recipeQuery.data.recipe.steps.map((step) => (
                        <li key={step}>{step}</li>
                      ))}
                    </ol>
                  </div>
                ) : null}

                {isExpanded && canConfigure ? (
                  <div className="space-y-2 rounded-md border bg-muted/20 p-2.5">
                    <div className="space-y-1">
                      <Label>
                        <T>Permission scope</T>
                      </Label>
                      <Select
                        value={currentScope}
                        onValueChange={(value) => {
                          if (value !== null) {
                            setScopeByAppId((current) => ({
                              ...current,
                              [app.id]: value as BotConnectedAppScope,
                            }));
                          }
                        }}
                      >
                        <SelectTrigger size="sm">
                          <SelectValue>
                            {currentScope === "read" ? <T>Read only</T> : <T>Read & write</T>}
                          </SelectValue>
                        </SelectTrigger>
                        <SelectPopup>
                          <SelectItem value="read">
                            <T>Read only</T>
                          </SelectItem>
                          <SelectItem value="write">
                            <T>Read & write</T>
                          </SelectItem>
                        </SelectPopup>
                      </Select>
                    </div>

                    {app.authKind !== "builtin" ? (
                      <div className="space-y-1">
                        <Label>
                          <T>Streamable HTTP MCP URL</T>
                        </Label>
                        <Input
                          size="sm"
                          value={currentUrl}
                          onChange={(event) =>
                            setMcpUrlByAppId((current) => ({
                              ...current,
                              [app.id]: event.target.value,
                            }))
                          }
                          placeholder={gt("https://mcp.example.com/sse")}
                        />
                      </div>
                    ) : null}

                    <div className="space-y-1">
                      <Label>
                        <T>Secret / API token (write-only, never echoed)</T>
                      </Label>
                      <Input
                        size="sm"
                        type="password"
                        autoComplete="off"
                        value={currentSecret}
                        onChange={(event) =>
                          setSecretByAppId((current) => ({
                            ...current,
                            [app.id]: event.target.value,
                          }))
                        }
                        placeholder={
                          app.hasSecret
                            ? gt("Enter a new secret to replace saved value")
                            : gt("Paste token or API key")
                        }
                      />
                    </div>

                    <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                      <div>
                        {app.hasSecret ? (
                          <Button
                            variant="destructive-outline"
                            size="xs"
                            disabled={isSaving}
                            onClick={() => void handleSaveConfig(app, true)}
                          >
                            <T>Clear secret</T>
                          </Button>
                        ) : null}
                      </div>
                      <Button
                        size="xs"
                        disabled={isSaving}
                        onClick={() => void handleSaveConfig(app, false)}
                      >
                        <SaveIcon />
                        {isSaving ? <T>Saving...</T> : <T>Save app</T>}
                      </Button>
                    </div>
                  </div>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
