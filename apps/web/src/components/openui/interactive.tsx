import { useIsStreaming, type ComponentRenderProps } from "@openuidev/react-lang";
import { OPENUI_MAX_TABS } from "@t3tools/openui/expandedSize";
import { useGT } from "gt-react";
import { ExternalLinkIcon } from "lucide-react";
import { useId, useState, type FormEvent, type KeyboardEvent } from "react";

import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { FormField } from "../ui/form-field";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Textarea } from "../ui/textarea";
import { reduceOpenUiAction, type OpenUiDraftField } from "./openUiActions";
import { OPENUI_NO_MODIFIERS } from "./openUiLinks";
import { OpenUiMore } from "./content";
import { asOneOf, asOptionalText, asText, asTexts, capList, elementsOf } from "./openUiProps";
import { useOpenUiRuntime } from "./OpenUiRuntime";

export function ButtonRenderer({ props }: ComponentRenderProps) {
  const gt = useGT();
  const runtime = useOpenUiRuntime();
  const streaming = useIsStreaming();
  const label = asText(props.label) || gt`Reply`;
  const step = reduceOpenUiAction(props.action, label);
  const destination = step.type === "open_url" ? new URL(step.url).hostname : undefined;
  const unavailable =
    step.type === "inert"
      ? step.reason === "blocked-link"
        ? gt`This link was blocked.`
        : gt`This button has no action.`
      : step.type === "draft" && !runtime.canDraft
        ? gt`Replies cannot be drafted here.`
        : step.type === "open_url" && !runtime.canOpenLinks
          ? gt`Links cannot be opened here.`
          : undefined;
  const inert = streaming || unavailable !== undefined;
  return (
    <Button
      variant="outline"
      size="sm"
      aria-disabled={inert || undefined}
      title={
        streaming
          ? undefined
          : (unavailable ??
            (destination === undefined ? undefined : gt`Opens ${{ host: destination }}`))
      }
      className="w-fit"
      dir="auto"
      onClick={(event) => {
        if (inert) return;
        runtime.perform(step, event);
      }}
    >
      {label}
      {destination === undefined ? null : (
        <span className="font-normal text-muted-foreground text-xs" dir="ltr">
          <span className="sr-only"> {gt`opens`} </span>
          {destination}
        </span>
      )}
      {step.type === "open_url" ? <ExternalLinkIcon aria-hidden /> : null}
    </Button>
  );
}

export function TabsRenderer({ props, renderNode }: ComponentRenderProps) {
  const allTabs = capList(elementsOf(props.items, "Tab"), OPENUI_MAX_TABS);
  const tabs = allTabs.shown;
  const baseId = useId();
  const [selected, setSelected] = useState(0);
  const active = Math.min(selected, Math.max(tabs.length - 1, 0));
  const activeTab = tabs[active];

  const move = (event: KeyboardEvent<HTMLDivElement>) => {
    const keys: Record<string, number> = {
      ArrowRight: active + 1,
      ArrowLeft: active - 1,
      Home: 0,
      End: tabs.length - 1,
    };
    const target = keys[event.key];
    if (target === undefined || tabs.length === 0) return;
    event.preventDefault();
    const next = (target + tabs.length) % tabs.length;
    setSelected(next);
    event.currentTarget.querySelectorAll<HTMLElement>('[role="tab"]')[next]?.focus();
  };

  return (
    <div className="flex min-w-0 flex-col">
      <div role="tablist" onKeyDown={move} className="flex gap-1 overflow-x-auto border-b">
        {tabs.map((tab, index) => (
          <button
            // oxlint-disable-next-line react/no-array-index-key -- tabs are positional
            key={index}
            type="button"
            role="tab"
            id={`${baseId}-tab-${index}`}
            aria-selected={index === active}
            aria-controls={`${baseId}-panel`}
            tabIndex={index === active ? 0 : -1}
            dir="auto"
            onClick={() => setSelected(index)}
            className={
              index === active
                ? "-mb-px cursor-pointer whitespace-nowrap border-primary border-b-2 px-3 py-1.5 font-medium text-foreground outline-none focus-visible:outline-2 focus-visible:outline-ring"
                : "-mb-px cursor-pointer whitespace-nowrap border-transparent border-b-2 px-3 py-1.5 text-muted-foreground outline-none hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
            }
          >
            {asText(tab.props.label)}
          </button>
        ))}
      </div>
      {activeTab ? (
        <div
          role="tabpanel"
          id={`${baseId}-panel`}
          aria-labelledby={`${baseId}-tab-${active}`}
          tabIndex={0}
          className="flex flex-col gap-3 pt-3 outline-none focus-visible:outline-2 focus-visible:outline-ring"
        >
          {renderNode(activeTab.props.children)}
        </div>
      ) : null}
      <OpenUiMore count={allTabs.hidden} />
    </div>
  );
}

type FieldKind = "text" | "textarea" | "select" | "checkbox";

interface FieldSpec {
  readonly label: string;
  readonly kind: FieldKind;
  readonly options: ReadonlyArray<string>;
  readonly required: boolean;
}

type FieldValue = string | boolean;

function readField(props: Record<string, unknown>): FieldSpec {
  return {
    label: asText(props.label) || asText(props.name),
    kind: asOneOf(props.kind, ["text", "textarea", "select", "checkbox"] as const) ?? "text",
    options: [...new Set(asTexts(props.options).filter((option) => option.length > 0))],
    required: props.required === true,
  };
}

const initialValue = (field: FieldSpec): FieldValue => (field.kind === "checkbox" ? false : "");

const isMissing = (field: FieldSpec, value: FieldValue): boolean =>
  field.kind === "checkbox" ? value !== true : typeof value !== "string" || value.trim() === "";

export function FormRenderer({ props }: ComponentRenderProps) {
  const gt = useGT();
  const runtime = useOpenUiRuntime();
  const streaming = useIsStreaming();
  const fields = elementsOf(props.fields, "Field").map((field) => readField(field.props));
  const submitLabel = asOptionalText(props.submitLabel) ?? gt`Submit`;
  const [values, setValues] = useState<Readonly<Record<number, FieldValue>>>({});
  const [missing, setMissing] = useState<ReadonlySet<number>>(new Set());
  const unavailable = runtime.canDraft ? undefined : gt`Replies cannot be drafted here.`;
  const inert = streaming || unavailable !== undefined;
  const valueOf = (index: number, field: FieldSpec): FieldValue =>
    values[index] ?? initialValue(field);
  const setValue = (index: number, value: FieldValue) =>
    setValues((current) => ({ ...current, [index]: value }));

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (inert) return;
    const incomplete = new Set(
      fields.flatMap((field, index) =>
        field.required && isMissing(field, valueOf(index, field)) ? [index] : [],
      ),
    );
    setMissing(incomplete);
    if (incomplete.size > 0) return;
    const answers: ReadonlyArray<OpenUiDraftField> = fields.map((field, index) => ({
      label: field.label,
      value: valueOf(index, field),
    }));
    runtime.perform(
      {
        type: "draft",
        draft: { message: submitLabel, formName: asOptionalText(props.name), fields: answers },
      },
      OPENUI_NO_MODIFIERS,
    );
  };

  return (
    <form onSubmit={submit} noValidate className="flex flex-col gap-3">
      {fields.map((field, index) => (
        <FieldControl
          // oxlint-disable-next-line react/no-array-index-key -- fields are positional
          key={index}
          field={field}
          value={valueOf(index, field)}
          disabled={inert}
          error={missing.has(index) ? gt`This field is required.` : undefined}
          onChange={(value) => setValue(index, value)}
        />
      ))}
      <Button
        type="submit"
        size="sm"
        className="w-fit"
        dir="auto"
        aria-disabled={inert || undefined}
        title={streaming ? undefined : unavailable}
      >
        {submitLabel}
      </Button>
    </form>
  );
}

function FieldControl({
  field,
  value,
  disabled,
  error,
  onChange,
}: {
  field: FieldSpec;
  value: FieldValue;
  disabled: boolean;
  error: string | undefined;
  onChange: (value: FieldValue) => void;
}) {
  const gt = useGT();
  const checkboxId = useId();
  const text = typeof value === "string" ? value : "";
  if (field.kind === "checkbox") {
    return (
      <div className="flex flex-col gap-1">
        <Label htmlFor={checkboxId} dir="auto">
          <Checkbox
            id={checkboxId}
            checked={value === true}
            disabled={disabled}
            aria-required={field.required || undefined}
            aria-invalid={error ? true : undefined}
            onCheckedChange={(checked) => onChange(checked)}
          />
          {field.label}
        </Label>
        {error ? (
          <div role="alert" className="text-destructive-foreground text-xs">
            {error}
          </div>
        ) : null}
      </div>
    );
  }
  return (
    <FormField
      label={field.label}
      required={field.required}
      error={error}
      requiredLabel={gt`Required`}
    >
      {(control) => {
        switch (field.kind) {
          case "textarea":
            return (
              <Textarea
                {...control}
                value={text}
                disabled={disabled}
                onChange={(event) => onChange(event.target.value)}
              />
            );
          case "select":
            return (
              <Select
                value={text === "" ? null : text}
                disabled={disabled || field.options.length === 0}
                onValueChange={(next) => onChange(next ?? "")}
              >
                <SelectTrigger {...control}>
                  <SelectValue placeholder={gt`Choose one`} />
                </SelectTrigger>
                <SelectPopup>
                  {field.options.map((option) => (
                    <SelectItem key={option} value={option} label={option}>
                      <span dir="auto">{option}</span>
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            );
          case "text":
            return (
              <Input
                {...control}
                value={text}
                disabled={disabled}
                onChange={(event) => onChange(event.target.value)}
              />
            );
        }
      }}
    </FormField>
  );
}
