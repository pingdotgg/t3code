import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  buildGrayAgentProviderMutation,
  defaultGrayAgentDisplayName,
  defaultGrayAgentHomePath,
  GRAY_AGENT_DRIVERS,
  GRAY_CLAUDE_SETTINGS_PATH,
  GRAY_CLIENT_OPENAI_BASE_URL,
  GRAY_CLIENT_ORIGIN,
  GRAY_CLOUD_OPENAI_BASE_URL,
  GRAY_CLOUD_ORIGIN,
  GRAY_DOCS_URL,
  GRAY_KEYS_URL,
  grayAgentDriverLabel,
  type GrayAgentDriver,
  type GrayConnectionMode,
} from "@t3tools/client-runtime/gray-provider-setup";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  AuthProvidersManageScope,
  isManagedDriverAllowed,
  ProviderDriverKind,
  type EnvironmentId,
  type ProviderInstanceId,
  type SecretReference,
} from "@t3tools/contracts";
import { ExternalLinkIcon } from "lucide-react";
import { useId, useState } from "react";
import { T, useGT, useMessages, Var } from "gt-react";

import {
  useEnvironmentSettings,
  usePersistEnvironmentProviderInstanceMutation,
} from "../../hooks/useSettings";
import { useManagedPolicy } from "../../state/managedPolicy";
import { readEnvironmentScope, useEnvironmentScope } from "../../state/session";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { Button } from "../ui/button";
import { Dialog } from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import { WizardFooter, WizardHeader, WizardPanel, WizardPopup } from "../ui/wizard";
import { SecretSourceInput, useSecretSources } from "./SecretSourceInput";

const GRAY_DRIVER_KIND = ProviderDriverKind.make("gray");

export function GrayProviderSetupDialog({
  environmentId,
  environmentLabel,
  initialDriver,
  onClose,
  onCreated,
}: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly initialDriver: GrayAgentDriver;
  readonly onClose: () => void;
  readonly onCreated?: (instanceId: ProviderInstanceId, driver: ProviderDriverKind) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const formId = useId();
  const settings = useEnvironmentSettings(environmentId);
  const managedPolicy = useManagedPolicy(environmentId);
  const secretSources = useSecretSources(environmentId);
  const persistProviderInstance = usePersistEnvironmentProviderInstanceMutation(environmentId);
  const canManageProviders = useEnvironmentScope(environmentId, AuthProvidersManageScope);

  const allowedDrivers = GRAY_AGENT_DRIVERS.filter((candidate) =>
    isManagedDriverAllowed(managedPolicy, ProviderDriverKind.make(candidate)),
  );
  const [driver, setDriver] = useState<GrayAgentDriver>(
    allowedDrivers.includes(initialDriver) ? initialDriver : (allowedDrivers[0] ?? initialDriver),
  );
  const [mode, setMode] = useState<GrayConnectionMode>("cloud");
  const [apiKey, setApiKey] = useState<string | SecretReference>("");
  const [keyValid, setKeyValid] = useState(true);
  const [displayName, setDisplayName] = useState("");
  const [homePath, setHomePath] = useState(() => defaultGrayAgentHomePath(initialDriver));
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const cloudEndpoint = driver === "claudeAgent" ? GRAY_CLOUD_ORIGIN : GRAY_CLOUD_OPENAI_BASE_URL;
  const clientEndpoint =
    driver === "claudeAgent" ? GRAY_CLIENT_ORIGIN : GRAY_CLIENT_OPENAI_BASE_URL;
  const existingSummary =
    driver === "claudeAgent"
      ? GRAY_CLAUDE_SETTINGS_PATH
      : driver === "codex"
        ? "codex -p gray"
        : "~/.config/opencode/opencode.json";
  const showHomePath = driver === "claudeAgent" || (driver === "codex" && mode !== "existing");

  const handleDriverChange = (next: GrayAgentDriver) => {
    setDriver(next);
    setHomePath(defaultGrayAgentHomePath(next, mode));
    setError(null);
  };

  const handleModeChange = (next: GrayConnectionMode) => {
    setMode(next);
    if (driver === "codex") {
      setHomePath(defaultGrayAgentHomePath(driver, next));
    }
    setError(null);
  };

  const handleSave = async () => {
    if (!readEnvironmentScope(environmentId, AuthProvidersManageScope) || saving) return;
    const planned = buildGrayAgentProviderMutation(
      {
        providerInstances: settings.providerInstances ?? {},
        policy: managedPolicy,
        draft: {
          driver,
          mode,
          apiKey,
          displayName,
          homePath: showHomePath ? homePath : "",
        },
      },
      m,
    );
    if ("error" in planned) {
      setError(planned.error);
      return;
    }

    setSaving(true);
    setError(null);
    const result = await persistProviderInstance(planned.mutation);
    setSaving(false);
    if (result._tag === "Failure") {
      const failure = squashAtomCommandFailure(result);
      setError(
        failure instanceof Error
          ? (thrownErrorMessage(failure, m) ?? failure.message)
          : gt`The settings update failed.`,
      );
      return;
    }

    const createdDriver = ProviderDriverKind.make(driver);
    onCreated?.(planned.mutation.instanceId, createdDriver);
    toastManager.add({
      type: "success",
      title: gt`Provider instance added`,
      description: gt`${{ provider: grayAgentDriverLabel(driver) }} instance '${{ instanceId: planned.mutation.instanceId }}' was added.`,
    });
    onClose();
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <WizardPopup>
        <WizardHeader
          title={
            <span className="inline-flex items-center gap-2">
              <ProviderInstanceIcon
                driverKind={GRAY_DRIVER_KIND}
                displayName="Gray"
                badgeContent="none"
                iconClassName="size-4"
              />
              <span>
                <T>Set up with Gray</T>
              </span>
            </span>
          }
          description={
            <T>
              Route an agent on <Var>{environmentLabel}</Var> through Gray Cloud or your local Gray
              Client without changing your existing CLI login.
            </T>
          }
        />
        <WizardPanel>
          <form
            id={formId}
            className="grid gap-4"
            onSubmit={(event) => {
              event.preventDefault();
              void handleSave();
            }}
          >
            <fieldset disabled={saving} className="contents">
              <div className="grid gap-1.5">
                <span className="text-sm font-medium">
                  <T>Agent</T>
                </span>
                <div
                  role="radiogroup"
                  aria-label={gt`Agent`}
                  className="grid grid-cols-1 gap-2 sm:grid-cols-3"
                >
                  {allowedDrivers.map((candidate) => {
                    const selected = candidate === driver;
                    const label = grayAgentDriverLabel(candidate);
                    return (
                      <button
                        key={candidate}
                        type="button"
                        role="radio"
                        aria-checked={selected}
                        className={
                          selected
                            ? "flex items-center gap-2 rounded-lg border border-primary bg-primary/5 px-3 py-2 text-left text-sm font-medium text-foreground ring-1 ring-primary ring-inset outline-none focus-visible:ring-2 focus-visible:ring-inset"
                            : "flex items-center gap-2 rounded-lg border bg-background px-3 py-2 text-left text-sm text-muted-foreground outline-none hover:bg-accent/50 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
                        }
                        onClick={() => handleDriverChange(candidate)}
                      >
                        <ProviderInstanceIcon
                          driverKind={ProviderDriverKind.make(candidate)}
                          displayName={label}
                          badgeContent="none"
                          iconClassName="size-4"
                        />
                        <span>{label}</span>
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="grid gap-1.5">
                <span className="text-sm font-medium">
                  <T>Connection</T>
                </span>
                <div
                  role="radiogroup"
                  aria-label={gt`Connection`}
                  className="grid grid-cols-1 gap-2 sm:grid-cols-3"
                >
                  {(
                    [
                      {
                        id: "cloud",
                        title: gt`${{ provider: "Gray" }} Cloud`,
                        detail: cloudEndpoint.replace(/^https?:\/\//, ""),
                      },
                      {
                        id: "client",
                        title: gt`${{ provider: "Gray Client" }} (local)`,
                        detail: clientEndpoint.replace(/^https?:\/\//, ""),
                      },
                      {
                        id: "existing",
                        title: gt`Existing CLI setup`,
                        detail: existingSummary,
                      },
                    ] as const
                  ).map((option) => {
                    const selected = option.id === mode;
                    return (
                      <button
                        key={option.id}
                        type="button"
                        role="radio"
                        aria-checked={selected}
                        className={
                          selected
                            ? "flex min-w-0 flex-col items-start gap-0.5 rounded-lg border border-primary bg-primary/5 px-3 py-2 text-left text-sm font-medium text-foreground ring-1 ring-primary ring-inset outline-none focus-visible:ring-2 focus-visible:ring-inset"
                            : "flex min-w-0 flex-col items-start gap-0.5 rounded-lg border bg-background px-3 py-2 text-left text-sm text-muted-foreground outline-none hover:bg-accent/50 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
                        }
                        onClick={() => handleModeChange(option.id)}
                      >
                        <span>{option.title}</span>
                        <span
                          dir="ltr"
                          className="w-full truncate font-mono text-xs text-muted-foreground"
                        >
                          {option.detail}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>

              {mode !== "existing" ? (
                <div className="grid gap-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <Label htmlFor="gray-provider-api-key">
                      {mode === "client"
                        ? gt`Local API token`
                        : gt`${{ provider: "Gray" }} API key`}
                    </Label>
                    <a
                      href={mode === "client" ? GRAY_DOCS_URL : GRAY_KEYS_URL}
                      target="_blank"
                      rel="noreferrer"
                      className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
                    >
                      {mode === "client" ? (
                        <T>
                          <Var>{"Gray Client"}</Var> docs
                        </T>
                      ) : (
                        <T>Get an API key</T>
                      )}
                      <ExternalLinkIcon className="size-3" aria-hidden />
                    </a>
                  </div>
                  <SecretSourceInput
                    id="gray-provider-api-key"
                    aria-label={
                      mode === "client" ? gt`Local API token` : gt`${{ provider: "Gray" }} API key`
                    }
                    value={apiKey}
                    configured={false}
                    sources={secretSources}
                    onChange={(event) => {
                      setApiKey(event.target.value);
                      setError(null);
                    }}
                    onSecretChange={(secret) => {
                      setApiKey(secret ?? "");
                      setError(null);
                    }}
                    autoFocus
                    onValidityChange={setKeyValid}
                  />
                  {driver === "opencode" ? (
                    <p className="text-xs text-muted-foreground">
                      <T>
                        Sets <code className="font-mono">OPENCODE_CONFIG_CONTENT</code> for this
                        instance. Run Gray&apos;s OpenCode catalog merge if you want all live Gray
                        models listed automatically.
                      </T>
                    </p>
                  ) : null}
                </div>
              ) : (
                <p className="text-xs text-muted-foreground">
                  {driver === "claudeAgent" ? (
                    <T>
                      Reuses{" "}
                      <code className="font-mono">
                        <Var>{GRAY_CLAUDE_SETTINGS_PATH}</Var>
                      </code>{" "}
                      on <Var>{environmentLabel}</Var> without storing an API key in T3 Code.
                    </T>
                  ) : driver === "codex" ? (
                    <T>
                      Reuses Codex profile <code className="font-mono">-p gray</code> on{" "}
                      <Var>{environmentLabel}</Var> without storing an API key in T3 Code.
                    </T>
                  ) : (
                    <T>
                      Uses the <code className="font-mono">gray</code> provider already configured
                      in <code className="font-mono">~/.config/opencode/opencode.json</code> on{" "}
                      <Var>{environmentLabel}</Var>.
                    </T>
                  )}
                </p>
              )}

              {showHomePath ? (
                <div className="grid gap-1.5">
                  <Label htmlFor="gray-provider-home-path">
                    {driver === "claudeAgent"
                      ? gt`${{ variable: "CLAUDE_CONFIG_DIR" }} path`
                      : gt`${{ variable: "CODEX_HOME" }} path`}
                  </Label>
                  <Input
                    id="gray-provider-home-path"
                    dir="ltr"
                    placeholder={defaultGrayAgentHomePath(driver, mode)}
                    value={homePath}
                    onChange={(event) => setHomePath(event.target.value)}
                    spellCheck={false}
                  />
                </div>
              ) : null}

              <div className="grid gap-1.5">
                <Label htmlFor="gray-provider-display-name">
                  <T>Name (optional)</T>
                </Label>
                <Input
                  id="gray-provider-display-name"
                  placeholder={defaultGrayAgentDisplayName(driver, mode)}
                  value={displayName}
                  onChange={(event) => setDisplayName(event.target.value)}
                />
              </div>

              {error ? (
                <p role="alert" className="text-sm text-destructive">
                  {error}
                </p>
              ) : null}
            </fieldset>
          </form>
        </WizardPanel>
        <WizardFooter>
          <Button variant="outline" size="sm" disabled={saving} onClick={onClose}>
            <T>Cancel</T>
          </Button>
          <Button
            type="submit"
            form={formId}
            size="sm"
            disabled={saving || !canManageProviders || (mode !== "existing" && !keyValid)}
          >
            {saving ? <Spinner /> : null}
            {saving ? gt`Adding...` : gt`Add instance`}
          </Button>
        </WizardFooter>
      </WizardPopup>
    </Dialog>
  );
}
