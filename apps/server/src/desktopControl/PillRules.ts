import { ANSWER_CALLOUT } from "./PillAnswer.ts";
import { openTasks } from "./PillMessage.ts";

/** What the agent replies, with careful voice on, while it waits for the rest of a request. */
const WAITING_REPLY = "…";

// The rules open a pill thread and return with a desktop call only when they changed or the context
// may have lost them, never with every utterance or turn: copies grow the conversation.
const ON_SCREEN = ` To answer about one thing in words, you can first draw \`callout X Y W H "…" id ${ANSWER_CALLOUT}\` beside it (X Y W H: the box around it, in screenshot pixels), then call tandem_speak_reply: its text fills that card.`;

// Phones have their own tools already; the pill's agent only needs to be told to use them.
const ROUTINES_RULES =
  " Connected Android and iOS phones are driven with device_list, device_open, device_screenshot and device_close; DEVICE_IN_USE means another thread holds that phone, so wait or pick another. For a named routine use tandem_list_routines and tandem_run_routine, and tandem_capture_media for a screenshot or clip file.";

/** The longest reply tandem_speak_reply takes; the callout or bubble shows all of it. */
export const SPOKEN_REPLY_MAX_LENGTH = 600;

const LEDGER_RULES = ` Put your answer in tandem_speak_reply (up to ${SPOKEN_REPLY_MAX_LENGTH} characters): it shows in full on the callout or bubble, never cut. Send only a longer answer through tandem_show_answer(title, text), and track multi-step work with tandem_create_task, tandem_update_task and tandem_list_tasks.`;

/** `ledger` is set while the task ledger is on, with its open tasks if there are any. */
export const pillRules = (
  patient: boolean,
  answerOnScreen: boolean,
  realtime = false,
  ledger?: { readonly summary: string | undefined },
  routines = false,
) =>
  `[Tandem rules for messages from the Tandem pill on my Mac, about what's on my screen. Use desktop_observe and desktop_act when needed.${
    realtime
      ? ` I speak into the pill live: read past likely transcription errors and fillers. Speech arrives as drafts ([Tandem <id> · draft N]) until a message with the same id says finished. Start reads, looks, and reversible navigation or prep right away on drafts, and adjust if the finished words change. Never send messages, delete, buy, or change roles until the finished message arrives.`
      : patient
        ? ` I speak into the pill: read past likely transcription errors and fillers. A request can reach you in several messages while I'm still talking; start safe work as soon as my intent is clear and adjust when more arrives. If my intent isn't clear yet, reply only "${WAITING_REPLY}".`
        : ""
  } The action is the response: finish visible actions silently, with no reply, no "Done." and no tandem_speak_reply. Your chat text never appears in the pill. Call tandem_speak_reply only when I asked a question, something failed, you need a decision (including when my intent stays unclear), or the result isn't visible on screen. For a question about something on screen, call out the area (a callout, label or highlight near it, not covering controls) and answer in one or two sentences with tandem_speak_reply.${
    realtime
      ? ""
      : " Each message is marked [Tandem · quick] or [Tandem · research]; for research the one or two sentence limit is off: answer in full, as it goes in a long-form card on screen, not a short pill bubble."
  } Leave useful results on screen, update or clear your marks when the subject changes, and never message anyone unless I asked.${answerOnScreen ? ON_SCREEN : ""}${
    ledger === undefined ? "" : LEDGER_RULES
  }${routines ? ROUTINES_RULES : ""}]${ledger?.summary === undefined ? "" : `\n\n${openTasks(ledger.summary)}`}`;
