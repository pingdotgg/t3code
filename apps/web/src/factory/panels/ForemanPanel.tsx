import { T, useGT, useMessages, Var } from "gt-react";
import { useId, useState, type FormEvent } from "react";
import type { ReactNode } from "react";

import { Button } from "../../components/ui/button";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../../components/ui/select";
import { Switch } from "../../components/ui/switch";
import { Textarea } from "../../components/ui/textarea";
import { formatRelativeTimeLabel } from "../../timestampFormat";
import { useForemanSendAction } from "../actions";
import { Section } from "../almanac/Section";
import type { FactoryStatus } from "../types";
import type { PanelProps } from "./types";

const storageKey = (project: string) =>
  `infinitearch.factory.foreman.${encodeURIComponent(project)}`;

const readStoredChoice = (project: string) => {
  try {
    return localStorage.getItem(storageKey(project));
  } catch {
    return null;
  }
};

const saveStoredChoice = (project: string, agentKey: string) => {
  try {
    localStorage.setItem(storageKey(project), agentKey);
  } catch {
    // The in-memory choice still works for this page when browser storage is unavailable.
  }
};

function ForemanEntry({
  status,
  project,
  now,
  action,
}: {
  readonly status: FactoryStatus;
  readonly project: FactoryStatus["projects"][number];
  readonly now: number;
  readonly action: ReturnType<typeof useForemanSendAction>;
}) {
  const m = useMessages();
  const gt = useGT();
  const labelId = useId();
  const projectHeadingId = useId();
  const [storedChoice, setStoredChoice] = useState(() => readStoredChoice(project.key));
  const chats = status.agents
    .filter((agent) => agent.kind === "chat" && agent.project === project.key)
    .toSorted((a, b) => b.updatedAt - a.updatedAt);
  const storedChat = chats.find((agent) => agent.key === storedChoice);
  const contractChoice = status.foremen?.find(
    (foreman) => foreman.project === project.key,
  )?.agentKey;
  const defaultChat = chats.find((agent) => agent.key === contractChoice);
  const selected = storedChoice === null ? defaultChat : storedChat;
  const chooseChat = (agentKey: string | null) => {
    const next = agentKey ?? "";
    setStoredChoice(next);
    saveStoredChoice(project.key, next);
  };

  return (
    <article className="min-w-0 border-t border-arch-forest/25 pt-4">
      <h3 id={projectHeadingId} className="font-arch-display text-2xl font-semibold text-balance">
        <span translate="no">{project.name}</span>
      </h3>
      <div className="mt-3 grid gap-5 sm:grid-cols-2 sm:gap-8">
        <div className="min-w-0">
          <span id={labelId} className="arch-label text-xs font-medium text-arch-gold">
            <T>Foreman chat</T>
          </span>
          <Select
            value={selected?.key ?? ""}
            disabled={!status.sources.agents.ok || chats.length === 0}
            onValueChange={chooseChat}
          >
            <SelectTrigger
              aria-labelledby={`${labelId} ${projectHeadingId}`}
              className="mt-1 min-h-11"
            >
              <SelectValue>{selected?.title ?? gt`Choose a chat`}</SelectValue>
            </SelectTrigger>
            <SelectPopup alignItemWithTrigger={false}>
              {chats.map((chat) => (
                <SelectItem key={chat.key} value={chat.key}>
                  {chat.title}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
          {!status.sources.agents.ok ? (
            <p className="mt-2 text-sm text-arch-forest/75">
              <T>Chat information could not be read.</T>
            </p>
          ) : chats.length === 0 ? (
            <p className="mt-2 text-sm text-arch-forest/75">
              <T>Not collected yet</T>
            </p>
          ) : null}
          {selected === undefined ? (
            <p className="mt-4 text-sm text-arch-forest/75">
              <T>Not collected yet</T>
            </p>
          ) : (
            <div className="mt-4 border-l-2 border-arch-gold pl-3">
              <p className="arch-label text-xs font-medium text-arch-gold">
                <T>Latest reply</T>
              </p>
              {selected.lastAssistantMessage === null ? (
                <p className="mt-1 text-sm text-arch-forest/75">
                  <T>Not collected yet</T>
                </p>
              ) : (
                <p className="mt-1 wrap-break-word text-sm">{selected.lastAssistantMessage}</p>
              )}
              <p className="mt-2 text-xs text-arch-forest/75">
                <time dateTime={new Date(selected.updatedAt).toISOString()}>
                  {formatRelativeTimeLabel(new Date(selected.updatedAt).toISOString(), now, m)}
                </time>
              </p>
            </div>
          )}
        </div>

        <div className="min-w-0">
          <p className="arch-label text-xs font-medium text-arch-gold">
            <T>State</T>
          </p>
          <p className="mt-1 inline-flex min-h-8 items-center border border-arch-gold px-2 text-sm">
            {selected === undefined ? (
              <T>Not collected yet</T>
            ) : selected.state === "working" ? (
              <T>Working</T>
            ) : selected.state === "waiting" || selected.state === "blocked" ? (
              <T>Waiting</T>
            ) : selected.state === "done" ? (
              <T>Done</T>
            ) : (
              <T>Not collected yet</T>
            )}
          </p>
          <div className="mt-4 flex flex-wrap gap-2">
            <DestinationButton label={<T>Open in Orca</T>} />
            <DestinationButton label={<T>Open as thread</T>} />
          </div>
          <p className="mt-2 text-xs text-arch-forest/75">
            <T>A safe destination is not collected yet.</T>
          </p>
        </div>
      </div>
      <MessageComposer
        project={project.key}
        canSend={selected !== undefined}
        available={action.available}
        pending={action.pending}
        run={action.run}
      />
    </article>
  );
}

function DestinationButton({ label }: { readonly label: ReactNode }) {
  return (
    <Button type="button" variant="outline" size="sm-touch" disabled>
      {label}
    </Button>
  );
}

function MessageComposer({
  project,
  canSend,
  available,
  pending,
  run,
}: {
  readonly project: string;
  readonly canSend: boolean;
  readonly available: boolean;
  readonly pending: boolean;
  readonly run: ReturnType<typeof useForemanSendAction>["run"];
}) {
  const gt = useGT();
  const [text, setText] = useState("");
  const [steer, setSteer] = useState(false);
  const [sending, setSending] = useState(false);
  const [feedback, setFeedback] = useState<"sent" | "failed" | null>(null);
  const textId = useId();
  const steerId = useId();
  const steerLabelId = useId();
  const send = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const message = text.trim();
    if (!available || pending || sending || !canSend || message === "") return;
    setSending(true);
    const result = await run({ project, text: message, ...(steer ? { steer: true } : {}) }).catch(
      () => ({ ok: false as const, reason: "failed" as const }),
    );
    setSending(false);
    if (result.ok) {
      setText("");
      setFeedback("sent");
    } else {
      setFeedback("failed");
    }
  };

  return (
    <form
      className="mt-5 border-t border-arch-forest/25 pt-4"
      onSubmit={(event) => void send(event)}
    >
      <label
        id={textId}
        htmlFor={`${textId}-input`}
        className="arch-label text-xs font-medium text-arch-gold"
      >
        <T>Message the Foreman</T>
      </label>
      <Textarea
        id={`${textId}-input`}
        aria-labelledby={textId}
        name="message"
        autoComplete="off"
        className="mt-2"
        value={text}
        onChange={(event) => {
          setText(event.currentTarget.value);
          setFeedback(null);
        }}
        placeholder={gt`Write a message…`}
      />
      <div className="mt-2 flex min-h-11 items-center gap-3">
        <Switch
          id={steerId}
          aria-labelledby={steerLabelId}
          checked={steer}
          onCheckedChange={setSteer}
        />
        <label id={steerLabelId} htmlFor={steerId} className="min-h-11 cursor-pointer py-2 text-sm">
          <T>Steer the running turn</T>
        </label>
        <Button
          type="submit"
          variant="outline"
          size="sm-touch"
          disabled={!available || pending || sending || !canSend || text.trim() === ""}
        >
          {pending || sending ? <T>Sending…</T> : <T>Send message</T>}
        </Button>
      </div>
      {!available ? (
        <p className="mt-1 text-sm text-arch-forest/75">
          <T>Message delivery is not collected yet.</T>
        </p>
      ) : feedback === "failed" ? (
        <p role="status" className="mt-1 text-sm text-arch-gold">
          <T>The message could not be sent. Try again.</T>
        </p>
      ) : feedback === "sent" ? (
        <p role="status" className="mt-1 text-sm">
          <T>Message sent.</T>
        </p>
      ) : null}
    </form>
  );
}

export function ForemanPanel({ status, now }: PanelProps) {
  const action = useForemanSendAction();
  return (
    <Section id="foreman" label={<T>Foreman</T>}>
      {status.projects.length === 0 ? (
        <div className="mt-4">
          <p className="text-sm text-arch-forest/75">
            <T>No projects are listed yet.</T>
          </p>
          <MessageComposer
            project=""
            canSend={false}
            available={action.available}
            pending={action.pending}
            run={action.run}
          />
        </div>
      ) : (
        <div className="mt-4 space-y-5">
          {status.projects.map((project) => (
            <ForemanEntry
              key={project.key}
              status={status}
              project={project}
              now={now}
              action={action}
            />
          ))}
          {status.omitted.agents > 0 ? (
            <p className="border-t border-arch-gold pt-3 text-sm text-arch-forest/75">
              <T>
                The chat list is capped. <Var>{status.omitted.agents}</Var> chats were left out of
                this reading.
              </T>
            </p>
          ) : null}
        </div>
      )}
    </Section>
  );
}
