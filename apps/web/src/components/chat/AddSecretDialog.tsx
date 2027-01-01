import {
  configuredSecretSources,
  detectPastedSecret,
  pastedSecretNameProblem,
  secretRequestPrivacyNote,
  secretRequestReference,
  type PastedSecretSource,
  type SecretRequestSource,
} from "@t3tools/client-runtime/secret-request";
import { hasFeatureFlag } from "@t3tools/client-runtime/state/server";
import { AuthProvidersManageScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { SecretProviderId } from "@t3tools/contracts/secretReference";
import type { ServerSettings } from "@t3tools/contracts/settings";
import { useAtomValue } from "@effect/atom-react";
import { T, useGT, useMessages } from "gt-react";
import { EyeIcon, EyeOffIcon } from "lucide-react";
import { useId, useState } from "react";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { InputGroup, InputGroupAddon } from "../ui/input-group";
import { Label } from "../ui/label";
import { SecretInput } from "../settings/SecretInput";
import { SecretSourceSelect } from "../settings/SecretSourceInput";

const EXAMPLE_KEY_NAME = "API_KEY";
const NO_SOURCES: ReadonlyArray<SecretRequestSource> = [];
const EMPTY_SECRET_PROVIDERS: ServerSettings["secretProviders"] = {};

function usePastedSecretSources(environmentId: EnvironmentId) {
  const configAtom = serverEnvironment.configValueAtom(environmentId);
  const supportsReferences = useAtomValue(
    configAtom,
    (config) =>
      hasFeatureFlag(config, "secretProviders") && config?.pastedSecretReferences === true,
  );
  const secretProviders = useAtomValue(
    configAtom,
    (config) => config?.settings.secretProviders ?? EMPTY_SECRET_PROVIDERS,
  );
  const messages = useMessages();
  // The server reads a reference only for this scope; without it the dialog is typed.
  const canUseReferences = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  return canUseReferences && supportsReferences
    ? configuredSecretSources(secretProviders, messages)
    : NO_SOURCES;
}

/** Adds a key to the message on purpose, typed or read from a secret provider. */
export function AddSecretDialog(props: {
  readonly environmentId: EnvironmentId;
  readonly takenNames: readonly string[];
  readonly onAdd: (name: string, secret: PastedSecretSource) => void;
  readonly close: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const formId = useId();
  const sources = usePastedSecretSources(props.environmentId);
  const [sourceId, setSourceId] = useState<SecretProviderId | null>(null);
  const source = sources.find((candidate) => candidate.id === sourceId) ?? null;
  const [value, setValue] = useState("");
  const [revealed, setRevealed] = useState(false);
  const [reference, setReference] = useState("");
  const [referenceError, setReferenceError] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [nameEdited, setNameEdited] = useState(false);
  const valueLabel = gt({ context: "noun, the secret's value" })`Value`;
  const trimmedValue = value.trim();
  const trimmedName = name.trim();
  const problem =
    trimmedName === "" ? null : pastedSecretNameProblem(trimmedName, props.takenNames);
  const canAdd =
    (source === null ? trimmedValue !== "" : reference.trim() !== "") &&
    trimmedName !== "" &&
    problem === null;
  const submit = () => {
    if (!canAdd) return;
    if (source === null) {
      // A pasted `NAME=value` line saves only the key.
      props.onAdd(trimmedName, { value: detectPastedSecret(trimmedValue)?.value ?? trimmedValue });
    } else {
      const parsed = secretRequestReference(source, reference);
      if (parsed === undefined) {
        setReferenceError(source.invalidReferenceMessage);
        return;
      }
      props.onAdd(trimmedName, { reference: parsed });
    }
    props.close();
  };
  return (
    <Dialog open onOpenChange={(open) => !open && props.close()}>
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle>
            <T>Add a secret</T>
          </DialogTitle>
          <DialogDescription>
            {secretRequestPrivacyNote({ delivery: "file" }, messages)}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <form
            id={formId}
            className="grid gap-3"
            onSubmit={(event) => {
              event.preventDefault();
              submit();
            }}
          >
            <div className="grid gap-1.5">
              <Label htmlFor={`${formId}-value`}>
                <T>Value</T>
              </Label>
              <div className="flex min-w-0 items-center gap-1.5">
                {sources.length > 0 ? (
                  <SecretSourceSelect
                    value={source?.id ?? null}
                    sources={sources}
                    label={valueLabel}
                    onValueChange={(next) => {
                      if (next === (source?.id ?? null)) return;
                      setSourceId(next);
                      setRevealed(false);
                      setReference("");
                      setReferenceError(null);
                    }}
                  />
                ) : null}
                <div className="min-w-0 flex-1">
                  {source === null ? (
                    <InputGroup>
                      <SecretInput
                        unstyled
                        revealed={revealed}
                        id={`${formId}-value`}
                        autoFocus
                        placeholder={gt`Paste the secret`}
                        maxLength={4096}
                        value={value}
                        onChange={(event) => {
                          const next = event.currentTarget.value;
                          setValue(next);
                          if (!nameEdited) setName(detectPastedSecret(next)?.name ?? "");
                        }}
                      />
                      <InputGroupAddon align="inline-end">
                        <Button
                          type="button"
                          size="icon-xs"
                          variant="ghost"
                          aria-label={gt`Show ${{ label: valueLabel }}`}
                          aria-pressed={revealed}
                          // Keep focus, and the caret, in the input.
                          onMouseDown={(event) => event.preventDefault()}
                          onClick={() => setRevealed((current) => !current)}
                        >
                          {revealed ? <EyeOffIcon aria-hidden /> : <EyeIcon aria-hidden />}
                        </Button>
                      </InputGroupAddon>
                    </InputGroup>
                  ) : (
                    <Input
                      key={source.id}
                      id={`${formId}-value`}
                      autoFocus
                      font="mono"
                      autoComplete="off"
                      autoCorrect="off"
                      autoCapitalize="off"
                      spellCheck={false}
                      placeholder={source.referencePlaceholder}
                      value={reference}
                      aria-invalid={referenceError !== null || undefined}
                      onChange={(event) => {
                        setReference(event.currentTarget.value);
                        setReferenceError(null);
                      }}
                    />
                  )}
                </div>
              </div>
              {referenceError !== null ? (
                <p role="alert" className="text-sm text-destructive">
                  {referenceError}
                </p>
              ) : null}
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor={`${formId}-name`}>
                <T>Name</T>
              </Label>
              <Input
                id={`${formId}-name`}
                font="mono"
                placeholder={EXAMPLE_KEY_NAME}
                autoComplete="off"
                spellCheck={false}
                value={name}
                onChange={(event) => {
                  setName(event.currentTarget.value);
                  setNameEdited(true);
                }}
              />
              {problem === "taken" ? (
                <p className="text-sm text-warning-foreground">
                  <T>This message already has a key with that name.</T>
                </p>
              ) : problem === "invalid" ? (
                <p className="text-sm text-muted-foreground">
                  <T>Use letters, digits and underscores, starting with a letter or underscore.</T>
                </p>
              ) : null}
            </div>
          </form>
        </DialogPanel>
        <DialogFooter>
          <Button type="button" variant="ghost" onClick={props.close}>
            <T>Cancel</T>
          </Button>
          <Button type="submit" form={formId} disabled={!canAdd}>
            <T>Add to message</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
