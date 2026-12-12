import {
  createLibrary,
  defineComponent,
  Renderer,
  useStateField,
  useTriggerAction,
} from "@openuidev/react-lang";
import { T, useGT } from "gt-react";
import {
  createContext,
  use,
  useId,
  useRef,
  useState,
  type ContextType,
  type ReactNode,
} from "react";
import { z } from "zod/v4";
import { useTimelineVisibleTurnItems } from "../../state/entities";
import { Button } from "../ui/button";
import { Textarea } from "../ui/textarea";
import { TimelineRowActivityCtx } from "./timelineRowContext";
import type { PlanCardScope } from "./planCardScope";

const id = z.string().regex(/^[a-z][a-z0-9-]{0,39}$/);
const specSchema = z
  .strictObject({
    id,
    title: z.string().trim().min(1).max(120),
    plans: z
      .array(
        z.strictObject({
          id,
          title: z.string().trim().min(1).max(80),
          detail: z.string().trim().min(1).max(400),
        }),
      )
      .min(2)
      .max(4),
  })
  .refine(({ plans }) => new Set(plans.map((plan) => plan.id)).size === plans.length);
const stateSchema = z.object({
  plan: z.object({ value: id }).optional(),
  note: z.object({ value: z.string().max(2000) }).optional(),
});
type Spec = z.infer<typeof specSchema>;
type Scope = NonNullable<ContextType<typeof PlanCardScope>>;
type Choice = { id: string; note: string };
const CardContext = createContext<{
  spec: Spec;
  status: "editing" | "sending" | "sent";
  committed: Choice | null;
} | null>(null);

const noteSeparator = "\n\nNote: ";
function choicePrefix(spec: Spec, plan: Spec["plans"][number]) {
  // Include the ID only when the title alone would make a saved choice ambiguous.
  const ambiguous =
    plan.title.includes(noteSeparator) ||
    spec.plans.some((other) => other.id !== plan.id && other.title === plan.title);
  // oxlint-disable-next-line t3code/no-untranslated-copy -- Stable submitted message format, read across locales.
  return `Plan choice${ambiguous ? ` [${plan.id}]` : ""}: ${plan.title}`;
}

function committedChoice(spec: Spec, text: string): Choice | null {
  for (const plan of spec.plans) {
    const prefix = choicePrefix(spec, plan);
    if (text === prefix) return { id: plan.id, note: "" };
    if (text.startsWith(prefix + noteSeparator))
      return { id: plan.id, note: text.slice(prefix.length + noteSeparator.length) };
  }
  return null;
}

function PlanForm() {
  const { spec, status, committed } = use(CardContext)!;
  const activity = use(TimelineRowActivityCtx);
  const name = useId();
  const selected = useStateField<string>("plan", "");
  const note = useStateField<string>("note", "");
  const act = useTriggerAction();
  const locked = status !== "editing";
  return (
    <fieldset disabled={locked} className="my-4 min-w-0 rounded-xl border bg-card p-4">
      <legend className="sr-only">{spec.title}</legend>
      <h3 className="mb-3 text-base font-semibold">{spec.title}</h3>
      <div className="grid gap-2 sm:grid-cols-2">
        {spec.plans.map((plan) => (
          <label
            key={plan.id}
            className="flex items-start gap-2.5 rounded-lg border p-3 has-checked:border-primary has-checked:bg-primary/5"
          >
            <input
              type="radio"
              className="mt-1 accent-primary"
              name={name}
              checked={(committed?.id ?? selected.value) === plan.id}
              onChange={() => selected.setValue(plan.id)}
            />
            <span>
              <strong className="block text-sm">{plan.title}</strong>
              <span className="block text-sm text-muted-foreground">{plan.detail}</span>
            </span>
          </label>
        ))}
      </div>
      <label className="mt-3 block text-sm">
        <span className="mb-1 block">
          <T>Note</T>
        </span>
        <Textarea
          rows={2}
          value={committed?.note ?? note.value}
          maxLength={2000}
          onChange={(event) => note.setValue(event.target.value)}
        />
      </label>
      <div className="mt-3 flex justify-end">
        <Button
          type="button"
          size="sm"
          disabled={
            locked ||
            activity?.isWorking ||
            activity?.awaitingUser ||
            !spec.plans.some((plan) => plan.id === selected.value)
          }
          onClick={() => void act("submit-plan", undefined, { type: "submit-plan" })}
        >
          {status === "sent" ? <T>Done</T> : status === "sending" ? <T>Sending…</T> : <T>Send</T>}
        </Button>
      </div>
    </fieldset>
  );
}

const library = createLibrary({
  root: "PlanComparison",
  components: [
    defineComponent({
      name: "PlanComparison",
      // oxlint-disable-next-line t3code/no-untranslated-copy -- OpenUI catalog metadata, not UI copy.
      description: "Compare plans and explicitly send one choice.",
      props: z.object({}),
      component: PlanForm,
    }),
  ],
});

function PlanComparison({ spec, scope, identity }: { spec: Spec; scope: Scope; identity: string }) {
  const gt = useGT();
  const [initial] = useState(() => {
    try {
      return stateSchema.parse(JSON.parse(localStorage.getItem(identity) ?? "{}"));
    } catch {
      return {};
    }
  });
  const items = useTimelineVisibleTurnItems(scope.thread);
  const item = items.find(
    (row) =>
      row.sourceThreadId === scope.thread.threadId &&
      row.item.type === "user_message" &&
      row.item.messageId === identity,
  )?.item;
  const text = item?.type === "user_message" ? item.text : null;
  const committed = text === null ? null : committedChoice(spec, text);
  const [sending, setSending] = useState(false);
  const status = text !== null ? "sent" : sending ? "sending" : "editing";
  const inFlight = useRef(false);
  const [error, setError] = useState("");
  if (text !== null && !committed) return <pre>{text}</pre>;
  return (
    <CardContext value={{ spec, status, committed }}>
      <Renderer
        response="root = PlanComparison()"
        library={library}
        publishObservability={false}
        initialState={initial}
        onStateUpdate={(state) => {
          if (status !== "editing") return;
          const draft = stateSchema.safeParse(state);
          if (draft.success) {
            try {
              localStorage.setItem(identity, JSON.stringify(draft.data));
            } catch {
              // Draft persistence is optional when browser storage is blocked or full.
            }
          }
        }}
        onAction={async (event) => {
          if (event.type !== "submit-plan" || status !== "editing" || inFlight.current) return;
          const state = stateSchema.safeParse(event.formState);
          if (!state.success) return;
          const plan = spec.plans.find((plan) => plan.id === state.data.plan?.value);
          if (!plan) return;
          inFlight.current = true;
          setSending(true);
          setError("");
          try {
            const note = state.data.note?.value.trim();
            await scope.send(`${choicePrefix(spec, plan)}${note ? noteSeparator + note : ""}`, {
              threadId: scope.thread.threadId,
              key: identity,
            });
          } catch (cause) {
            setSending(false);
            setError(
              cause instanceof Error ? cause.message : gt`Could not send the app's message.`,
            );
          }
          inFlight.current = false;
        }}
      />
      {status === "editing" && error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
    </CardContext>
  );
}

export default function PlanComparisonFence({
  code,
  occurrence,
  scope,
  fallback,
}: {
  code: string;
  occurrence: number;
  scope: Scope;
  fallback: ReactNode;
}) {
  if (code.length > 8192) return fallback;
  let spec: Spec;
  try {
    spec = specSchema.parse(JSON.parse(code));
  } catch {
    return fallback;
  }
  const identity = `plan-card:v1:${JSON.stringify([scope.thread.environmentId, scope.thread.threadId, scope.messageId, spec.id, occurrence])}`;
  return <PlanComparison key={identity} spec={spec} scope={scope} identity={identity} />;
}
