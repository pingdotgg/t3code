// T3 Code's styled layer over @effect/ui-kit, mirroring apps/web/src/components/ui. Single-element
// primitives are functions; multi-part ones are namespaces whose `Root` is the kit component.
// Rule: only src/ui imports @effect/ui-kit (lint enforces it); colours come from semantic tokens,
// with raw palette colours confined to ./palettes.ts.

export { Alert, AlertDescription, AlertLayout, AlertTitle, type AlertVariant } from "./Alert.ts";
export { Badge, badgeClass, type BadgeSize, type BadgeVariant } from "./Badge.ts";
export {
  Button,
  buttonClass,
  LinkButton,
  PlainButton,
  type ButtonSize,
  type ButtonStyle,
  type ButtonVariant,
} from "./Button.ts";
export { BarChart, type BarDatum, type BarTone } from "./BarChart.ts";
export { Checkbox } from "./Checkbox.ts";
export { CodeBlock, InlineCode } from "./CodeBlock.ts";
export { ColorPicker } from "./ColorPicker.ts";
export { CopyButton } from "./CopyButton.ts";
export { Empty, EmptyMedia, type EmptySize } from "./Empty.ts";
export { PageEmptyState, PageEmptyTile, PageEmptyTiles } from "./PageEmptyState.ts";
export { fileTypeIconStyle } from "./fileTypeIcon.ts";
export { InlineButton, inlineButtonClass, type InlineButtonTone } from "./InlineButton.ts";
export { Input, inputClass, type FieldWidth, type InputSize } from "./Input.ts";
export { Kbd, KbdGroup } from "./Kbd.ts";
export { Label } from "./Label.ts";
export { LUCIDE_STROKE_WIDTH, LucideIcon, lucideMaskUrl } from "./Lucide.ts";
export {
  ListRow,
  type ListRowDensity,
  type ListRowPress,
  type ListRowRoot,
  type ListRowTone,
} from "./ListRow.ts";
export { PickerRowContent } from "./PickerRowContent.ts";
export {
  DEFAULT_PROJECT_LUCIDE_ICON,
  filterProjectLucideIcons,
  PROJECT_LUCIDE_ICON_NAMES,
  projectLucideIcon,
} from "./projectIcons.ts";
export {
  ProjectIcon,
  PROJECT_ICON_COLOR_CLASSES,
  projectMonogram,
  type LucideIconNode,
} from "./ProjectIcon.ts";
export {
  IDENTITY_TONE_CLASSES,
  PROJECT_ICON_BADGE_CLASSES,
  PROJECT_ICON_SWATCH_CLASSES,
  PROJECT_ICON_TINT_CLASSES,
} from "./palettes.ts";
export { QrCode, qrCodeSvg, type QrCodeLevel } from "./QrCode.ts";
export { NativeSelect, type NativeSelectOption } from "./NativeSelect.ts";
export { SearchInput } from "./SearchInput.ts";
export { Separator } from "./Separator.ts";
export { Skeleton, type SkeletonShape } from "./Skeleton.ts";
export { Slider } from "./Slider.ts";
export { Spinner } from "./Spinner.ts";
export { SplitButton, type SplitButtonItem } from "./SplitButton.ts";
export { Switch } from "./Switch.ts";
export { TabStrip, type TabStripSize, type TabStripTab } from "./TabStrip.ts";
export { Textarea } from "./Textarea.ts";
export { SegmentedControl, type SegmentedOption } from "./ToggleGroup.ts";
export { Toggle, toggleClass, type ToggleSize, type ToggleVariant } from "./Toggle.ts";
export { WizardSteps } from "./WizardSteps.ts";

export * as Autocomplete from "./Autocomplete.ts";
export * as Breadcrumb from "./Breadcrumb.ts";
export * as Card from "./Card.ts";
export * as Collapsible from "./Collapsible.ts";
export * as Combobox from "./Combobox.ts";
export * as Command from "./Command.ts";
export * as ConfirmDialog from "./ConfirmDialog.ts";
export * as ContextMenu from "./ContextMenu.ts";
export * as Dialog from "./Dialog.ts";
export * as Field from "./Field.ts";
export * as AnimatedHeight from "./AnimatedHeight.ts";
export * as InputGroup from "./InputGroup.ts";
export * as Menu from "./Menu.ts";
export * as Meter from "./Meter.ts";
export * as NumberField from "./NumberField.ts";
export * as Popover from "./Popover.ts";
export * as PreviewCard from "./PreviewCard.ts";
export * as Progress from "./Progress.ts";
export * as RadioGroup from "./RadioGroup.ts";
export * as ScrollArea from "./ScrollArea.ts";
export * as Select from "./Select.ts";
export * as Settings from "./Settings.ts";
export * as Sheet from "./Sheet.ts";
export * as StandalonePage from "./StandalonePage.ts";
export * as Table from "./Table.ts";
export * as Tabs from "./Tabs.ts";
export * as Toast from "./Toast.ts";
export * as ToggleGroup from "./ToggleGroup.ts";
export * as Tooltip from "./Tooltip.ts";
export * as VirtualList from "./VirtualList.ts";
