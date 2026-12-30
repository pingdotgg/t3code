/**
 * The T3 UI primitives the society screens share. Components and class recipes are re-exported
 * here so every society surface stays on T3 Code's theme tokens without importing variants.
 */

export { Button, type ButtonSize, type ButtonVariant } from "~/components/ui/button";
export { Badge } from "~/components/ui/badge";
export { Input, type InputProps } from "~/components/ui/input";
export { Textarea, type TextareaProps } from "~/components/ui/textarea";
export { Spinner } from "~/components/ui/spinner";
export { ScrollArea } from "~/components/ui/scroll-area";
export {
  Empty,
  EmptyHeader,
  EmptyTitle,
  EmptyDescription,
  EmptyContent,
} from "~/components/ui/empty";
export {
  Dialog,
  DialogPopup,
  DialogHeader,
  DialogTitle,
  DialogFooter,
  DialogPanel,
  DialogClose,
} from "~/components/ui/dialog";
export { Collapsible, CollapsibleTrigger, CollapsiblePanel } from "~/components/ui/collapsible";
export { cn } from "~/lib/utils";
