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
