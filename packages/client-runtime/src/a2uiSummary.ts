import type { A2uiSubmitActionInput, A2uiSurfaceSnapshot } from "@t3tools/contracts";
import {
  a2uiDisplayString,
  coerceA2uiBoolean,
  evaluateA2ui,
  evaluateA2uiChecks,
  resolveA2uiActionEvent,
  rootA2uiScope,
  type A2uiScope,
} from "@t3tools/shared/a2ui/expressions";
import {
  A2UI_MAX_TREE_DEPTH,
  isA2uiRecord,
  type A2uiComponent,
  type A2uiDataModel,
} from "@t3tools/shared/a2ui/protocol";
import { a2uiSurfaceFitsBudget, resolveA2uiChildren } from "@t3tools/shared/a2ui/tree";

const MAX_LINES = 40;

export type A2uiSummaryLine =
  | { readonly kind: "text"; readonly text: string; readonly caption: boolean }
  | { readonly kind: "field"; readonly label: string; readonly value: string }
  | { readonly kind: "media"; readonly label: string };

export interface A2uiSummaryAction {
  readonly key: string;
  readonly label: string;
  readonly primary: boolean;
  /** False while the button's checks fail. */
  readonly enabled: boolean;
  readonly component: A2uiComponent;
  readonly scope: A2uiScope;
}

/**
 * A surface as a phone shows it natively: its text, current field values and buttons. A surface
 * with inputs is answered where they can be edited; one made only of choices is answered here.
 */
export interface A2uiSurfaceSummary {
  readonly lines: ReadonlyArray<A2uiSummaryLine>;
  readonly actions: ReadonlyArray<A2uiSummaryAction>;
  readonly hasInputs: boolean;
}

const INPUTS = new Set(["TextField", "CheckBox", "ChoicePicker", "Slider", "DateTimeInput"]);

function resolve(value: unknown, scope: A2uiScope, locale?: string): unknown {
  try {
    return evaluateA2ui(value, scope, { locale });
  } catch {
    return undefined;
  }
}

export function summarizeA2uiSurface(
  surface: Pick<A2uiSurfaceSnapshot, "components" | "dataModel">,
  locale?: string,
): A2uiSurfaceSummary {
  const components = new Map<string, A2uiComponent>();
  for (const component of surface.components) {
    if (typeof component.id === "string" && typeof component.component === "string") {
      components.set(component.id, component as A2uiComponent);
    }
  }
  const lines: A2uiSummaryLine[] = [];
  const actions: A2uiSummaryAction[] = [];
  let hasInputs = false;
  // Repeated references can name far more instances than components; show nothing then.
  if (
    !a2uiSurfaceFitsBudget(
      Object.fromEntries(components),
      rootA2uiScope(surface.dataModel as A2uiDataModel),
    )
  ) {
    return { lines, actions, hasInputs: true };
  }
  // Only the shown lines are capped; inputs and buttons further down still count.
  const pushLine = (line: A2uiSummaryLine) => {
    if (lines.length < MAX_LINES) lines.push(line);
  };
  const text = (value: unknown, scope: A2uiScope) =>
    a2uiDisplayString(resolve(value, scope, locale));

  const visit = (id: unknown, scope: A2uiScope, depth: number, ancestors: ReadonlySet<string>) => {
    if (typeof id !== "string" || depth > A2UI_MAX_TREE_DEPTH || ancestors.has(id)) return;
    const component = components.get(id);
    if (component === undefined) return;
    const within = new Set(ancestors).add(id);
    const child = (childId: unknown) => visit(childId, scope, depth + 1, within);
    if (INPUTS.has(component.component)) hasInputs = true;
    switch (component.component) {
      case "Text": {
        const value = text(component.text, scope).trim();
        if (value)
          pushLine({ kind: "text", text: value, caption: component.variant === "caption" });
        return;
      }
      case "Image":
      case "Video":
      case "AudioPlayer":
        pushLine({
          kind: "media",
          label: text(component.description, scope) || component.component,
        });
        return;
      case "Row":
      case "Column":
      case "List":
        for (const instance of resolveA2uiChildren(component.children, scope)) {
          visit(instance.componentId, instance.scope, depth + 1, within);
        }
        return;
      case "Card":
        child(component.child);
        return;
      case "Tabs":
        for (const tab of Array.isArray(component.tabs)
          ? component.tabs.filter(isA2uiRecord)
          : []) {
          pushLine({ kind: "text", text: text(tab.title, scope), caption: true });
          child(tab.child);
        }
        return;
      case "Modal":
        child(component.content);
        return;
      case "Button": {
        const content = buttonContent(component.child, components, scope, locale, within);
        if (content.hasInput) hasInputs = true;
        if (!isA2uiRecord(component.action) || !isA2uiRecord(component.action.event)) return;
        const label = content.label;
        actions.push({
          key: `${component.id}:${scope.basePath}`,
          label: label || String(component.action.event.name),
          primary: component.variant === "primary",
          enabled: evaluateA2uiChecks(component["@checks"], scope, { locale }).every(
            (failure) => failure.severity !== "error",
          ),
          component,
          scope,
        });
        return;
      }
      case "CheckBox":
        pushLine({
          kind: "field",
          label: text(component.label, scope),
          value: coerceA2uiBoolean(resolve(component.value, scope, locale)) ? "✓" : "✗",
        });
        return;
      case "ChoicePicker": {
        const selected = resolve(component.value, scope, locale);
        const chosen = new Set(Array.isArray(selected) ? selected.map(String) : []);
        const labels = (Array.isArray(component.options) ? component.options : [])
          .filter(isA2uiRecord)
          .filter((option) => chosen.has(String(option.value)))
          .map((option) => text(option.label, scope));
        pushLine({
          kind: "field",
          label: text(component.label, scope),
          value: labels.join(", "),
        });
        return;
      }
      case "TextField":
        pushLine({
          kind: "field",
          label: text(component.label, scope),
          value: component.variant === "obscured" ? "••••" : text(component.value, scope),
        });
        return;
      case "Slider":
      case "DateTimeInput":
        pushLine({
          kind: "field",
          label: text(component.label, scope),
          value: text(component.value, scope),
        });
        return;
    }
  };
  visit("root", rootA2uiScope(surface.dataModel as A2uiDataModel), 0, new Set());
  return { lines, actions, hasInputs };
}

/** A button's visible label, and whether its content holds an input a phone cannot edit. */
function buttonContent(
  id: unknown,
  components: ReadonlyMap<string, A2uiComponent>,
  scope: A2uiScope,
  locale: string | undefined,
  ancestors: ReadonlySet<string>,
): { readonly label: string; readonly hasInput: boolean } {
  const child = typeof id === "string" ? components.get(id) : undefined;
  if (child === undefined || ancestors.has(child.id) || ancestors.size > A2UI_MAX_TREE_DEPTH) {
    return { label: "", hasInput: false };
  }
  if (INPUTS.has(child.component)) return { label: "", hasInput: true };
  if (child.component === "Text") {
    return { label: a2uiDisplayString(resolve(child.text, scope, locale)).trim(), hasInput: false };
  }
  const nested =
    child.component === "Card"
      ? [{ componentId: child.child, scope }]
      : child.component === "Row" || child.component === "Column" || child.component === "List"
        ? resolveA2uiChildren(child.children, scope)
        : [];
  const within = new Set(ancestors).add(child.id);
  const parts = nested.map((entry) =>
    buttonContent(entry.componentId, components, entry.scope, locale, within),
  );
  return {
    label: parts
      .map((part) => part.label)
      .filter(Boolean)
      .join(" "),
    hasInput: parts.some((part) => part.hasInput),
  };
}

/** What a phone sends when the user taps one of a surface's buttons. */
export function a2uiSummaryActionInput(
  surface: A2uiSurfaceSnapshot,
  action: A2uiSummaryAction,
  timestamp: string,
): A2uiSubmitActionInput | undefined {
  if (!isA2uiRecord(action.component.action)) return undefined;
  let resolved: ReturnType<typeof resolveA2uiActionEvent>;
  try {
    resolved = resolveA2uiActionEvent(action.component.action.event, action.scope);
  } catch {
    return undefined;
  }
  return {
    threadId: surface.threadId,
    surfaceKey: surface.surfaceKey,
    generation: surface.generation,
    revision: surface.revision,
    action: {
      name: resolved.name,
      sourceComponentId: action.component.id,
      timestamp,
      ...(resolved.userMessage === undefined ? {} : { userMessage: resolved.userMessage }),
      context: resolved.context,
    },
    dataModel: surface.dataModel,
    creationSource: "mobile",
  };
}
