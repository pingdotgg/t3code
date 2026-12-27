import { useAtomValue } from "@effect/atom-react";
import { bwsPickerKey } from "@t3tools/client-runtime/state/bws";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { SecretProviderId } from "@t3tools/contracts/secretReference";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { T, useGT, Var } from "gt-react";
import { CheckIcon, KeyRoundIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { bwsClient } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Input } from "../ui/input";

export function BwsKeyPicker(props: {
  readonly id?: string;
  readonly label: string;
  readonly environmentId: EnvironmentId;
  readonly provider: SecretProviderId;
  readonly reference: string;
  readonly suggestion?: string;
  readonly disabled?: boolean | undefined;
  readonly onSelect: (reference: string, key: string) => void;
}) {
  const gt = useGT();
  const [query, setQuery] = useState("");
  const [guidance, setGuidance] = useState("");
  const [verifying, setVerifying] = useState(false);
  const pending = useRef<AbortController | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cancel an outstanding verification when the picker closes
  useEffect(() => () => pending.current?.abort(), []);
  const key = bwsPickerKey(query, props.suggestion);
  const result = useAtomValue(
    bwsClient.keys({
      environmentId: props.environmentId,
      input: { provider: props.provider, q: (bwsPickerKey(query) ?? query).trim() },
    }),
  );
  const data = AsyncResult.getOrElse(result, () => null);
  const verify = useAtomCommand(bwsClient.verify, { reportFailure: false });
  const loading = result.waiting || result._tag === "Initial";
  const disabled = props.disabled === true || verifying;
  const requestVerification = async () => {
    if (key === undefined || pending.current !== null) return;
    const controller = new AbortController();
    pending.current = controller;
    setVerifying(true);
    setGuidance("");
    const response = await verify(
      { environmentId: props.environmentId, input: { key, provider: props.provider } },
      { signal: controller.signal },
    );
    if (controller.signal.aborted) return;
    pending.current = null;
    setVerifying(false);
    if (response._tag === "Success" && response.value.exists) {
      props.onSelect(response.value.reference, response.value.key);
    } else {
      setGuidance(
        response._tag === "Success"
          ? (response.value.guidance ?? gt`That key is not available in Bitwarden.`)
          : gt`Could not verify this key. Try again.`,
      );
    }
  };
  return (
    <div className="grid min-w-0 gap-1.5">
      <Input
        id={props.id}
        aria-label={props.label}
        size="sm"
        placeholder={gt`Search Bitwarden keys and notes`}
        value={query}
        maxLength={256}
        autoComplete="off"
        spellCheck={false}
        disabled={disabled}
        onChange={(event) => {
          setQuery(event.currentTarget.value);
          setGuidance("");
        }}
        onKeyDown={(event) => {
          if (event.key === "Enter") event.preventDefault();
        }}
      />
      {props.reference !== "" ? (
        <p role="status" className="flex items-center gap-1.5 px-1 text-xs text-muted-foreground">
          <CheckIcon className="size-3.5 shrink-0" aria-hidden />
          <code className="wrap-anywhere">{props.reference}</code>
        </p>
      ) : null}
      {data?.keys.length ? (
        <ul className="max-h-36 overflow-y-auto rounded-md border border-border">
          {data.keys.map((option) => (
            <li key={option.reference}>
              <button
                type="button"
                disabled={disabled}
                aria-pressed={option.reference === props.reference}
                className="flex w-full min-w-0 items-start gap-2 px-2 py-1.5 text-start text-sm hover:bg-accent focus-visible:bg-accent disabled:opacity-50"
                onClick={() => {
                  setGuidance("");
                  props.onSelect(option.reference, option.key);
                }}
              >
                <KeyRoundIcon
                  className="mt-0.5 size-3.5 shrink-0 text-muted-foreground"
                  aria-hidden
                />
                <span className="min-w-0">
                  <code className="block wrap-anywhere">{option.key}</code>
                  {option.note ? (
                    <span className="block wrap-anywhere text-xs text-muted-foreground">
                      {option.note}
                    </span>
                  ) : null}
                </span>
              </button>
            </li>
          ))}
        </ul>
      ) : !loading ? (
        <p className="px-1 text-xs text-muted-foreground" role="status">
          {data?.error ??
            (result._tag === "Failure"
              ? gt`Could not load Bitwarden keys.`
              : gt`No matching Bitwarden keys.`)}
        </p>
      ) : (
        <p className="px-1 text-xs text-muted-foreground" role="status">
          <T>Loading Bitwarden keys…</T>
        </p>
      )}
      {key !== undefined &&
      props.reference !== `bws://${key}` &&
      (guidance !== "" ||
        (!loading && data?.keys.some((option) => option.key === key) !== true)) ? (
        <div className="grid justify-items-start gap-2 rounded-md border border-border p-2">
          <p className="text-xs wrap-anywhere text-muted-foreground" role="status">
            {guidance || (
              <T>
                Create <Var>{key}</Var> in Bitwarden Secrets Manager, then verify it here.
              </T>
            )}
          </p>
          <Button
            type="button"
            variant="outline"
            size="xs"
            disabled={disabled}
            onClick={() => void requestVerification()}
          >
            {verifying ? gt`Verifying…` : gt`Verify in BWS`}
          </Button>
        </div>
      ) : null}
    </div>
  );
}
