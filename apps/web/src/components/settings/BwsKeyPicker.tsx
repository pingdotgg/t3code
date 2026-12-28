import { useAtomValue } from "@effect/atom-react";
import { bwsPickerKey, showBwsVerification } from "@t3tools/client-runtime/state/bws";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { SecretProviderId } from "@t3tools/contracts/secretReference";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { T, useGT, Var } from "gt-react";
import { CheckIcon, KeyRoundIcon } from "lucide-react";
import { type ReactNode, useEffect, useId, useRef, useState } from "react";

import { bwsClient } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Input } from "../ui/input";

export function BwsKeyPicker(props: {
  readonly id?: string;
  readonly leadingAddon?: ReactNode;
  readonly onClear?: () => void;
  readonly label: string;
  readonly environmentId: EnvironmentId;
  readonly provider: SecretProviderId;
  readonly reference: string;
  readonly suggestion?: string;
  readonly disabled?: boolean | undefined;
  readonly onSelect: (reference: string, key: string) => void;
}) {
  const gt = useGT();
  const listId = useId();
  const [editing, setEditing] = useState(false);
  const [highlight, setHighlight] = useState(-1);
  const open = !props.reference || editing;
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
  const options = data?.keys ?? [];
  const exact = options.findIndex((item) => item.key === key || item.reference === props.reference);
  const active = highlight >= 0 && highlight < options.length ? highlight : Math.max(0, exact);
  const choose = (item: { reference: string; key: string }) => {
    setEditing(false);
    setGuidance("");
    setQuery("");
    setHighlight(-1);
    props.onSelect(item.reference, item.key);
  };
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
      choose(response.value);
    } else {
      setGuidance(
        response._tag === "Success"
          ? (response.value.guidance ?? gt`That key is not available in Bitwarden.`)
          : gt`Could not verify this key. Try again.`,
      );
    }
  };
  return (
    <div className="grid min-w-0 flex-1 gap-1.5">
      <div className="flex min-w-0 items-start gap-1.5">
        {props.leadingAddon}
        {open ? (
          <div className="min-w-0 flex-1">
            <Input
              id={props.id}
              aria-label={props.label}
              role="combobox"
              aria-expanded={options.length > 0}
              aria-autocomplete="list"
              aria-controls={options.length ? listId : undefined}
              aria-activedescendant={options.length ? listId + "-" + active : undefined}
              autoFocus={editing}
              dir="ltr"
              placeholder={gt`Search Bitwarden keys and notes`}
              value={query}
              maxLength={256}
              autoComplete="off"
              spellCheck={false}
              disabled={disabled}
              onChange={(event) => {
                setQuery(event.currentTarget.value);
                setHighlight(-1);
                setGuidance("");
              }}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing) return;
                if (event.key === "Enter") {
                  event.preventDefault();
                  const option = options[active];
                  if (option && !loading) choose(option);
                } else if (event.key === "Escape" && props.reference) {
                  event.stopPropagation();
                  setEditing(false);
                  setQuery("");
                  setGuidance("");
                } else if (
                  (event.key === "ArrowDown" || event.key === "ArrowUp") &&
                  options.length
                ) {
                  event.preventDefault();
                  const next =
                    (active + (event.key === "ArrowDown" ? 1 : -1) + options.length) %
                    options.length;
                  setHighlight(next);
                  event.currentTarget.ownerDocument
                    .getElementById(listId + "-" + next)
                    ?.scrollIntoView({ block: "nearest" });
                }
              }}
            />
          </div>
        ) : (
          <Button
            type="button"
            variant="outline"
            id={props.id}
            aria-label={gt`Change ${{ label: props.label }}`}
            disabled={disabled}
            className="min-w-0 flex-1"
            onClick={() => {
              setEditing(true);
              props.onClear?.();
            }}
          >
            <CheckIcon aria-hidden className="size-3.5 shrink-0 text-success-foreground" />
            <code className="min-w-0 flex-1 truncate text-start" dir="ltr">
              {props.reference}
            </code>
            <span className="text-xs text-muted-foreground">
              <T>Change</T>
            </span>
          </Button>
        )}
      </div>
      {open ? (
        <>
          {options.length ? (
            <ul
              id={listId}
              role="listbox"
              aria-label={props.label}
              className="max-h-40 overflow-y-auto rounded-lg border border-border bg-popover shadow-xs"
            >
              {options.map((option, index) => (
                <li role="presentation" key={option.reference}>
                  <button
                    type="button"
                    disabled={disabled}
                    role="option"
                    id={listId + "-" + index}
                    tabIndex={-1}
                    aria-selected={index === active}
                    onMouseMove={() => setHighlight(index)}
                    className="flex w-full min-w-0 items-start gap-2 px-2 py-1.5 text-start text-sm aria-selected:bg-accent focus-visible:bg-accent disabled:opacity-50"
                    onClick={() => choose(option)}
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
          showBwsVerification(guidance, loading, options.length) ? (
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
        </>
      ) : null}
    </div>
  );
}
