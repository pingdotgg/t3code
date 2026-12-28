import { Toast } from "@base-ui/react/toast";
import { CircleAlertIcon, CircleCheckIcon, InfoIcon, XIcon } from "lucide-react";
import type { ReactNode } from "react";

const manager = Toast.createToastManager();

export const toast = {
  success: (title: string) => manager.add({ title, type: "success" }),
  /** Interrupts a screen reader, as a failure should. */
  error: (title: string) => manager.add({ title, type: "error", priority: "high" }),
  info: (title: string) => manager.add({ title, type: "info" }),
};

const ICONS: Record<string, ReactNode> = {
  success: <CircleCheckIcon aria-hidden className="text-success" />,
  error: <CircleAlertIcon aria-hidden className="text-destructive" />,
  info: <InfoIcon aria-hidden className="text-info" />,
};

function Toasts() {
  return Toast.useToastManager().toasts.map((item) => (
    <Toast.Root
      key={item.id}
      toast={item}
      swipeDirection="right"
      onKeyDown={(event) => {
        // Closes the notification alone, not the dialog behind it too.
        if (event.key === "Escape") event.nativeEvent.stopPropagation();
      }}
      className="dropdown-glass absolute top-0 right-0 w-full transform-[translate(var(--toast-swipe-movement-x),calc(var(--toast-offset-y)+var(--toast-index)*--spacing(3)))] rounded-lg text-foreground shadow-xl shadow-black/25 outline-none select-none [transition:transform_.5s_cubic-bezier(.22,1,.36,1),opacity_.5s] focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none data-ending-style:transform-[translate(calc(100%+--spacing(8)),calc(var(--toast-offset-y)+var(--toast-index)*--spacing(3)))] data-ending-style:opacity-0 data-limited:opacity-0 data-starting-style:transform-[translate(calc(100%+--spacing(8)),0)]"
    >
      <Toast.Content className="flex gap-2 py-3 pr-6 pl-3.5 text-sm [&>svg]:h-lh [&>svg]:w-4 [&>svg]:shrink-0">
        {ICONS[item.type ?? ""]}
        <Toast.Title className="min-w-0 font-medium wrap-anywhere" />
      </Toast.Content>
      {/* `Toast.Close` hides itself from screen readers until the stack is hovered or focused. */}
      <button
        type="button"
        onClick={() => manager.close(item.id)}
        aria-label="Dismiss notification"
        className="absolute -top-1.5 -right-1.5 inline-flex size-6 cursor-pointer items-center justify-center rounded-full border border-border/60 bg-popover/92 text-muted-foreground shadow-sm outline-none transition-colors hover:bg-popover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset pointer-coarse:after:absolute pointer-coarse:after:size-11"
      >
        <XIcon aria-hidden className="size-3" strokeWidth={2.25} />
      </button>
    </Toast.Root>
  ));
}

export function ToastProvider({ children }: { readonly children: ReactNode }) {
  return (
    <Toast.Provider toastManager={manager}>
      {children}
      <Toast.Portal>
        <Toast.Viewport className="fixed top-4 right-4 z-[140] w-[calc(100%-2rem)] max-w-90 outline-none sm:top-21 sm:right-8">
          <Toasts />
        </Toast.Viewport>
      </Toast.Portal>
    </Toast.Provider>
  );
}
