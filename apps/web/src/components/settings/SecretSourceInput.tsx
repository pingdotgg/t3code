import { isSecretsFeatureEnabled } from "../../env";
import {
  SecretReference,
  type EnvironmentId,
  type SecretProviderConfig,
  type SecretProviderId,
  type SecretProviderKind,
} from "@t3tools/contracts";
import { builtInSecretProviderDefinitions } from "@t3tools/secret-provider-definitions/registry";
import { isOnePasswordLinuxServiceAccountReference } from "@t3tools/secret-provider-onepassword/shared/definition";
import { hasFeatureFlag } from "@t3tools/client-runtime/state/server";
import { useAtomValue } from "@effect/atom-react";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { AlertTriangleIcon, CheckIcon, KeyRoundIcon, RefreshCwIcon, TypeIcon } from "lucide-react";
import { useId, useState, type ComponentProps, type ComponentType, type ReactNode } from "react";

import { t } from "~/i18n";
import { useEnvironmentSettings } from "../../hooks/useSettings";
import { OnePasswordIcon } from "../Icons";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { DraftInput } from "../ui/draft-input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Spinner } from "../ui/spinner";
import { SecretInput } from "./SecretInput";
import {
  classifySecretProvider,
  serviceAccountAuth,
  type SecretProviderAuth,
} from "./SecretProviderDialog.logic";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

export interface SecretSource {
  readonly id: SecretProviderId;
  readonly kind: SecretProviderKind;
  readonly label: string;
  readonly auth: SecretProviderAuth;
}

const NO_SECRET_SOURCES: ReadonlyArray<SecretSource> = [];
const STORED_VALUE = "__stored__";
const decodeSecretReference = Schema.decodeUnknownOption(SecretReference);

/** Secret providers a setting can point at; empty when the environment cannot read references. */
export function useSecretSources(environmentId: EnvironmentId): ReadonlyArray<SecretSource> {
  const providers = useEnvironmentSettings(environmentId, (settings) => settings.secretProviders);
  const configAtom = serverEnvironment.configValueAtom(environmentId);
  const supported = useAtomValue(
    configAtom,
    (config) =>
      isSecretsFeatureEnabled &&
      hasFeatureFlag(config, "secretProviders") &&
      config?.secretReferences === true,
  );
  const supportedAuth = useAtomValue(configAtom, serviceAccountAuth);
  if (!supported) return NO_SECRET_SOURCES;
  return (Object.entries(providers) as Array<[SecretProviderId, SecretProviderConfig]>).flatMap(
    ([id, config]) => {
      const classified = classifySecretProvider(config);
      return classified.kind === "unsupported" ||
        (classified.auth !== "desktop" && classified.auth !== supportedAuth)
        ? []
        : [{ id, kind: config.kind, label: config.label, auth: classified.auth }];
    },
  );
}

function SourceIcon(props: { readonly icon: ComponentType<{ readonly className?: string }> }) {
  return <props.icon className="size-3.5 shrink-0" />;
}

function SourceLabel(props: {
  readonly icon: ComponentType<{ readonly className?: string }>;
  readonly label: string;
}) {
  return (
    <span className="flex min-w-0 items-center gap-1.5">
      <props.icon className="size-3.5 shrink-0" />
      <span className="truncate">{props.label}</span>
    </span>
  );
}

/** Picks Value (`null`) or one of `sources`; a `value` no longer among them stays listed. */
export function SecretSourceSelect(props: {
  readonly value: SecretProviderId | null;
  readonly sources: ReadonlyArray<Pick<SecretSource, "id" | "label">>;
  readonly label: string;
  readonly disabled?: boolean;
  readonly onValueChange: (provider: SecretProviderId | null) => void;
}) {
  const { value, sources } = props;
  const known = value === null || sources.some((source) => source.id === value);
  const title =
    value === null ? t("Value") : (sources.find((source) => source.id === value)?.label ?? value);
  return (
    <Select
      value={value ?? STORED_VALUE}
      onValueChange={(next) =>
        props.onValueChange(
          next === STORED_VALUE || next === null ? null : (next as SecretProviderId),
        )
      }
      {...(props.disabled === undefined ? {} : { disabled: props.disabled })}
    >
      <SelectTrigger
        size="sm"
        className="w-auto min-w-0 shrink-0"
        aria-label={t("{label} source", { label: props.label })}
        title={title}
      >
        <SelectValue>
          <SourceIcon icon={value === null ? TypeIcon : known ? OnePasswordIcon : KeyRoundIcon} />
        </SelectValue>
      </SelectTrigger>
      <SelectPopup align="start" alignItemWithTrigger={false}>
        <SelectItem value={STORED_VALUE}>
          <SourceLabel icon={TypeIcon} label={t("Value")} />
        </SelectItem>
        {sources.map((source) => (
          <SelectItem key={source.id} value={source.id}>
            <SourceLabel icon={OnePasswordIcon} label={source.label} />
          </SelectItem>
        ))}
        {known ? null : (
          <SelectItem value={value}>
            <SourceLabel icon={KeyRoundIcon} label={value} />
          </SelectItem>
        )}
      </SelectPopup>
    </Select>
  );
}

type SecretCheck =
  | { readonly status: "checking" }
  | { readonly status: "resolved" }
  | { readonly status: "failed"; readonly detail: string };

/** Asks the server to resolve the committed reference, so a typo shows here and not at provider start. */
function SecretCheckButton(props: {
  readonly environmentId: EnvironmentId;
  readonly secret: SecretReference;
  readonly label: string;
  readonly disabled?: boolean | undefined;
}) {
  const { environmentId, secret } = props;
  const supported = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.environment.capabilities.secretSourceCheck === true,
  );
  const canCheck = useAtomValue(serverEnvironment.checkSecretSource.permissionAtom(environmentId));
  const checkSecretSource = useAtomCommand(serverEnvironment.checkSecretSource);
  const secretKey = `${secret.provider}\u0000${secret.reference}`;
  const [check, setCheck] = useState<{
    readonly secretKey: string;
    readonly state: SecretCheck;
  } | null>(null);
  const state = check?.secretKey === secretKey ? check.state : undefined;

  const run = async () => {
    const pending = { secretKey, state: { status: "checking" } } as const;
    setCheck(pending);
    const response = await checkSecretSource({ environmentId, input: { source: secret } });
    const next: SecretCheck =
      response._tag !== "Success"
        ? { status: "failed", detail: t("Could not reach the server") }
        : response.value._tag === "Resolved"
          ? { status: "resolved" }
          : { status: "failed", detail: response.value.detail };
    setCheck((previous) => (previous === pending ? { secretKey, state: next } : previous));
  };

  if (!supported) return null;
  const description = !canCheck
    ? t("You cannot check secrets on this environment")
    : state === undefined
      ? t("Check that the secret resolves")
      : state.status === "checking"
        ? t("Checking the secret")
        : state.status === "resolved"
          ? t("Secret resolved")
          : state.detail;
  return (
    <SharedTooltipTrigger
      render={
        <span className="inline-flex">
          <Button
            type="button"
            size="icon-micro"
            variant="ghost-muted"
            disabled={props.disabled === true || !canCheck || state?.status === "checking"}
            onClick={() => void run()}
            aria-label={
              state?.status === "failed"
                ? t("{label} failed: {detail}", { label: props.label, detail: state.detail })
                : state?.status === "resolved"
                  ? t("{label} resolved", { label: props.label })
                  : props.label
            }
          >
            {state?.status === "checking" ? (
              <Spinner />
            ) : state?.status === "resolved" ? (
              <CheckIcon className="text-success-foreground" />
            ) : state?.status === "failed" ? (
              <AlertTriangleIcon className="text-destructive" />
            ) : (
              <RefreshCwIcon />
            )}
          </Button>
        </span>
      }
      label={description}
    />
  );
}

type SecretSourceInputProps = Omit<ComponentProps<typeof SecretInput>, "value" | "children"> & {
  readonly value: string | SecretReference;
  /** Offers a check of the committed reference on this environment. */
  readonly environmentId?: EnvironmentId | undefined;
  readonly sources: ReadonlyArray<SecretSource>;
  readonly onSecretChange: (secret: SecretReference | undefined) => void;
  /** Whether the selected source and committed field can be saved or used. */
  readonly onValidityChange?: (valid: boolean) => void;
  /** Places the parts in the caller's layout; `source` is null when there is nothing to pick. */
  readonly children?: (parts: {
    readonly source: ReactNode;
    readonly value: ReactNode;
  }) => ReactNode;
};

/** A secret entered here, or read from a secret provider when one is configured. */
export function SecretSourceInput({
  value,
  environmentId,
  sources,
  onSecretChange,
  onValidityChange,
  children,
  ...rest
}: SecretSourceInputProps) {
  // A provider picked here applies once a reference for it is committed.
  const [pendingProvider, setPendingProvider] = useState<SecretProviderId | null>(null);
  const [rejectedReference, setRejectedReference] = useState<string | null>(null);
  const referenceErrorId = useId();
  const secret = typeof value === "string" ? undefined : value;
  const input = { ...rest, value: typeof value === "string" ? value : "" };
  const availablePendingSource = sources.find((source) => source.id === pendingProvider);
  const provider = availablePendingSource?.id ?? secret?.provider ?? null;
  const reference = secret !== undefined && secret.provider === provider ? secret.reference : "";
  const providerSource = availablePendingSource ?? sources.find((source) => source.id === provider);
  const definition = providerSource && builtInSecretProviderDefinitions.find(providerSource.kind);
  const isLinuxServiceAccount = providerSource?.auth === "linux-service-account";
  const label = input["aria-label"] ?? t("Secret");
  const source =
    sources.length === 0 && provider === null ? null : (
      <SecretSourceSelect
        value={provider}
        sources={sources}
        label={label}
        onValueChange={(next) => {
          setRejectedReference(null);
          if (next === null) {
            setPendingProvider(null);
            onValidityChange?.(true);
            if (secret !== undefined) onSecretChange(undefined);
            return;
          }
          onValidityChange?.(next === secret?.provider);
          setPendingProvider(next === secret?.provider ? null : next);
        }}
      />
    );

  const valueField =
    provider === null ? (
      <SecretInput {...input} />
    ) : (
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <div className="flex min-w-0 items-center gap-1.5">
          <DraftInput
            {...(input.id !== undefined ? { id: input.id } : {})}
            size="sm"
            font="mono"
            className="min-w-0 flex-1"
            value={rejectedReference ?? reference}
            onCommit={(next) => {
              if (next.trim().length === 0) {
                setRejectedReference(null);
                onValidityChange?.(availablePendingSource === undefined && secret !== undefined);
                if (availablePendingSource === undefined && secret !== undefined) {
                  onSecretChange(undefined);
                }
                return;
              }
              const decoded = decodeSecretReference({ provider, reference: next });
              if (
                Option.isNone(decoded) ||
                (isLinuxServiceAccount
                  ? !isOnePasswordLinuxServiceAccountReference(decoded.value.reference)
                  : definition?.isReference(decoded.value.reference) === false)
              ) {
                setRejectedReference(next);
                onValidityChange?.(false);
                return;
              }
              setRejectedReference(null);
              setPendingProvider(null);
              onValidityChange?.(true);
              onSecretChange(decoded.value);
            }}
            autoComplete="off"
            placeholder={definition?.referencePlaceholder}
            spellCheck={false}
            aria-label={t("{label} reference", { label })}
            aria-invalid={rejectedReference !== null}
            aria-describedby={rejectedReference !== null ? referenceErrorId : undefined}
          />
          {environmentId !== undefined &&
          secret !== undefined &&
          availablePendingSource === undefined &&
          rejectedReference === null ? (
            <SecretCheckButton
              environmentId={environmentId}
              secret={secret}
              label={t("Check {label}", { label })}
              disabled={input.disabled}
            />
          ) : null}
        </div>
        {rejectedReference !== null ? (
          <p id={referenceErrorId} className="text-2xs text-destructive-foreground">
            {isLinuxServiceAccount
              ? t(
                  "Use a 1Password reference without spaces or query parameters. Use IDs for names with spaces.",
                )
              : (definition?.invalidReferenceMessage ?? t("Enter a valid secret reference."))}
          </p>
        ) : null}
      </div>
    );

  if (children !== undefined) return children({ source, value: valueField });
  if (source === null) return valueField;
  return (
    <div className="flex min-w-0 flex-1 items-start gap-1.5">
      {source}
      {valueField}
    </div>
  );
}
