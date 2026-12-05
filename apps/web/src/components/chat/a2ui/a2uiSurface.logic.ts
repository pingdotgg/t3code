import type { A2uiSurfaceSnapshot } from "@t3tools/contracts";
import {
  evaluateA2ui,
  evaluateA2uiChecks,
  type A2uiCheckFailure,
  type A2uiScope,
} from "@t3tools/shared/a2ui/expressions";
import type { A2uiComponent, A2uiDataModel } from "@t3tools/shared/a2ui/protocol";
import { isA2uiRecord } from "@t3tools/shared/a2ui/protocol";

/** Media and links from an agent load only over these schemes. */
export function safeA2uiMediaUrl(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:" ? url.href : undefined;
  } catch {
    return undefined;
  }
}

export function safeA2uiImageUrl(value: unknown): string | undefined {
  if (
    typeof value === "string" &&
    /^data:image\/(png|jpe?g|gif|webp);base64,[A-Za-z0-9+/=]+$/.test(value)
  ) {
    return value;
  }
  return safeA2uiMediaUrl(value);
}

export function safeA2uiLinkUrl(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  try {
    const url = new URL(value);
    return ["https:", "http:", "mailto:"].includes(url.protocol) ? url.href : undefined;
  } catch {
    return undefined;
  }
}

// Path data only: no markup can ride in a `d` attribute that passes this.
const SVG_PATH = /^[MmLlHhVvCcSsQqTtAaZz0-9eE.,+\-\s]{1,4096}$/;
export const safeA2uiSvgPath = (value: unknown): string | undefined =>
  typeof value === "string" && SVG_PATH.test(value) ? value : undefined;

/** Evaluates a dynamic property; a binding that cannot resolve renders as empty. */
export function resolveA2uiValue(value: unknown, scope: A2uiScope, locale?: string): unknown {
  try {
    return evaluateA2ui(value, scope, { locale });
  } catch {
    return undefined;
  }
}

export function a2uiChecks(
  component: A2uiComponent,
  scope: A2uiScope,
  locale?: string,
): ReadonlyArray<A2uiCheckFailure> {
  return evaluateA2uiChecks(component["@checks"], scope, { locale }).filter(
    (failure) => failure.severity === "error",
  );
}

/** The absolute pointer an input writes, or undefined when its value is not a binding. */
export function a2uiBoundPath(value: unknown): string | undefined {
  return isA2uiRecord(value) && typeof value["@path"] === "string" ? value["@path"] : undefined;
}

export function a2uiDateInputType(component: A2uiComponent): "date" | "time" | "datetime-local" {
  const date = component.enableDate === true;
  const time = component.enableTime === true;
  if (date && !time) return "date";
  if (time && !date) return "time";
  return "datetime-local";
}

/** Local edits survive until the agent changes the surface, whose data then wins. */
export function a2uiLocalModel(
  held: { readonly revision: number; readonly dataModel: A2uiDataModel } | null,
  surface: Pick<A2uiSurfaceSnapshot, "revision" | "dataModel" | "status" | "submission">,
): A2uiDataModel {
  if (surface.status === "submitted") {
    return (surface.submission?.dataModel ?? surface.dataModel) as A2uiDataModel;
  }
  if (held === null || held.revision !== surface.revision) {
    return surface.dataModel as A2uiDataModel;
  }
  return held.dataModel;
}
