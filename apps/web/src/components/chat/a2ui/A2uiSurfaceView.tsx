import type { EnvironmentId, ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  evaluateA2ui,
  resolveA2uiActionEvent,
  rootA2uiScope,
  type A2uiScope,
} from "@t3tools/shared/a2ui/expressions";
import {
  isA2uiRecord,
  type A2uiComponent,
  type A2uiDataModel,
} from "@t3tools/shared/a2ui/protocol";
import type { A2uiSurfaceReference } from "@t3tools/shared/a2ui/reference";
import { parseJsonPointer, setAtPointer, setOwn } from "@t3tools/shared/a2ui/surface";
import { a2uiSurfaceFitsBudget } from "@t3tools/shared/a2ui/tree";
import { T, useGT, useLocale } from "gt-react";
import { CheckIcon, HourglassIcon, LayoutPanelTopIcon } from "lucide-react";
import { useId, useRef, useState } from "react";

import { useOpenLink } from "~/browser/useOpenLink";
import { toastManager } from "~/components/ui/toast";
import { a2uiEnvironment } from "~/state/a2ui";
import { useEnvironmentQuery } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";

import { A2uiNode, A2uiRenderCtx } from "./A2uiComponents";
import { a2uiLocalModel, safeA2uiLinkUrl } from "./a2uiSurface.logic";

const ROOT_PATH: ReadonlyArray<string> = [];

function Shell({
  children,
  label,
}: {
  readonly children: React.ReactNode;
  readonly label: string;
}) {
  return (
    <section aria-label={label} className="flex min-w-0 flex-col gap-3 rounded-xl border p-3">
      {children}
    </section>
  );
}

function Notice({ children }: { readonly children: React.ReactNode }) {
  return (
    <div className="flex items-center gap-2 rounded-xl border border-dashed px-3 py-2 text-muted-foreground text-sm">
      <LayoutPanelTopIcon className="size-4 shrink-0" aria-hidden="true" />
      {children}
    </div>
  );
}

/**
 * An agent's A2UI surface in the thread. Inputs edit a local copy of the data model; an action
 * sends it to the server, where the first one wins for every client.
 */
export function A2uiSurfaceView(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly reference: A2uiSurfaceReference;
  /** False where this client cannot answer, such as a fork showing its source's surface. */
  readonly interactive: boolean;
  readonly threadRef: ScopedThreadRef | null;
}) {
  const gt = useGT();
  const locale = useLocale();
  const idPrefix = useId();
  const query = useEnvironmentQuery(
    a2uiEnvironment.surface({
      environmentId: props.environmentId,
      input: { threadId: props.threadId, surfaceKey: props.reference.surfaceKey },
    }),
  );
  const submit = useAtomCommand(a2uiEnvironment.submitAction, { reportFailure: false });
  const openLink = useOpenLink(props.threadRef);
  const [held, setHeld] = useState<{
    readonly revision: number;
    readonly dataModel: A2uiDataModel;
  } | null>(null);
  const [sending, setSending] = useState(false);
  const fieldsRef = useRef<HTMLDivElement>(null);

  const surface = query.data?.surface;
  if (surface === undefined) {
    return query.error === null ? null : <Notice>{gt`This form could not be loaded.`}</Notice>;
  }
  // A running call may name a surface that never applied.
  if (surface === null && props.reference.pending === true) return null;

  if (
    surface === null ||
    (props.reference.pending !== true && surface.generation !== props.reference.generation)
  ) {
    return (
      <Notice>
        {surface === null ? gt`The agent removed this form.` : gt`The agent replaced this form.`}
      </Notice>
    );
  }

  const dataModel = a2uiLocalModel(held, surface);
  const components: Record<string, A2uiComponent> = {};
  for (const component of surface.components) {
    if (typeof component.id === "string" && typeof component.component === "string") {
      setOwn(components, component.id, component as A2uiComponent);
    }
  }
  if (!a2uiSurfaceFitsBudget(components, rootA2uiScope(surface.dataModel as A2uiDataModel))) {
    return <Notice>{gt`This form is too large to show.`}</Notice>;
  }
  const readOnly = !props.interactive || surface.status !== "open" || sending;

  const runAction = async (component: A2uiComponent, scope: A2uiScope) => {
    const action = isA2uiRecord(component.action) ? component.action : undefined;
    if (action === undefined || readOnly) return;
    if (isA2uiRecord(action.functionCall)) {
      let effect: unknown;
      try {
        effect = evaluateA2ui(action.functionCall, scope, { locale, userActivated: true });
      } catch {
        return;
      }
      const url =
        isA2uiRecord(effect) && effect.type === "openUrl" ? safeA2uiLinkUrl(effect.url) : undefined;
      if (url !== undefined) void openLink(url).catch(() => undefined);
      return;
    }
    // A date's min and max are native constraints; an answer waits until every date is in range.
    const outOfRange = Array.from(fieldsRef.current?.querySelectorAll("input") ?? []).find(
      (input) => input.validity.rangeUnderflow || input.validity.rangeOverflow,
    );
    if (outOfRange !== undefined) {
      outOfRange.reportValidity();
      return;
    }
    let resolved: ReturnType<typeof resolveA2uiActionEvent>;
    try {
      resolved = resolveA2uiActionEvent(action.event, scope, { locale });
    } catch {
      return;
    }
    setSending(true);
    const result = await submit({
      environmentId: props.environmentId,
      input: {
        threadId: props.threadId,
        surfaceKey: surface.surfaceKey,
        generation: surface.generation,
        revision: surface.revision,
        action: {
          name: resolved.name,
          sourceComponentId: component.id,
          timestamp: new Date().toISOString(),
          ...(resolved.userMessage === undefined ? {} : { userMessage: resolved.userMessage }),
          context: resolved.context,
        },
        dataModel,
        creationSource: "web",
      },
    });
    setSending(false);
    if (result._tag !== "Success") {
      const failure = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt`Could not send your answer`,
        description: failure instanceof Error ? failure.message : undefined,
      });
      return;
    }
    if (result.value.outcome === "stale") {
      toastManager.add({
        type: "warning",
        title: gt`The agent changed this form`,
        description: gt`Check it and send again.`,
      });
    } else if (result.value.outcome === "already_submitted") {
      toastManager.add({ type: "info", title: gt`This form was already answered` });
    }
  };

  const status =
    surface.status === "submitted" ? (
      <p className="flex items-center gap-1.5 text-muted-foreground text-xs">
        <CheckIcon className="size-3.5" aria-hidden="true" />
        {surface.submission?.delivery === "tool_result" ? (
          <T>Answer sent to the agent.</T>
        ) : (
          <T>Answer sent as your next message.</T>
        )}
      </p>
    ) : surface.waiting && props.interactive ? (
      <p className="flex items-center gap-1.5 text-muted-foreground text-xs" aria-live="polite">
        <HourglassIcon className="size-3.5" aria-hidden="true" />
        <T>The agent is waiting for your answer.</T>
      </p>
    ) : !props.interactive && surface.status === "open" ? (
      <p className="text-muted-foreground text-xs">
        <T>Answer this form in the thread that shows it.</T>
      </p>
    ) : null;

  return (
    <Shell label={gt`Interactive form from the agent`}>
      <A2uiRenderCtx
        value={{
          components,
          dataModel,
          serverDataModel: surface.dataModel as A2uiDataModel,
          readOnly,
          locale,
          idPrefix,
          setValue: (pointer, value) => {
            let next: A2uiDataModel;
            try {
              next = setAtPointer(dataModel, parseJsonPointer(pointer) ?? ROOT_PATH, value);
            } catch {
              // A binding past the data path limits cannot hold input.
              return;
            }
            setHeld({ revision: surface.revision, dataModel: next });
          },
          onAction: (component, scope) => void runAction(component, scope),
        }}
      >
        <div ref={fieldsRef} className="contents">
          <A2uiNode
            componentId="root"
            scope={rootA2uiScope(dataModel)}
            depth={0}
            ancestors={ROOT_PATH}
          />
        </div>
      </A2uiRenderCtx>
      {status}
    </Shell>
  );
}

/** Where no environment answers, such as a guest link: say what is there without loading it. */
export function A2uiSurfacePlaceholder() {
  return (
    <Notice>
      <T>An interactive form. Open this thread in T3 Code to see it.</T>
    </Notice>
  );
}
