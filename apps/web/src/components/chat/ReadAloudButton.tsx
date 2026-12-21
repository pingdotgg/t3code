import { useEffect, useSyncExternalStore } from "react";
import { useGT } from "gt-react";
import { Volume2Icon } from "lucide-react";
import type { ReadAloudSettings } from "@t3tools/contracts";
import { useClientSettings } from "../../hooks/useSettings";
import { readAloudButtonAction } from "@t3tools/client-runtime/read-aloud";
import { readAloudController, warmReadAloud } from "../../speech/readAloud";
import { Button } from "../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { toastManager } from "../ui/toast";

/** Shows `title` and the error when reading message `id` failed. */
export function toastReadAloudError(id: string, title: string) {
  const result = readAloudController.getSnapshot();
  if (result.id === id && result.status === "error")
    toastManager.add({ type: "error", title, description: result.error });
}

type ReadAloudButtonProps = {
  id: string;
  text: string;
  /** The reply's host's `windowsDrivePaths` capability. */
  windowsDrivePaths: boolean | undefined;
};

type ReadAloudButtonAction = ReturnType<typeof readAloudButtonAction>;
type ReadAloudButtonState = ReadAloudButtonAction | `error:${string}`;

function getReadAloudButtonState(id: string): ReadAloudButtonState {
  const snapshot = readAloudController.getSnapshot();
  const action = readAloudButtonAction(snapshot, id);
  if (action !== "read") return action;
  return snapshot.id === id && snapshot.error ? `error:${snapshot.error}` : "read";
}

export function ReadAloudButton(props: ReadAloudButtonProps) {
  const settings = useClientSettings((value) => value.readAloud);
  if (settings.provider === "off") return null;
  return <EnabledReadAloudButton {...props} settings={settings} />;
}

function EnabledReadAloudButton({
  id,
  text,
  settings,
  windowsDrivePaths,
}: ReadAloudButtonProps & { settings: ReadAloudSettings }) {
  const status = useSyncExternalStore(readAloudController.subscribe, () =>
    getReadAloudButtonState(id),
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Loading the environment's local model while replies are on screen hides its startup from the first click.
  useEffect(() => warmReadAloud(settings), [settings]);
  const gt = useGT();
  const error = status.startsWith("error:") ? status.slice(6) : undefined;
  const action: ReadAloudButtonAction =
    status === "cancel" || status === "stop" || status === "resume" ? status : "read";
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
              await readAloudController.toggle(id, text, settings, { windowsDrivePaths });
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
