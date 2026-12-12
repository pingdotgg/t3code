import { useAtomValue } from "@effect/atom-react";
import type {
  EnvironmentId,
  ShowUiAnswerInput,
  OrchestrationV2ProjectedTurnItem,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import { T } from "gt-react";
import { CheckIcon, MinusIcon } from "lucide-react";
import { lazy, Suspense } from "react";
import { UiDraftCard } from "./UiDraftCard";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { preventCardSelectionClick } from "~/lib/cardRegions";
import { Checkbox } from "../ui/checkbox";
import { UiRequestForm } from "./UiRequestForm";

const Composition = lazy(() => import("./UiComposition"));

type Item = Extract<OrchestrationV2TurnItem, { type: "ui_request" }>;

export default function UiRequestCard({
  environmentId,
  item,
  visibility,
}: {
  environmentId: EnvironmentId;
  item: Item;
  visibility: OrchestrationV2ProjectedTurnItem["visibility"];
}) {
  const command = serverEnvironment.answerUiRequest;
  const permitted = useAtomValue(command.permissionAtom(environmentId));
  const answer = useAtomCommand(command, { label: "answer UI request", reportFailure: false });
  const draftKey = `ui-request:v1:${JSON.stringify([environmentId, item.threadId, item.id])}`;
  const { view, result } = item;
  const response = result?.status === "submitted" ? result.answer : null;
  if (view.type === "draft")
    return (
      <UiDraftCard environmentId={environmentId} item={item} view={view} visibility={visibility} />
    );
  async function onAnswer(result: ShowUiAnswerInput["result"]) {
    const exit = await answer({
      environmentId,
      input: { threadId: item.threadId, turnItemId: item.id, result },
    });
    if (exit._tag !== "Success") throw new Error("ui.answerRequest");
  }
  return (
    <section
      data-v2-item-type={item.type}
      onClickCapture={preventCardSelectionClick}
      aria-label={view.title}
      className="flex min-w-0 flex-col gap-3 rounded-xl border border-border/60 bg-card p-4"
    >
      <header className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <h3 data-citation-region="title" className="text-base font-semibold wrap-anywhere">
          {view.title}
        </h3>
        {result && result.status !== "displayed" && (
          <span className="flex items-center gap-1 text-xs text-muted-foreground">
            {result.status === "cancelled" ? (
              <>
                <MinusIcon className="size-3.5" aria-hidden />
                <T>Cancelled</T>
              </>
            ) : (
              <>
                <CheckIcon className="size-3.5" aria-hidden />
                <T>Submitted</T>
              </>
            )}
          </span>
        )}
      </header>
      {view.type === "composition" ? (
        <Suspense fallback={<span data-card-loading="" />}>
          <Composition
            key={`${draftKey}:${result?.status ?? "pending"}:${visibility}:${permitted}`}
            draftKey={draftKey}
            view={view}
            result={result}
            readOnly={visibility !== "local" || !permitted}
            onAnswer={onAnswer}
          />
        </Suspense>
      ) : result === null ? (
        visibility !== "local" || !permitted ? (
          <>
            <ul className="list-disc space-y-1 pl-5 text-sm wrap-anywhere">
              {view.type === "plan"
                ? view.plans.map((plan) => (
                    <li key={plan.id} data-citation-region={`option:${plan.id}`}>
                      <strong>{plan.title}</strong>: {plan.detail}
                    </li>
                  ))
                : view.items.map((item) => (
                    <li key={item.id} data-citation-region={`option:${item.id}`}>
                      {item.label}
                    </li>
                  ))}
            </ul>
            <p className="text-sm text-muted-foreground">
              {visibility !== "local" ? (
                <T>Waiting for an answer in the original thread</T>
              ) : (
                <T>Read only</T>
              )}
            </p>
          </>
        ) : (
          <UiRequestForm key={draftKey} draftKey={draftKey} view={view} onAnswer={onAnswer} />
        )
      ) : response?.type === "plan" && view.type === "plan" ? (
        <div className="space-y-1 text-sm wrap-anywhere">
          <p data-citation-region={`option:${response.planId}`}>
            {view.plans.find((plan) => plan.id === response.planId)?.title}
          </p>
          {response.note && (
            <p className="whitespace-pre-wrap text-muted-foreground">{response.note}</p>
          )}
        </div>
      ) : response?.type === "checklist" && view.type === "checklist" ? (
        <ul className="space-y-1 text-sm">
          {view.items.map((option) => (
            <li
              key={option.id}
              data-citation-region={`option:${option.id}`}
              className="flex items-center gap-2 wrap-anywhere"
            >
              <Checkbox
                disabled
                checked={response.checkedIds.includes(option.id)}
                aria-label={option.label}
              />
              {option.label}
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}
