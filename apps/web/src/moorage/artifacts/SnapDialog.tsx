/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import type { EnvironmentId, MoorageArtifact } from "@t3tools/contracts";
import { ImageIcon, MonitorIcon, PencilIcon } from "lucide-react";
import { use, useEffect, useRef, useState } from "react";

import {
  ImageAnnotationOverlay,
  type ImageAnnotationStatus,
} from "~/components/chat/ImageAnnotationOverlay";
import { ZoomableImageNaturalSize } from "~/components/chat/ZoomableImage";
import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import { Input } from "~/components/ui/input";
import { Label } from "~/components/ui/label";
import { toastManager } from "~/components/ui/toast";
import { cn } from "~/lib/utils";
import { addSnap, changeSnap, reasonOf, type MadeFor } from "./change";
import {
  canTakeFromScreen,
  SCREEN_DELAY_SECONDS,
  takeFromScreen,
  type Taken,
} from "./takeFromScreen";

const pictureIn = (data: DataTransfer | null) =>
  [...(data?.files ?? [])].find((file) => file.type.startsWith("image/"));

/** Null when nothing was chosen; a failure is told in a message. */
async function takeOrSay(onWaiting: () => void) {
  try {
    return await takeFromScreen(onWaiting);
  } catch (error) {
    toastManager.add({
      type: "error",
      title: "The picture was not taken",
      description: reasonOf(error),
    });
    return null;
  }
}

function ChoosePicture({
  onChoose,
  onTaken,
}: {
  readonly onChoose: (file: File) => void;
  readonly onTaken: (taken: Taken) => void;
}) {
  const picker = useRef<HTMLInputElement>(null);
  const [taking, setTaking] = useState<"no" | "choosing" | "waiting">("no");
  const take = () => {
    setTaking("choosing");
    void takeOrSay(() => setTaking("waiting")).then((taken) => {
      setTaking("no");
      if (taken) onTaken(taken);
    });
  };
  return (
    <div className="flex flex-col items-center gap-3 rounded-lg border border-dashed px-4 py-12 text-center">
      <ImageIcon aria-hidden className="size-6 text-muted-foreground" />
      <p className="text-sm" aria-live="polite">
        {taking === "waiting"
          ? `The picture is taken in ${SCREEN_DELAY_SECONDS} seconds. Bring forward what it should show.`
          : canTakeFromScreen
            ? "Take a picture of a screen, window or tab, or paste one, drop one here, or choose a file."
            : "Paste a picture, drop one here, or choose a file."}
      </p>
      <div className="flex flex-wrap justify-center gap-2">
        {canTakeFromScreen ? (
          <Button size="sm" variant="outline" disabled={taking !== "no"} onClick={take}>
            <MonitorIcon />
            Take a screen, window or tab
          </Button>
        ) : null}
        <Button size="sm" variant="outline" onClick={() => picker.current?.click()}>
          Choose a picture
        </Button>
      </div>
      <input
        ref={picker}
        type="file"
        accept="image/*"
        hidden
        onChange={(event) => {
          const file = event.target.files?.[0];
          if (file) onChoose(file);
        }}
      />
    </div>
  );
}

/** The picture with T3 Code's drawing tools over it. They float above it, so it leaves them room. */
function DrawOn({
  file,
  drawing,
  onDrawing,
  onStatus,
  onDrawn,
}: {
  readonly file: File;
  readonly drawing: boolean;
  readonly onDrawing: (drawing: boolean) => void;
  readonly onStatus: (status: ImageAnnotationStatus) => void;
  readonly onDrawn: (file: File) => void;
}) {
  const [src, setSrc] = useState<string | null>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- each picture's address must be released when a drawing replaces it
  useEffect(() => {
    const url = URL.createObjectURL(file);
    // oxlint-disable-next-line react/set-state-in-effect -- the address exists only once it is made here
    setSrc(url);
    return () => URL.revokeObjectURL(url);
  }, [file]);
  return (
    <div>
      <div className="flex h-32 items-end justify-center pb-2 sm:h-13">
        {drawing ? null : (
          <Button size="sm" variant="outline" onClick={() => onDrawing(true)}>
            <PencilIcon />
            Draw on it
          </Button>
        )}
      </div>
      <div className="flex justify-center">
        <div className="relative">
          {src === null ? null : (
            <img
              src={src}
              alt="The picture"
              onLoad={({ currentTarget }) =>
                setSize({ width: currentTarget.naturalWidth, height: currentTarget.naturalHeight })
              }
              className="block max-h-[45dvh] max-w-full rounded-lg border"
            />
          )}
          {drawing && size.width > 0 ? (
            <ZoomableImageNaturalSize value={size}>
              <ImageAnnotationOverlay
                target={{
                  file,
                  name: file.name,
                  mimeType: file.type,
                  save: (drawn) => Promise.resolve({ src: "", file: drawn }),
                }}
                onStatusChange={onStatus}
                onSaved={(drawn) => onDrawn(drawn.file)}
                onExit={() => onDrawing(false)}
              />
            </ZoomableImageNaturalSize>
          ) : null}
        </div>
      </div>
    </div>
  );
}

const NO_WORDS = "A Snap without words";
const titled = (words: string) => words.slice(0, 255) || NO_WORDS;
const NOT_DRAWN: ImageAnnotationStatus = { dirty: false, saving: false };

const NOTHING = Promise.resolve(null);

/** Makes a Snap: a picture, what was drawn on it, and a few words. */
export function SnapDialog({
  environmentId,
  from,
  madeFor = {},
  onClose,
  onSaved,
}: {
  readonly environmentId: EnvironmentId;
  /** A Snap to change, or a picture to make a Snap from: the picture itself stays as it is. */
  readonly from?: {
    readonly artifact: MoorageArtifact;
    readonly picture: Promise<File | null>;
  };
  readonly madeFor?: MadeFor;
  readonly onClose: () => void;
  readonly onSaved: (number: number) => void;
}) {
  const given = use(from?.picture ?? NOTHING);
  const changing = from?.artifact.kind === "snap" ? from.artifact : undefined;
  // A picture taken here says where it came from; a pasted or chosen one says nothing.
  const [held, setHeld] = useState<Taken | null>(given && { file: given, facts: [] });
  const picture = held?.file ?? null;
  const [words, setWords] = useState(changing?.words ?? "");
  const [drawing, setDrawing] = useState(true);
  const [status, setStatus] = useState(NOT_DRAWN);
  const [saving, setSaving] = useState(false);
  // The drawing tools answer with the callbacks they had when Save was pressed, so this can't be state.
  const finishing = useRef<"no" | "asked" | "drawing">("no");

  // The screen picker stays open meanwhile, so a picture pasted first is the one kept.
  const choose = (file: File | undefined, facts: Taken["facts"] = []) => {
    if (file) setHeld((current) => current ?? { file, facts });
  };

  const write = async (file: File) => {
    const said = words.trim();
    if (changing) {
      const { number, revision: expectedRevision } = changing;
      const named = changing.title === (changing.words || NO_WORDS);
      await changeSnap(
        environmentId,
        { number, expectedRevision, words: said, ...(named ? { title: titled(said) } : {}) },
        file === given ? null : file,
      );
      return number;
    }
    const source = from?.artifact;
    const made = await addSnap(
      environmentId,
      {
        file,
        title: said ? titled(said) : (source?.title ?? NO_WORDS),
        words: said,
        facts: source ? [["Made from", `Picture ${source.number}`]] : (held?.facts ?? []),
      },
      source
        ? {
            ...(source.projectId === null ? {} : { projectId: source.projectId }),
            ...(source.repositoryKey === null ? {} : { repositoryKey: source.repositoryKey }),
          }
        : madeFor,
    );
    return made.number;
  };
  const keep = async (file: File) => {
    finishing.current = "no";
    setSaving(true);
    try {
      onSaved(await write(file));
    } catch (error) {
      setSaving(false);
      toastManager.add({
        type: "error",
        title: "The Snap was not saved",
        description: reasonOf(error),
      });
    }
  };

  const save = () => {
    if (!picture) return;
    if (!status.dirty) {
      void keep(picture);
      return;
    }
    // The drawing tools put the drawing into the picture when Enter is pressed outside a field.
    setSaving(true);
    finishing.current = "asked";
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", cancelable: true }));
  };

  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : onClose())}>
      <DialogPopup
        className="max-w-3xl"
        onPaste={(event) => choose(pictureIn(event.clipboardData))}
        onDragOver={(event) => event.preventDefault()}
        onDrop={(event) => {
          event.preventDefault();
          choose(pictureIn(event.dataTransfer));
        }}
      >
        <DialogHeader>
          <DialogTitle>
            {changing ? `Change Snap ${changing.number}` : from ? "Draw on it" : "New Snap"}
          </DialogTitle>
        </DialogHeader>
        <DialogPanel>
          {picture ? (
            <DrawOn
              file={picture}
              drawing={drawing}
              onDrawing={(next) => {
                setDrawing(next);
                // Only an empty label was open: there is nothing to put into the picture.
                if (!next && finishing.current !== "no") void keep(picture);
              }}
              onStatus={(next) => {
                setStatus(next);
                // It tried to put the drawing into the picture and could not.
                if (finishing.current === "drawing" && !next.saving) {
                  finishing.current = "no";
                  setSaving(false);
                } else if (finishing.current === "asked" && next.saving) {
                  finishing.current = "drawing";
                }
              }}
              onDrawn={(drawn) => {
                setStatus(NOT_DRAWN);
                setDrawing(false);
                setHeld((current) => current && { ...current, file: drawn });
                if (finishing.current !== "no") void keep(drawn);
              }}
            />
          ) : from ? (
            <p className="py-12 text-center text-sm text-muted-foreground">
              The picture could not be read. Close this and try again.
            </p>
          ) : (
            <ChoosePicture onChoose={choose} onTaken={({ file, facts }) => choose(file, facts)} />
          )}
          <div className={cn("flex flex-col gap-1.5", !picture && "hidden")}>
            <Label htmlFor="snap-words">What should people see here?</Label>
            <Input
              id="snap-words"
              value={words}
              maxLength={2000}
              placeholder="Such as: the button is cut off"
              onChange={(event) => setWords(event.target.value)}
              onKeyDown={(event) => {
                // The drawing tools listen for single letters and Enter on the whole page.
                if (event.key === "Escape") return;
                event.stopPropagation();
                if (event.key === "Enter" && !event.nativeEvent.isComposing) save();
              }}
            />
            {from && !changing ? (
              <p className="text-xs text-muted-foreground">
                This makes a new Snap. The picture stays as it is.
              </p>
            ) : null}
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button size="sm" variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button size="sm" disabled={!picture || saving} onClick={save}>
            {saving ? "Saving…" : "Save"}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
