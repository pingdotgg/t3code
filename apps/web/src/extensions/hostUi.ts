/**
 * The UI blocks an extension's web module may import, as `@t3tools/extension-host/web-ui`. This
 * list is the stable surface (docs/internals/18_extension-slot.md); anything else in the app is
 * internal and may change on any upstream sync.
 */
export {
  BoardView,
  type BoardColumn,
  type BoardMove,
  type BoardViewLabels,
  type BoardViewProps,
} from "../components/ui/board-view";
export {
  DataGrid,
  DATA_GRID_ROW_HEIGHT,
  sortRows,
  type DataGridColumn,
  type DataGridDensity,
  type DataGridLabels,
  type DataGridProps,
  type DataGridSort,
  type DataGridSortDirection,
  type DataGridSortValue,
} from "../components/ui/data-grid";
export { EmptyState, type EmptyStateProps } from "../components/ui/empty-state";
export {
  FileDropzone,
  partitionFiles,
  type FileDropzoneLabels,
  type FileDropzoneProps,
  type FileRejectionReason,
  type RejectedFile,
} from "../components/ui/file-dropzone";
export {
  FilterBar,
  type FilterBarLabels,
  type FilterBarProps,
  type FilterBarSavedViews,
  type FilterDefinition,
  type FilterOption,
} from "../components/ui/filter-bar";
export {
  FormField,
  FormFieldGroup,
  FormRow,
  type FormFieldControlProps,
  type FormFieldProps,
} from "../components/ui/form-field";
export {
  PropertyPanel,
  type PropertyRow,
  type PropertySectionData,
} from "../components/ui/property-panel";
export {
  applySavedView,
  createSavedView,
  isViewDirty,
  parseViews,
  removeView,
  renameView,
  serializeViews,
  upsertView,
  validateViewName,
  type SavedView,
  type SavedViewDensity,
  type SavedViewFilters,
  type SavedViewNameError,
  type SavedViewSort,
  type SavedViewState,
} from "../components/ui/saved-view-model";
export { Badge } from "../components/ui/badge";
export { Button } from "../components/ui/button";
export { Input } from "../components/ui/input";
export { Spinner } from "../components/ui/spinner";
export {
  AlertDialog,
  AlertDialogAction,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../components/ui/alert-dialog";
export { Checkbox } from "../components/ui/checkbox";
export {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
  DialogTrigger,
} from "../components/ui/dialog";
export {
  Menu,
  MenuCheckboxItem,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuTrigger,
} from "../components/ui/menu";
export {
  Select,
  SelectButton,
  SelectGroup,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../components/ui/select";
export { Textarea } from "../components/ui/textarea";
export { toastManager } from "../components/ui/toast";
export { Tooltip, TooltipPopup, TooltipTrigger } from "../components/ui/tooltip";
export {
  SendToBotButton,
  SendToBotPortProvider,
  SendToBotSelectionArea,
  type BotHandoff,
  type BotHandoffSource,
  type BotTarget,
  type HandoffDelivery,
  type SendToBotPort,
} from "../components/bots/SendToBot";
