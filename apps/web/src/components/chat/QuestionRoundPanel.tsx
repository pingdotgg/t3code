import type { MessageId, ScopedThreadRef } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { CheckIcon, ChevronDownIcon, MinusIcon } from "lucide-react";
import { useState } from "react";

import { cn } from "~/lib/utils";
import { markdownProseDirection, textDirection } from "~/textDirection";
import ChatMarkdown from "../ChatMarkdown";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { Radio, RadioGroup } from "../ui/radio-group";
import { Textarea } from "../ui/textarea";
import { ComposerBanner } from "./ComposerBanner";
import { formatRoundAnswers, toList, type RoundAnswer, type RoundQuestion } from "./questionRound";
import { EMPTY_ROUND_PROGRESS, useQuestionRoundStore } from "./questionRoundStore";

/** Answers a round of prose questions one by one, then sends them as one message. */
export function QuestionRoundPanel({
  messageId,
  questions,
  cwd,
  threadRef,
  disabled,
  onSend,
}: {
  readonly messageId: MessageId;
  readonly questions: ReadonlyArray<RoundQuestion>;
  readonly cwd: string | undefined;
  readonly threadRef: ScopedThreadRef;
  readonly disabled: boolean;
  /** Resolves to false when the message could not be sent. */
  readonly onSend: (text: string) => Promise<boolean>;
}) {
  const gt = useGT();
  const progress = useQuestionRoundStore(
    (state) => state.byMessageId[messageId] ?? EMPTY_ROUND_PROGRESS,
  );
  const update = useQuestionRoundStore((state) => state.update);
  const [expanded, setExpanded] = useState(true);
  const [sending, setSending] = useState(false);
  const { index, answers, picks, drafts } = progress;
  const question = questions[index];
  if (!question) return null;

  const answer = answers[question.label];
  // "Other" is picked like an option: its index is the one after the last option.
  const picksOf = ({ label, recommended }: RoundQuestion) => picks[label] ?? recommended;
  const draftKey = (of: RoundQuestion) => `${of.label}:${picksOf(of).join()}`;
  // Questions can be answered in any order; one with an open edit is not answered yet.
  const settled = questions.filter((of) => answers[of.label] && drafts[draftKey(of)] === undefined);
  const open = (of: RoundQuestion) => update(messageId, { index: questions.indexOf(of) });
  // The other open questions, starting after this one; the footer shows the first few.
  const rest = [...questions.slice(index + 1), ...questions.slice(0, index)].filter(
    (of) => !settled.includes(of),
  );
  const next = rest.slice(0, 3);
  const statusIcon = (of: RoundQuestion) =>
    answers[of.label]?.kind === "skip" ? (
      <MinusIcon aria-label={gt`Skipped`} />
    ) : (
      <CheckIcon aria-label={gt`Answered`} className="text-success-beside-primary" />
    );
  const picked = picksOf(question);
  const multiple = progress.multiple[question.label] ?? question.recommended.length > 1;
  const other = question.options.length;
  const writesOwn = other > 0 && picked.includes(other);
  const own = writesOwn ? (progress.own[question.label] ?? "") : "";
  const options = question.options.filter((_, position) => picked.includes(position));
  const asRecommended = picked.join() === question.recommended.join();
  const incomplete = !asRecommended && (writesOwn ? !own.trim() : options.length === 0);
  const draft = drafts[draftKey(question)];
  const setDraft = (text: string) =>
    update(messageId, { drafts: { ...drafts, [draftKey(question)]: text } });
  const otherDrafts = { ...drafts, [draftKey(question)]: undefined };
  const cancelDraft = () => update(messageId, { drafts: otherDrafts });
  const edited = answer?.kind === "edit";
  const suggestion = asRecommended
    ? question.recommendation
    : options.length === 1
      ? options[0]!.text
      : toList(options.map(({ text }) => text));
  const asSuggested: RoundAnswer = asRecommended
    ? { kind: "accept" }
    : { kind: "pick", options, own };
  const shownAnswer = edited ? answer.text : suggestion;
  const locked = disabled || sending;

  const pick = (next: ReadonlyArray<number>) => {
    // The saved answer was for the other options, so the question is open again.
    update(messageId, {
      picks: { ...picks, [question.label]: next.toSorted((a, b) => a - b) },
      answers: { ...answers, [question.label]: undefined },
      drafts: edited ? { ...drafts, [draftKey(question)]: answer.text } : drafts,
    });
  };
  const toggle = (position: number) =>
    pick(
      picked.includes(position)
        ? picked.filter((other) => other !== position)
        : [...picked, position],
    );
  const toggleMultiple = () => {
    if (multiple && picked.length !== 1) pick([picked[0] ?? question.recommended[0] ?? 0]);
    update(messageId, { multiple: { ...progress.multiple, [question.label]: !multiple } });
  };
  const setOwn = (text: string) =>
    update(messageId, {
      own: { ...progress.own, [question.label]: text },
      answers: { ...answers, [question.label]: undefined },
    });

  const choose = async (next: RoundAnswer) => {
    if (locked || (incomplete && next.kind !== "skip")) return;
    const nextAnswers = { ...answers, [question.label]: next };
    const nextOpen = rest[0];
    update(messageId, {
      answers: nextAnswers,
      drafts: otherDrafts,
      index: nextOpen ? questions.indexOf(nextOpen) : index,
    });
    if (nextOpen) return;
    setSending(true);
    // Once sent, the card stays locked until the new message takes it away.
    if (!(await onSend(formatRoundAnswers(questions, nextAnswers)))) setSending(false);
  };
  const saveDraft = () => {
    // An emptied field shows the suggestion as its placeholder, so that is what it saves.
    void choose(draft?.trim() ? { kind: "edit", text: draft } : asSuggested);
  };
  const submitShown = () => void choose(edited ? answer : asSuggested);
  const dismiss = () => update(messageId, { dismissed: true });

  const control = (position: number) =>
    multiple ? (
      <Checkbox
        variant="contrast"
        className="mt-0.5"
        checked={picked.includes(position)}
        disabled={locked}
        onCheckedChange={() => toggle(position)}
      />
    ) : (
      <Radio value={position} className="mt-0.5" />
    );

  // Same states as a sidebar row: the picked one keeps its fill, and hover is a weaker one.
  const rowClass = (position: number) =>
    cn(
      "flex items-start gap-2.5 rounded-md px-2 py-1.5 text-foreground text-sm leading-5",
      locked ? "cursor-not-allowed opacity-50" : "cursor-pointer",
      picked.includes(position) ? "bg-foreground/[0.08]" : !locked && "hover:bg-foreground/[0.05]",
    );
  // The fill reaches past the text column, so the controls stay aligned with the prose.
  const optionRows = (
    <div className="-mx-2 space-y-0.5">
      {question.options.map(({ marker, text }, position) => (
        <label key={marker} className={rowClass(position)}>
          {control(position)}
          {question.showMarkers ? (
            <span className="shrink-0 text-secondary-label text-sm leading-5">{marker}.</span>
          ) : null}
          <span className="min-w-0">
            <ChatMarkdown
              text={text}
              cwd={cwd}
              threadRef={threadRef}
              lineBreaks
              className="leading-5"
            />
          </span>
          {question.recommended.includes(position) ? (
            <span className="flex h-5 shrink-0 items-center">
              <Badge size="sm" variant="info">{gt`Recommended`}</Badge>
            </span>
          ) : null}
        </label>
      ))}
      <div className="relative">
        <label className={rowClass(other)}>
          {control(other)}
          <T context="option: the user writes their own answer">Other</T>
        </label>
        <div className="absolute inset-y-0 end-0 flex items-center">
          <Button
            type="button"
            size="xs"
            variant="ghost-muted"
            disabled={locked}
            onClick={toggleMultiple}
          >
            {multiple ? <T>Pick only one</T> : <T>Pick several</T>}
          </Button>
        </div>
      </div>
    </div>
  );

  return (
    <ComposerBanner.Attachment>
      <ComposerBanner.Root data-chat-composer-top-drawer="true" variant="info">
        <Collapsible
          dir={markdownProseDirection(`${question.title} ${question.body}`)}
          open={expanded}
          onOpenChange={setExpanded}
        >
          <CollapsibleTrigger
            render={<ComposerBanner.Row render={<button type="button" />} />}
            title={expanded ? gt`Hide the question` : gt`Show the question`}
            className="px-4 py-1.5"
          >
            <ComposerBanner.Content className="gap-1.5">
              <span aria-hidden className="text-sm">
                ❓
              </span>
              <span
                className="min-w-0 text-start font-medium text-foreground text-sm wrap-anywhere"
                dir={textDirection(question.title)}
              >
                {question.label} - {question.title}
              </span>
            </ComposerBanner.Content>
            <ComposerBanner.Actions className="gap-0">
              {expanded ? null : (
                <ComposerBanner.Count>
                  {index + 1}/{questions.length}
                </ComposerBanner.Count>
              )}
              <ComposerBanner.ToggleIcon expanded={expanded} />
              <ComposerBanner.Dismiss
                render={<span role="button" tabIndex={0} />}
                aria-label={gt`Hide the questions and answer in the chat`}
                title={gt`Hide the questions and answer in the chat`}
                disabled={sending}
                onClick={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                  dismiss();
                }}
                onKeyDown={(event) => {
                  if (event.key !== "Enter" && event.key !== " ") return;
                  event.preventDefault();
                  event.stopPropagation();
                  dismiss();
                }}
              />
            </ComposerBanner.Actions>
          </CollapsibleTrigger>
          <CollapsiblePanel>
            <ComposerBanner.Scroll>
              <ComposerBanner.Body className="ps-6 pe-6 pb-1 text-start wrap-anywhere sm:ps-5.5 sm:pe-5.5">
                {question.body ? (
                  <ChatMarkdown
                    text={question.body}
                    cwd={cwd}
                    threadRef={threadRef}
                    lineBreaks
                    className="mb-1.5 text-foreground/80"
                  />
                ) : null}
                {other > 0 ? (
                  multiple ? (
                    <div role="group" aria-label={question.title} className="mb-2">
                      {optionRows}
                    </div>
                  ) : (
                    <RadioGroup
                      aria-label={question.title}
                      className="mb-2"
                      value={picked[0]}
                      disabled={locked}
                      onValueChange={(position) => pick([position])}
                    >
                      {optionRows}
                    </RadioGroup>
                  )
                ) : null}
                <p className="mb-1 text-secondary-label text-xs">
                  {draft !== undefined || edited || !asRecommended ? (
                    <T>Your answer</T>
                  ) : (
                    <T>Recommended answer</T>
                  )}
                </p>
                {writesOwn ? (
                  <Textarea
                    key="own"
                    autoFocus
                    rows={1}
                    aria-label={gt`Your answer`}
                    placeholder={
                      options.length > 0
                        ? gt`Add to the options you picked`
                        : gt`Write your own answer`
                    }
                    value={own}
                    disabled={locked}
                    onChange={(event) => setOwn(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.nativeEvent.isComposing) return;
                      if (event.key !== "Enter" || !(event.metaKey || event.ctrlKey)) return;
                      event.preventDefault();
                      event.stopPropagation();
                      submitShown();
                    }}
                  />
                ) : draft === undefined ? (
                  // Same box as the textarea below, so Edit changes the text in place.
                  <div className="rounded-lg bg-muted px-3 py-1.5">
                    <ChatMarkdown
                      text={incomplete ? gt`Pick at least one option.` : shownAnswer}
                      cwd={cwd}
                      threadRef={threadRef}
                      lineBreaks
                      className="leading-5"
                    />
                  </div>
                ) : (
                  <Textarea
                    key="draft"
                    autoFocus
                    rows={1}
                    aria-label={gt`Your answer`}
                    placeholder={suggestion}
                    value={draft}
                    disabled={locked}
                    onChange={(event) => setDraft(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.nativeEvent.isComposing) return;
                      if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                        event.preventDefault();
                        event.stopPropagation();
                        saveDraft();
                      } else if (event.key === "Escape") {
                        event.preventDefault();
                        event.stopPropagation();
                        cancelDraft();
                      }
                    }}
                  />
                )}
              </ComposerBanner.Body>
            </ComposerBanner.Scroll>
            <div className="flex flex-wrap items-center justify-between gap-1.5 px-6 pt-2 pb-2.5 sm:px-5.5">
              {questions.length > 1 ? (
                <div className="flex min-w-0 items-center gap-0.5">
                  <Menu>
                    <MenuTrigger
                      disabled={sending}
                      render={
                        <Button
                          type="button"
                          size="xs"
                          variant="ghost-muted"
                          aria-label={gt`All questions`}
                          title={gt`All questions`}
                        />
                      }
                    >
                      <span className="sm:hidden">{question.label}</span>
                      <CheckIcon className="text-success-beside-primary max-sm:hidden" />
                      <span className="max-sm:hidden">
                        {settled.length}/{questions.length}
                      </span>
                      <ChevronDownIcon />
                    </MenuTrigger>
                    <MenuPopup align="start" side="top" className="max-h-72 max-w-sm">
                      {questions.map((of) => (
                        <MenuItem key={of.label} onClick={() => open(of)}>
                          <span className="flex size-4 shrink-0 items-center">
                            {settled.includes(of) ? statusIcon(of) : null}
                          </span>
                          <QuestionMenuLabel question={of} current={of === question} />
                        </MenuItem>
                      ))}
                    </MenuPopup>
                  </Menu>
                  {[question, ...next].map((of) => (
                    <Button
                      key={of.label}
                      type="button"
                      size="xs"
                      variant={of === question ? "secondary" : "ghost-muted"}
                      className="max-sm:hidden"
                      aria-current={of === question ? "step" : undefined}
                      aria-label={`${of.label}. ${of.title}`}
                      title={of.title}
                      disabled={sending}
                      onClick={() => open(of)}
                    >
                      {of.label}
                    </Button>
                  ))}
                </div>
              ) : null}
              <div className="ms-auto flex items-center gap-1.5">
                {draft === undefined ? (
                  <>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost-muted"
                      disabled={locked}
                      onClick={() => void choose({ kind: "skip" })}
                    >
                      <T context="button: leave this question for later">Skip</T>
                    </Button>
                    {writesOwn ? null : (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        disabled={locked || incomplete}
                        onClick={() => setDraft(shownAnswer)}
                      >
                        <T context="button: change the recommended answer">Edit</T>
                      </Button>
                    )}
                    <Button
                      type="button"
                      size="sm"
                      disabled={locked || incomplete}
                      onClick={submitShown}
                    >
                      {edited || !asRecommended ? (
                        <T>Use this answer</T>
                      ) : (
                        <T context="button: go with the recommended answer">Accept</T>
                      )}
                    </Button>
                  </>
                ) : (
                  <>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost-muted"
                      disabled={locked}
                      onClick={cancelDraft}
                    >
                      <T>Cancel</T>
                    </Button>
                    <Button type="button" size="sm" disabled={locked} onClick={saveDraft}>
                      <T>Use this answer</T>
                    </Button>
                  </>
                )}
              </div>
            </div>
          </CollapsiblePanel>
        </Collapsible>
      </ComposerBanner.Root>
    </ComposerBanner.Attachment>
  );
}

function QuestionMenuLabel({
  question,
  current,
}: {
  readonly question: RoundQuestion;
  readonly current: boolean;
}) {
  return (
    <>
      <span className="shrink-0 text-secondary-label">{question.label}</span>
      <span
        // Opening the menu scrolls the current question into view.
        ref={current ? (element) => element?.scrollIntoView({ block: "nearest" }) : undefined}
        aria-current={current ? "step" : undefined}
        className={cn("min-w-0 truncate", current && "font-semibold")}
        dir={textDirection(question.title)}
      >
        {question.title}
      </span>
    </>
  );
}
