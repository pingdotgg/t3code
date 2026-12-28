import type { ComponentRenderProps } from "@openuidev/react-lang";
import { OPENUI_MAX_LIST_ITEMS } from "@t3tools/openui/expandedSize";
import { useGT } from "gt-react";
import {
  CheckIcon,
  CircleDotIcon,
  CircleIcon,
  InfoIcon,
  OctagonXIcon,
  TriangleAlertIcon,
  XIcon,
} from "lucide-react";
import type { ReactNode } from "react";

import { Alert, AlertDescription, AlertTitle } from "../ui/alert";
import { Badge } from "../ui/badge";
import { asOneOf, asOptionalText, asText, asTexts, capList, elementsOf } from "./openUiProps";

const TONES = ["info", "success", "warning", "danger"] as const;
type Tone = (typeof TONES)[number];

const BADGE_VARIANT = {
  info: "info",
  success: "success",
  warning: "warning",
  danger: "error",
} as const satisfies Record<Tone, "info" | "success" | "warning" | "error">;

const ALERT_VARIANT = BADGE_VARIANT;

/** The note under a list that was cut at its cap. */
export function OpenUiMore({ count }: { count: number }) {
  const gt = useGT();
  if (count <= 0) return null;
  return <div className="text-muted-foreground text-xs">{gt`+${{ count }} more`}</div>;
}

export function CardRenderer({ props, renderNode }: ComponentRenderProps) {
  const title = asOptionalText(props.title);
  return (
    <section
      aria-label={title}
      data-openui="card"
      className="my-2 flex flex-col gap-3 rounded-xl border bg-card p-3.5 text-card-foreground text-sm"
    >
      {title ? (
        <div role="heading" aria-level={4} dir="auto" className="font-semibold text-base">
          {title}
        </div>
      ) : null}
      {renderNode(props.children)}
    </section>
  );
}

export function TextRenderer({ props }: ComponentRenderProps) {
  const tone = asOneOf(props.tone, ["muted", "strong"] as const);
  return (
    <div
      dir="auto"
      className={
        tone === "muted"
          ? "whitespace-pre-wrap wrap-anywhere text-muted-foreground"
          : tone === "strong"
            ? "whitespace-pre-wrap wrap-anywhere font-semibold"
            : "whitespace-pre-wrap wrap-anywhere"
      }
    >
      {asText(props.text)}
    </div>
  );
}

export function ListRenderer({ props }: ComponentRenderProps) {
  const items = capList(asTexts(props.items), OPENUI_MAX_LIST_ITEMS);
  const ListTag = props.ordered === true ? "ol" : "ul";
  return (
    <>
      <ListTag
        className={
          props.ordered === true
            ? "my-0! list-decimal ps-5 wrap-anywhere"
            : "my-0! list-disc ps-5 wrap-anywhere"
        }
      >
        {items.shown.map((item, index) => (
          // The list is the whole content and never reorders, so the position is the identity.
          // oxlint-disable-next-line react/no-array-index-key
          <li key={index} dir="auto">
            {item}
          </li>
        ))}
      </ListTag>
      <OpenUiMore count={items.hidden} />
    </>
  );
}

const CALLOUT_ICON = {
  info: InfoIcon,
  success: CheckIcon,
  warning: TriangleAlertIcon,
  danger: OctagonXIcon,
} as const satisfies Record<Tone, unknown>;

export function CalloutRenderer({ props }: ComponentRenderProps) {
  const tone = asOneOf(props.tone, TONES) ?? "info";
  const title = asOptionalText(props.title);
  const Icon = CALLOUT_ICON[tone];
  return (
    <Alert variant={ALERT_VARIANT[tone]} role="note" controlAlignment="first-line">
      <Icon aria-hidden />
      {title ? <AlertTitle dir="auto">{title}</AlertTitle> : null}
      <AlertDescription dir="auto" className="whitespace-pre-wrap wrap-anywhere">
        {asText(props.text)}
      </AlertDescription>
    </Alert>
  );
}

export function CodeRenderer({ props }: ComponentRenderProps) {
  const language = asOptionalText(props.language);
  return (
    <div className="flex min-w-0 flex-col gap-1">
      {language ? <span className="text-muted-foreground text-xs">{language}</span> : null}
      <pre dir="ltr" className="my-0! font-mono text-xs">
        <code>{asText(props.text)}</code>
      </pre>
    </div>
  );
}

export function FactsRenderer({ props }: ComponentRenderProps) {
  const facts = capList(elementsOf(props.items, "Fact"), OPENUI_MAX_LIST_ITEMS);
  return (
    <>
      <dl className="grid grid-cols-[minmax(0,max-content)_minmax(0,1fr)] items-baseline gap-x-4 gap-y-1.5">
        {facts.shown.map((fact, index) => {
          const tone = asOneOf(fact.props.tone, TONES);
          const value = asText(fact.props.value);
          return (
            // oxlint-disable-next-line react/no-array-index-key -- a fixed list that never reorders
            <FactRow key={index} label={asText(fact.props.label)}>
              {tone ? (
                <Badge variant={BADGE_VARIANT[tone]} size="lg" dir="auto">
                  {value}
                </Badge>
              ) : (
                value
              )}
            </FactRow>
          );
        })}
      </dl>
      <OpenUiMore count={facts.hidden} />
    </>
  );
}

function FactRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <>
      <dt dir="auto" className="text-muted-foreground wrap-anywhere">
        {label}
      </dt>
      <dd dir="auto" className="m-0 wrap-anywhere">
        {children}
      </dd>
    </>
  );
}

const STEP_STATUSES = ["done", "active", "todo", "failed"] as const;

export function StepsRenderer({ props }: ComponentRenderProps) {
  const gt = useGT();
  const steps = capList(elementsOf(props.items, "Step"), OPENUI_MAX_LIST_ITEMS);
  const statusLabel = {
    done: gt`Done`,
    active: gt`In progress`,
    todo: gt`To do`,
    failed: gt`Failed`,
  } as const satisfies Record<(typeof STEP_STATUSES)[number], string>;
  return (
    <>
      <ol className="my-0! flex list-none flex-col gap-2 ps-0!">
        {steps.shown.map((step, index) => {
          const status = asOneOf(step.props.status, STEP_STATUSES) ?? "todo";
          const detail = asOptionalText(step.props.detail);
          return (
            // oxlint-disable-next-line react/no-array-index-key -- steps are ordered and never reorder
            <li key={index} className="m-0! flex items-start gap-2" data-status={status}>
              <StepMarker status={status} />
              <span className="flex min-w-0 flex-col wrap-anywhere" dir="auto">
                <span className="sr-only">{statusLabel[status]}: </span>
                <span className={status === "active" ? "font-medium" : undefined}>
                  {asText(step.props.title)}
                </span>
                {detail ? <span className="text-muted-foreground">{detail}</span> : null}
              </span>
            </li>
          );
        })}
      </ol>
      <OpenUiMore count={steps.hidden} />
    </>
  );
}

function StepMarker({ status }: { status: (typeof STEP_STATUSES)[number] }) {
  const common = "mt-0.5 size-4 shrink-0";
  switch (status) {
    case "done":
      return <CheckIcon aria-hidden className={`${common} text-success`} />;
    case "active":
      return <CircleDotIcon aria-hidden className={`${common} text-info`} />;
    case "failed":
      return <XIcon aria-hidden className={`${common} text-destructive`} />;
    case "todo":
      return <CircleIcon aria-hidden className={`${common} text-muted-foreground`} />;
  }
}
