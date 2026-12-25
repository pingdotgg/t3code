import { useEffect, useSyncExternalStore } from "react";
import { useGT } from "gt-react";
import { useNavigate } from "@tanstack/react-router";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Volume2Icon } from "lucide-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ReadAloudSettings } from "@t3tools/contracts/readAloud";
import { useClientSettings } from "../../hooks/useSettings";
import { readAloudButtonAction } from "@t3tools/client-runtime/read-aloud";
import { readAloudController, warmReadAloud } from "../../speech/readAloud";
import { Button } from "../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { toastManager } from "../ui/toast";
import { threadLinkOrigins } from "./MarkdownThreadLink";

/** Shows `title` and the error when reading message `id` failed. */
export function toastReadAloudError(id: string, title: string) {
  const result = readAloudController.getSnapshot();
  if (result.id === id && result.status === "error")
    toastManager.add({ type: "error", title, description: result.error });
}

type ReadAloudButtonProps = {
  id: string;
  text: string;
  environmentId: EnvironmentId;
  /** The reply's host's `windowsDrivePaths` capability. */
  windowsDrivePaths: boolean | undefined;
};

export function ReadAloudButton(props: ReadAloudButtonProps) {
  const settings = useClientSettings((value) => value.readAloud);
  if (settings.provider === "off") return <ReadAloudSetupButton />;
  return <EnabledReadAloudButton {...props} settings={settings} />;
}

function ReadAloudSetupButton() {
  const navigate = useNavigate();
  const gt = useGT();
  const label = `${gt`Read aloud`} · ${gt`Voice settings`}`;
  return (
    <SharedTooltipTrigger
      label={label}
      render={
        <Button
          type="button"
          size="xs"
          variant="ghost-muted"
          aria-label={label}
          onClick={() => void navigate({ to: "/settings/voice", hash: "read-aloud" })}
        />
      }
    >
      <Volume2Icon className="size-3" />
    </SharedTooltipTrigger>
  );
}

function EnabledReadAloudButton({
  id,
  text,
  settings,
  environmentId,
  windowsDrivePaths,
}: ReadAloudButtonProps & { settings: ReadAloudSettings }) {
  const action = useSyncExternalStore(readAloudController.subscribe, () =>
    readAloudButtonAction(readAloudController.getSnapshot(), id),
  );
  const error = useSyncExternalStore(readAloudController.subscribe, () => {
    const state = readAloudController.getSnapshot();
    return state.id === id ? state.error : undefined;
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Loading the environment's local model while replies are on screen hides its startup from the first click.
  useEffect(() => warmReadAloud(settings), [settings]);
  const gt = useGT();
  const reading = action !== "read";
  const label =
    action === "stop" || action === "cancel"
      ? gt`Stop reading`
      : action === "resume"
        ? gt`Resume reading`
        : gt`Read aloud`;
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            type="button"
            size="xs"
            // The player above the composer shows what is being read; this only marks which reply.
            variant={reading ? "ghost" : "ghost-muted"}
            aria-label={label}
            aria-pressed={reading}
            onClick={async () => {
              await readAloudController.toggle(id, text, settings, {
                windowsDrivePaths,
                appOrigins: threadLinkOrigins(environmentId),
              });
              toastReadAloudError(id, gt`Could not read aloud`);
            }}
          >
            <Volume2Icon className="size-3" />
          </Button>
        }
      />
      <TooltipPopup>
        {action === "cancel" ? gt`Cancel speech generation` : (error ?? label)}
      </TooltipPopup>
    </Tooltip>
  );
}
