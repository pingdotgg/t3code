import { T } from "gt-react";
import { useId, useState } from "react";

import { TERMS_OF_SERVICE_URL } from "../../legalLinks";
import { Alert, AlertDescription, AlertTitle } from "../ui/alert";
import { Button } from "../ui/button";
import { Dialog, DialogFooter, DialogPanel, DialogPopup, DialogTitle } from "../ui/dialog";
import { Input } from "../ui/input";

const CUSTOM_FRONTEND_GUIDE_URL =
  "https://github.com/pingdotgg/t3code/blob/main/docs/user/custom-frontend.md";

// Tailscale traffic is encrypted and loopback never leaves the machine; other plain http can be altered in transit.
function isUnencryptedNetworkUrl(value: string): boolean {
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  if (url.protocol !== "http:") return false;
  const host = url.hostname.toLowerCase();
  if (host === "localhost" || host === "[::1]" || host.endsWith(".ts.net")) return false;
  const octets = host.split(".").map(Number);
  if (octets.length !== 4 || octets.some((octet) => !Number.isInteger(octet))) return true;
  const [first, second] = octets as [number, number, number, number];
  return !(first === 127 || (first === 100 && second >= 64 && second < 128));
}

export function CustomFrontendDialog({ onClose }: { readonly onClose: () => void }) {
  const id = useId();
  const bridge = window.desktopBridge;
  const [value, setValue] = useState(() => bridge?.customFrontend?.get() ?? "");
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const trimmed = value.trim();

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup className="sm:max-w-xl" showCloseButton={false}>
        <form
          className="flex min-h-0 flex-col"
          onSubmit={(event) => {
            event.preventDefault();
            if (trimmed === "" || bridge?.customFrontend === undefined) return;
            setPending(true);
            // On success the window reloads on the new frontend, so only a refusal comes back.
            void bridge.customFrontend.set(trimmed).then((reason) => {
              setPending(false);
              setError(reason);
              if (reason === null) onClose();
            });
          }}
        >
          <DialogPanel>
            <div className="flex flex-col gap-4 pt-2">
              <div className="flex flex-col gap-2">
                <DialogTitle id={`${id}-title`}>
                  <T>Development server URL or build folder</T>
                </DialogTitle>
                <div className="flex gap-2">
                  <Input
                    aria-labelledby={`${id}-title`}
                    autoFocus
                    placeholder="http://127.0.0.1:5799"
                    spellCheck={false}
                    value={value}
                    onChange={(event) => {
                      setValue(event.target.value);
                      setError(null);
                    }}
                  />
                  {bridge?.pickFolder ? (
                    <Button
                      type="button"
                      variant="outline"
                      onClick={() => {
                        void bridge.pickFolder().then((folder) => {
                          if (folder === null) return;
                          setValue(folder);
                          setError(null);
                        });
                      }}
                    >
                      <T>Browse...</T>
                    </Button>
                  ) : null}
                </div>
                {error === null ? (
                  <p className="text-sm text-muted-foreground">
                    <T>
                      T3 Code will load this frontend at startup. Switch back anytime from View.
                    </T>
                  </p>
                ) : (
                  <p className="text-sm text-destructive" role="alert">
                    {error}
                  </p>
                )}
              </div>
              <Alert variant="warning">
                <AlertTitle>
                  <T>Only use code you trust.</T>
                </AlertTitle>
                <AlertDescription>
                  <p>
                    <T>
                      This frontend and future edits can access your connected environments and run
                      commands with your permissions.
                    </T>
                  </p>
                  {isUnencryptedNetworkUrl(trimmed) ? (
                    <p>
                      <T>
                        This address is not encrypted. Others on your network could change what
                        loads.
                      </T>
                    </p>
                  ) : null}
                  <p>
                    <T>
                      Use at your own risk. T3 Tools’ liability is limited.{" "}
                      <a
                        className="underline underline-offset-2"
                        href={TERMS_OF_SERVICE_URL}
                        rel="noreferrer noopener"
                        target="_blank"
                      >
                        Terms of Service
                      </a>
                    </T>
                  </p>
                </AlertDescription>
              </Alert>
            </div>
          </DialogPanel>
          <DialogFooter variant="bare" className="items-center sm:justify-between">
            <a
              className="text-sm underline underline-offset-2"
              href={CUSTOM_FRONTEND_GUIDE_URL}
              rel="noreferrer noopener"
              target="_blank"
            >
              <T>Custom frontend guide</T>
            </a>
            <div className="flex gap-2">
              <Button type="button" variant="outline" onClick={onClose}>
                <T>Cancel</T>
              </Button>
              <Button type="submit" disabled={trimmed === "" || pending}>
                <T>Trust and Use</T>
              </Button>
            </div>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
