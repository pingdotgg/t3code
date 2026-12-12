import {
  createLibrary,
  defineComponent,
  Renderer,
  useStateField,
  useTriggerAction,
} from "@openuidev/react-lang";
import type { ShowUiAnswerInput, ShowUiView } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { createContext, use, useRef, useState } from "react";
import { z } from "zod/v4";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Radio, RadioGroup } from "../ui/radio-group";
import { Textarea } from "../ui/textarea";

type PresetView = Extract<ShowUiView, { type: "plan" | "checklist" }>;
const draftSchema = z.object({
  plan: z.object({ value: z.string().max(40) }).optional(),
  note: z.object({ value: z.string().max(2000) }).optional(),
  checked: z.object({ value: z.array(z.string().max(40)).max(20) }).optional(),
});
const FormContext = createContext<{ view: PresetView; disabled: boolean } | null>(null);

function RequestFields() {
  const { view, disabled } = use(FormContext)!;
  const plan = useStateField<string>("plan", "");
  const note = useStateField<string>("note", "");
  const checked = useStateField<string[]>("checked", []);
  const act = useTriggerAction();
  return (
    <div className="flex min-w-0 flex-col gap-3">
      {view.type === "plan" ? (
        <>
          <RadioGroup
            aria-label={view.title}
            value={plan.value}
            disabled={disabled}
            onValueChange={(value) => plan.setValue(value)}
          >
            <div className="grid min-w-0 gap-2 sm:grid-cols-2">
              {view.plans.map((option) => (
                <label
                  key={option.id}
                  className="flex min-w-0 items-baseline gap-2.5 rounded-lg border p-3 has-[[data-checked]]:border-primary has-[[data-checked]]:bg-primary/5"
                >
                  <Radio value={option.id} />
                  <span className="min-w-0 wrap-anywhere">
                    <strong className="block text-sm font-medium">{option.title}</strong>
                    <span className="block text-sm text-muted-foreground">{option.detail}</span>
                  </span>
                </label>
              ))}
            </div>
          </RadioGroup>
          <label className="flex flex-col gap-1 text-sm">
            <span>
              <T>Note</T>
            </span>
            <Textarea
              rows={2}
              maxLength={2000}
              value={note.value}
              disabled={disabled}
              onChange={(event) => note.setValue(event.target.value)}
            />
          </label>
        </>
      ) : (
        <fieldset className="divide-y rounded-lg border px-3">
          <legend className="sr-only">{view.title}</legend>
          {view.items.map((option) => (
            <label
              key={option.id}
              className="flex items-center gap-2.5 py-2.5 text-sm wrap-anywhere"
            >
              <Checkbox
                checked={checked.value.includes(option.id)}
                disabled={disabled}
                onCheckedChange={(on) =>
                  checked.setValue(
                    on
                      ? [...checked.value, option.id]
                      : checked.value.filter((id) => id !== option.id),
                  )
                }
              />
              {option.label}
            </label>
          ))}
        </fieldset>
      )}
      <div className="flex justify-end gap-2">
        <Button
          type="button"
          size="sm"
          variant="ghost-muted"
          disabled={disabled}
          onClick={() => void act("cancel", undefined, { type: "cancel" })}
        >
          <T>Cancel</T>
        </Button>
        <Button
          type="button"
          size="sm"
          disabled={
            disabled ||
            (view.type === "plan" && !view.plans.some((option) => option.id === plan.value))
          }
          onClick={() => void act("submit", undefined, { type: "submit-ui" })}
        >
          <T>Submit</T>
        </Button>
      </div>
    </div>
  );
}

const library = createLibrary({
  root: "RequestFields",
  components: [
    defineComponent({
      name: "RequestFields",
      props: z.object({}),
      component: RequestFields,
      description: "show_ui",
    }),
  ],
});

export function UiRequestForm({
  view,
  draftKey,
  onAnswer,
}: {
  view: PresetView;
  draftKey: string;
  onAnswer: (result: ShowUiAnswerInput["result"]) => Promise<void>;
}) {
  const gt = useGT();
  const [initial] = useState(() => {
    try {
      return draftSchema.parse(JSON.parse(sessionStorage.getItem(draftKey) ?? "{}"));
    } catch {
      return {};
    }
  });
  const busy = useRef(false);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState(false);
  return (
    <FormContext value={{ view, disabled: sending }}>
      <Renderer
        response="root = RequestFields()"
        library={library}
        initialState={initial}
        publishObservability={false}
        onStateUpdate={(state) => {
          if (busy.current) return;
          const draft = draftSchema.safeParse(state);
          if (!draft.success) return;
          try {
            sessionStorage.setItem(draftKey, JSON.stringify(draft.data));
          } catch {
            /* Storage is optional in restricted browsers. */
          }
        }}
        onAction={async (event) => {
          if (busy.current) return;
          let result: ShowUiAnswerInput["result"];
          if (event.type === "cancel") result = { status: "cancelled" };
          else if (event.type === "submit-ui") {
            const draft = draftSchema.safeParse(event.formState);
            if (!draft.success) return;
            if (view.type === "plan") {
              const planId = draft.data.plan?.value;
              if (!planId || !view.plans.some((option) => option.id === planId)) return;
              result = {
                status: "submitted",
                answer: { type: "plan", planId, note: draft.data.note?.value ?? "" },
              };
            } else {
              const checkedIds = view.items
                .filter((option) => draft.data.checked?.value.includes(option.id))
                .map((option) => option.id);
              result = { status: "submitted", answer: { type: "checklist", checkedIds } };
            }
          } else return;
          busy.current = true;
          setSending(true);
          setError(false);
          try {
            await onAnswer(result);
          } catch {
            busy.current = false;
            setSending(false);
            setError(true);
            return;
          }
          try {
            sessionStorage.removeItem(draftKey);
          } catch {
            /* No persisted draft. */
          }
        }}
      />
      {error && (
        <p
          role="alert"
          className="text-sm text-destructive"
        >{gt`Could not answer the request. Try again.`}</p>
      )}
    </FormContext>
  );
}
