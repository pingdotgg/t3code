import { Toast } from "@base-ui/react/toast";
import { AtSignIcon, MessagesSquareIcon, XIcon } from "lucide-react";
import { useGT } from "gt-react";

export interface LanGroupToastData {
  readonly mention: boolean;
  readonly groupName: string;
  readonly onOpen: () => void;
}

/** Group messages pop in the bottom-right corner, apart from the app's own toasts. */
export const lanGroupToastManager = Toast.createToastManager<LanGroupToastData>();

const TOAST_TIMEOUT_MS = 8_000;

function Toasts() {
  const gt = useGT();
  const { toasts } = Toast.useToastManager<LanGroupToastData>();
  return (
    <Toast.Portal>
      <Toast.Viewport
        aria-label={gt("Group messages", { $context: "screen reader name of the toast area" })}
        className="fixed right-4 bottom-4 z-100 flex w-[calc(100%-2rem)] max-w-80 flex-col gap-2 sm:right-8 sm:bottom-8"
      >
        {toasts.map((toast) => {
          const data = toast.data;
          const Icon = data?.mention ? AtSignIcon : MessagesSquareIcon;
          return (
            <Toast.Root
              key={toast.id}
              toast={toast}
              swipeDirection="right"
              className="dropdown-glass relative rounded-lg text-popover-foreground shadow-xl shadow-black/25 transition-[opacity,transform] duration-200 data-ending-style:opacity-0 data-starting-style:translate-y-2 data-starting-style:opacity-0"
            >
              <button
                type="button"
                className="flex w-full cursor-pointer items-start gap-2.5 rounded-lg px-3.5 py-3 pe-9 text-start outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
                onClick={() => {
                  lanGroupToastManager.close(toast.id);
                  data?.onOpen();
                }}
              >
                <Icon aria-hidden className="mt-0.5 size-4 shrink-0 text-info-foreground" />
                <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <Toast.Title className="truncate text-sm font-medium" />
                  <span className="truncate text-xs text-muted-foreground">{data?.groupName}</span>
                  <Toast.Description className="line-clamp-2 text-sm text-muted-foreground" />
                </span>
              </button>
              <button
                type="button"
                aria-label={gt("Dismiss notification")}
                className="absolute top-2 right-2 inline-flex size-6 cursor-pointer items-center justify-center rounded-md text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
                onClick={() => lanGroupToastManager.close(toast.id)}
              >
                <XIcon className="size-3.5" />
              </button>
            </Toast.Root>
          );
        })}
      </Toast.Viewport>
    </Toast.Portal>
  );
}

export function LanGroupToastViewport() {
  return (
    <Toast.Provider toastManager={lanGroupToastManager} timeout={TOAST_TIMEOUT_MS} limit={3}>
      <Toasts />
    </Toast.Provider>
  );
}
