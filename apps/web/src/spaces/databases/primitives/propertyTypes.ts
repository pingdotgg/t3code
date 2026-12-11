import { msg } from "gt-react";
import {
  AlignLeftIcon,
  ArrowUpRightIcon,
  AtSignIcon,
  CalendarIcon,
  CircleChevronDownIcon,
  CircleDashedIcon,
  CircleHelpIcon,
  ClockIcon,
  HashIcon,
  KeyRoundIcon,
  ListIcon,
  PaperclipIcon,
  PenLineIcon,
  PhoneIcon,
  PlayIcon,
  SigmaIcon,
  SquareCheckIcon,
  TypeIcon,
  LinkIcon,
  type LucideIcon,
} from "lucide-react";
import type { SpacePropertyType } from "@t2code/contracts/spaces";

interface PropertyTypeMeta {
  readonly label: string;
  readonly icon: LucideIcon;
  /** Whether a user can add a property of this type (the title is not creatable). */
  readonly creatable: boolean;
}

export const PROPERTY_TYPE_META: Record<SpacePropertyType, PropertyTypeMeta> = {
  title: { label: msg("Title"), icon: TypeIcon, creatable: false },
  text: { label: msg("Text"), icon: AlignLeftIcon, creatable: true },
  number: { label: msg("Number"), icon: HashIcon, creatable: true },
  select: { label: msg("Select"), icon: CircleChevronDownIcon, creatable: true },
  multi_select: { label: msg("Multi-select"), icon: ListIcon, creatable: true },
  status: { label: msg("Status"), icon: CircleDashedIcon, creatable: true },
  date: { label: msg("Date"), icon: CalendarIcon, creatable: true },
  checkbox: { label: msg("Checkbox"), icon: SquareCheckIcon, creatable: true },
  url: { label: "URL", icon: LinkIcon, creatable: true },
  email: { label: msg("Email"), icon: AtSignIcon, creatable: true },
  phone: { label: msg("Phone"), icon: PhoneIcon, creatable: true },
  files: { label: msg("Files and media"), icon: PaperclipIcon, creatable: true },
  relation: { label: msg("Relation"), icon: ArrowUpRightIcon, creatable: true },
  rollup: { label: msg("Rollup"), icon: SigmaIcon, creatable: true },
  formula: { label: msg("Formula"), icon: SigmaIcon, creatable: true },
  created_time: { label: msg("Created time"), icon: ClockIcon, creatable: true },
  last_edited_time: { label: msg("Last edited time"), icon: PenLineIcon, creatable: true },
  unique_id: { label: "ID", icon: KeyRoundIcon, creatable: true },
  agent_button: { label: msg("Run agent"), icon: PlayIcon, creatable: false },
};

const UNKNOWN_META: PropertyTypeMeta = {
  label: msg("Unsupported"),
  icon: CircleHelpIcon,
  creatable: false,
};

export function propertyTypeMeta(type: string): PropertyTypeMeta {
  return Object.hasOwn(PROPERTY_TYPE_META, type)
    ? PROPERTY_TYPE_META[type as SpacePropertyType]
    : UNKNOWN_META;
}
