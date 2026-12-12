import "@openuidev/react-ui/layered/styles/index.css";
import {
  Renderer,
  isReactiveAssign,
  parseStructuredRules,
  useGetFieldValue,
  useSetFieldValue,
  validate,
  type ComponentRenderProps,
} from "@openuidev/react-lang";
import { EditableTable, type EditableTableColumn } from "@openuidev/react-ui/EditableTable";

import { CardRegion, ReadOnlyCard } from "./CardRegions";
import { localCatalog, readOnlyCatalog } from "./uiCompositionCatalog";
import {
  ShowUiCompositionValues,
  type ShowUiView,
  type ShowUiResult,
  type ShowUiAnswerInput,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { T, useGT } from "gt-react";
import {
  createContext,
  use,
  useImperativeHandle,
  useRef,
  useState,
  type RefObject,
  type SyntheticEvent,
} from "react";
import { Button } from "../ui/button";

const namedFields = new Set([
  "Input",
  "TextArea",
  "Select",
  "DatePicker",
  "Slider",
  "CheckBoxGroup",
  "RadioGroup",
  "SwitchGroup",
  "Chips",
  "OptionCards",
  "EditableTable",
]);
const isRecord = (x: unknown): x is Record<string, unknown> =>
  typeof x === "object" && x !== null && !Array.isArray(x);
const validValues = Schema.is(ShowUiCompositionValues);

function collect(
  type: string,
  props: Record<string, unknown>,
  read: (group: string | undefined, name: string) => unknown,
) {
  const values = new Map<string, unknown>();
  function visit(node: unknown, group?: string) {
    if (Array.isArray(node)) {
      for (const child of node) visit(child, group);
      return;
    }
    if (
      !isRecord(node) ||
      node.type !== "element" ||
      typeof node.typeName !== "string" ||
      !isRecord(node.props)
    )
      return;
    const p = node.props;
    const name = p.name;
    if (typeof name === "string" && namedFields.has(node.typeName)) {
      if (!name.trim() || values.has(name)) throw new Error("Ambiguous field name");
      const bound = isReactiveAssign(p.value) ? read(undefined, p.value.target) : p.value;
      let value =
        node.typeName === "EditableTable"
          ? (read(name, name) ?? p.data)
          : (read(group, name) ?? bound ?? p.defaultValue);
      if (
        (node.typeName === "SwitchGroup" || node.typeName === "CheckBoxGroup") &&
        Array.isArray(p.items)
      ) {
        const stored = isRecord(value) ? value : {};
        value = Object.fromEntries(
          p.items.flatMap((item: unknown) =>
            isRecord(item) && isRecord(item.props) && typeof item.props.name === "string"
              ? [[item.props.name, stored[item.props.name] ?? item.props.defaultChecked ?? false]]
              : [],
          ),
        );
      }
      if (node.typeName === "Slider") value ??= [p.min ?? 0];
      const issue = validate(value, parseStructuredRules(p.rules));
      if (issue) throw new Error(`${name}: ${issue}`);
      values.set(name, value ?? null);
    }
    for (const child of Object.values(p))
      visit(child, node.typeName === "Form" && typeof name === "string" ? name : group);
  }
  visit({ type: "element", typeName: type, props });
  const json: unknown = JSON.parse(JSON.stringify(Object.fromEntries(values)));
  if (!validValues(json)) throw new Error("Invalid composition values");
  return json;
}

// JSON calls Date.toJSON before the replacer. Mark actual dates, not strings that look like dates.
function encodeDraftValue(this: Record<string, unknown>, key: string, value: unknown) {
  if (this[key] instanceof Date) return `~date:${this[key].toISOString()}`;
  return typeof value === "string" && value.startsWith("~") ? `~${value}` : value;
}
function decodeDraftValue(_key: string, value: unknown) {
  if (typeof value !== "string") return value;
  if (value.startsWith("~date:")) return new Date(value.slice(6));
  return value.startsWith("~~") ? value.slice(1) : value;
}

type TableRows = Array<{ id: string; values: unknown[] }>;
function QuestionTable({ props }: ComponentRenderProps) {
  const read = useGetFieldValue();
  const write = useSetFieldValue();
  const { name, columns, data } = props as {
    name: string;
    columns: EditableTableColumn[];
    data: TableRows;
  };
  const rows: TableRows = read(name, name) ?? data;
  // Positional keys keep a user column named "id" separate from the grid's row identity.
  const gridColumns = columns.map((column, i) => ({ ...column, key: `column${i}` }));
  return (
    <EditableTable
      columns={gridColumns}
      data={rows.map((row) => ({
        ...Object.fromEntries(gridColumns.map(({ key }, i) => [key, row.values[i]])),
        id: row.id,
      }))}
      onDataChange={(next) =>
        write(
          name,
          "EditableTable",
          name,
          next.map((row) => ({ id: row.id, values: gridColumns.map(({ key }) => row[key]) })),
        )
      }
    />
  );
}

type Collect = () => typeof ShowUiCompositionValues.Type;
const Capture = createContext<RefObject<Collect | null> | null>(null);
// Read the evaluated root, including fields in inactive tabs, not arbitrary internal $variables.
const questionLibrary = {
  ...localCatalog,
  components: Object.fromEntries(
    Object.entries(localCatalog.components).map(([name, definition]) => {
      const Original = definition.component;
      function CaptureRoot(args: ComponentRenderProps) {
        const target = use(Capture);
        const read = useGetFieldValue();
        useImperativeHandle(target, () => () => collect(name, args.props, read), [
          args.props,
          read,
        ]);
        const rendered =
          name === "EditableTable" ? (
            <CardRegion name={name} args={args}>
              <QuestionTable {...args} />
            </CardRegion>
          ) : (
            <Original {...args} />
          );
        return target ? <Capture value={null}>{rendered}</Capture> : rendered;
      }
      return [name, { ...definition, component: CaptureRoot }];
    }),
  ),
};

function stopExternal(event: SyntheticEvent) {
  if (
    event.target instanceof Element &&
    event.target.closest(
      "a[href], .openui-citation-item, .openui-listed-source-item, .openui-code-block-copy-button",
    )
  ) {
    event.preventDefault();
    event.stopPropagation();
  }
}

export default function UiComposition({
  view,
  draftKey,
  readOnly,
  result,
  onAnswer,
}: {
  view: Extract<ShowUiView, { type: "composition" }>;
  draftKey: string;
  readOnly: boolean;
  result: ShowUiResult | null;
  onAnswer: (result: ShowUiAnswerInput["result"]) => Promise<void>;
}) {
  const gt = useGT();
  const question = view.mode === "question";
  const editable = question && !readOnly && result === null;
  const [initial] = useState(() => {
    if (!editable) return undefined;
    try {
      const value: unknown = JSON.parse(
        sessionStorage.getItem(draftKey) ?? "null",
        decodeDraftValue,
      );
      return isRecord(value) ? value : undefined;
    } catch {
      return undefined;
    }
  });
  const capture = useRef<Collect | null>(null);
  const busy = useRef(false);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const [invalid, setInvalid] = useState(false);
  async function send(submit: boolean) {
    if (!editable || busy.current) return;
    let answer: ShowUiAnswerInput["result"] = { status: "cancelled" };
    if (submit) {
      if (!capture.current || invalid) {
        setError(gt`Invalid form`);
        return;
      }
      try {
        answer = {
          status: "submitted",
          answer: { type: "composition", values: capture.current() },
        };
      } catch (e) {
        setError(e instanceof Error && e.message ? e.message : gt`Invalid form`);
        return;
      }
    }
    busy.current = true;
    setSending(true);
    setError("");
    try {
      await onAnswer(answer);
    } catch {
      busy.current = false;
      setSending(false);
      setError(gt`Could not answer the request. Try again.`);
      return;
    }
    try {
      sessionStorage.removeItem(draftKey);
    } catch {
      /* Storage is optional. */
    }
  }
  if (result?.status === "cancelled") return null;
  if (result?.status === "submitted" && result.answer.type === "composition")
    return (
      <dl className="grid gap-2 text-sm">
        {Object.entries(result.answer.values).map(([name, value]) => (
          <div key={name} data-citation-region={`answer:${name}`}>
            <dt className="font-medium wrap-anywhere">{name}</dt>
            <dd className="whitespace-pre-wrap wrap-anywhere">
              {typeof value === "string" ? value : JSON.stringify(value)}
            </dd>
          </div>
        ))}
      </dl>
    );
  return (
    <>
      <div
        inert={sending}
        className="min-w-0 overflow-x-auto"
        onClickCapture={stopExternal}
        onAuxClickCapture={stopExternal}
        onKeyDownCapture={stopExternal}
        onContextMenuCapture={stopExternal}
      >
        <ReadOnlyCard value={readOnly}>
          <Capture value={editable ? capture : null}>
            <Renderer
              response={view.source}
              library={
                readOnly || sending ? readOnlyCatalog : editable ? questionLibrary : localCatalog
              }
              toolProvider={null}
              publishObservability={false}
              {...(initial ? { initialState: initial } : {})}
              onError={(errors) => setInvalid(errors.some((e) => e.severity !== "warning"))}
              onStateUpdate={(state) => {
                if (!editable || busy.current) return;
                try {
                  sessionStorage.setItem(draftKey, JSON.stringify(state, encodeDraftValue));
                } catch {
                  /* Storage is optional. */
                }
              }}
            />
          </Capture>
        </ReadOnlyCard>
      </div>
      {invalid && (
        <p role="alert">
          <T>Could not render this composition.</T>
        </p>
      )}
      {readOnly && (
        <p className="text-sm text-muted-foreground">
          <T>Read only</T>
        </p>
      )}
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      {editable && (
        <div className="flex justify-end gap-2">
          <Button
            size="sm"
            variant="ghost-muted"
            disabled={sending}
            onClick={() => void send(false)}
          >
            <T>Cancel</T>
          </Button>
          <Button size="sm" disabled={sending || invalid} onClick={() => void send(true)}>
            <T>Submit</T>
          </Button>
        </div>
      )}
    </>
  );
}
