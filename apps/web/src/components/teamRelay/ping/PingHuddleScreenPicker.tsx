import { T, useGT } from "gt-react";
import { AppWindowIcon } from "lucide-react";

import {
  Dialog,
  DialogDescription,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../../ui/dialog";
import { useHuddleScreenPicker } from "./pingHuddleClient";

/** Which screen or window to share. Desktop only: a browser asks this itself. */
export function PingHuddleScreenPicker() {
  const gt = useGT();
  const request = useHuddleScreenPicker((state) => state.request);
  if (!request) return null;
  const { screens, pick } = request;
  return (
    <Dialog open onOpenChange={(open) => !open && pick(null)}>
      <DialogPopup className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>
            <T>Share your screen</T>
          </DialogTitle>
          <DialogDescription>
            {screens.isAllowed
              ? gt`Everyone in the huddle sees what you choose. Its sound isn't shared.`
              : gt`Your system doesn't let this app record the screen. Allow it under Screen Recording in the system's privacy settings, then restart the app.`}
          </DialogDescription>
        </DialogHeader>
        {screens.isAllowed ? (
          <DialogPanel>
            <ul className="grid grid-cols-2 gap-3 sm:grid-cols-3">
              {screens.sources.map(({ id, name, thumbnail }) => (
                <li key={id}>
                  <button
                    type="button"
                    className="grid w-full cursor-pointer gap-1.5 rounded-md border p-2 text-left text-sm hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                    onClick={() => pick(id)}
                  >
                    <span className="flex aspect-video items-center justify-center overflow-hidden rounded bg-muted">
                      {thumbnail ? (
                        <img alt="" src={thumbnail} className="size-full object-contain" />
                      ) : (
                        <AppWindowIcon aria-hidden className="size-6 text-muted-foreground" />
                      )}
                    </span>
                    <span className="truncate">{name}</span>
                  </button>
                </li>
              ))}
            </ul>
          </DialogPanel>
        ) : null}
      </DialogPopup>
    </Dialog>
  );
}
