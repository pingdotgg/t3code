import { useAtomValue } from "@effect/atom-react";
import {
  SWARM_COORDINATOR,
  SWARM_EVERYONE,
  swarmDraftMentions,
} from "@t3tools/client-runtime/swarm";
import type { EnvironmentId, SwarmDetails } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { ArrowUpIcon, ChevronDownIcon } from "lucide-react";
import { useRef, useState } from "react";

import { formatEnvironmentQueryError } from "~/state/query";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button } from "../ui/button";
import { InputGroup, InputGroupAddon } from "../ui/input-group";
import {
  Menu,
  MenuCheckboxItem,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuTrigger,
} from "../ui/menu";
import { Textarea } from "../ui/textarea";

type Delivery = "steer" | "wake";

export function SwarmComposer({
  environmentId,
  details,
  onSent,
}: {
  environmentId: EnvironmentId;
  details: SwarmDetails;
  onSent: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const post = useAtomCommand(serverEnvironment.swarmPost, { reportFailure: false });
  const permitted = useAtomValue(serverEnvironment.swarmPost.permissionAtom(environmentId));
  const [draft, setDraft] = useState("");
  /** Names ticked in the menu; none ticked leaves it to the draft's mentions, then to everyone. */
  const [chosen, setChosen] = useState<ReadonlyArray<string>>([]);
  const [delivery, setDelivery] = useState<Delivery>("steer");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const canPost = permitted && details.swarm.status === "active";
  // A draft stays readable when posting stops being possible under it.
  if (!canPost && draft === "") return null;

  const members = [
    SWARM_COORDINATOR,
    ...details.peers.filter((peer) => peer.state !== "killed").map((peer) => peer.name),
  ];
  const mentioned = swarmDraftMentions(draft, members);
  const named = members.filter((name) => chosen.includes(name) || mentioned.includes(name));
  const everyone = named.length === 0 || named.length === members.length;
  const names = named.join(", ");

  const send = async () => {
    const text = draft.trim();
    if (!text || sending || !canPost) return;
    setSending(true);
    setError(null);
    setDraft("");
    const result = await post({
      environmentId,
      input: {
        swarmId: details.swarm.swarmId,
        text,
        [delivery]: everyone ? [SWARM_EVERYONE] : named,
      },
    });
    setSending(false);
    if (result._tag === "Failure") {
      setError(formatEnvironmentQueryError(result.cause, m));
      // Whatever was typed while it was on its way stays below it.
      setDraft((typed) => (typed === "" ? text : `${text}\n${typed}`));
      return;
    }
    setChosen([]);
    onSent();
    field.current?.focus();
  };

  return (
    <div className="shrink-0 border-t border-border/60 p-2">
      {error === null ? null : (
        <p role="alert" className="px-1 pb-1.5 text-sm text-destructive-foreground">
          {error}
        </p>
      )}
      <InputGroup>
        <Textarea
          unstyled
          ref={field}
          rows={1}
          placeholder={gt`Write a message`}
          aria-label={everyone ? gt`Message everyone` : gt`Message ${{ names }}`}
          readOnly={!canPost}
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault();
              void send();
            }
          }}
        />
        <InputGroupAddon align="block-end">
          <Menu>
            <MenuTrigger render={<Button size="xs" variant="ghost" />}>
              <span className="max-w-40 truncate">
                {everyone ? gt`To everyone` : gt`To ${{ names }}`}
              </span>
              <ChevronDownIcon aria-hidden />
            </MenuTrigger>
            <MenuPopup side="top" align="start" finalFocus={field}>
              <MenuCheckboxItem
                checked={everyone}
                closeOnClick={false}
                onCheckedChange={() => setChosen([])}
              >
                <T>Everyone</T>
              </MenuCheckboxItem>
              <MenuSeparator />
              {members.map((name) => (
                <MenuCheckboxItem
                  key={name}
                  checked={!everyone && named.includes(name)}
                  closeOnClick={false}
                  onCheckedChange={(checked) =>
                    setChosen(
                      checked ? [...chosen, name] : chosen.filter((entry) => entry !== name),
                    )
                  }
                >
                  {name}
                </MenuCheckboxItem>
              ))}
            </MenuPopup>
          </Menu>
          <Menu>
            <MenuTrigger render={<Button size="xs" variant="ghost" />}>
              {delivery === "steer" ? <T>Right away</T> : <T>When they finish</T>}
              <ChevronDownIcon aria-hidden />
            </MenuTrigger>
            <MenuPopup side="top" align="start" finalFocus={field}>
              <MenuRadioGroup
                value={delivery}
                onValueChange={(value) => setDelivery(value as Delivery)}
              >
                <MenuRadioItem value="steer" closeOnClick>
                  <T>Right away</T>
                  <span className="block text-xs text-secondary-label">
                    <T>They read it in the middle of their work</T>
                  </span>
                </MenuRadioItem>
                <MenuRadioItem value="wake" closeOnClick>
                  <T>When they finish</T>
                  <span className="block text-xs text-secondary-label">
                    <T>They read it after what they are doing now</T>
                  </span>
                </MenuRadioItem>
              </MenuRadioGroup>
            </MenuPopup>
          </Menu>
          <div className="ms-auto">
            <Button
              size="icon-xs"
              aria-label={gt`Send`}
              disabled={!draft.trim() || sending || !canPost}
              onClick={() => void send()}
            >
              <ArrowUpIcon aria-hidden />
            </Button>
          </div>
        </InputGroupAddon>
      </InputGroup>
    </div>
  );
}
