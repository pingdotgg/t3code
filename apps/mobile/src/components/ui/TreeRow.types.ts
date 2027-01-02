import type { ReactNode } from "react";

import type { AppSymbolName } from "./AppSymbol";

export interface TreeRowStop {
  readonly accessibilityLabel: string;
  readonly disabled: boolean;
  readonly onPress: () => void;
}

export interface TreeRowAction {
  readonly id: string;
  readonly label: string;
  readonly image: string;
  readonly destructive?: boolean;
  readonly onPress: () => void;
}

export interface TreeRowProps {
  /** Depth in the tree. Each level indents one step; steps past the fourth are narrower. */
  readonly level: number;
  /** Centered on the title's first line, such as a status dot. */
  readonly leading: ReactNode;
  readonly title: string;
  /** The second line: short segments such as status, elapsed time and model. */
  readonly meta?: ReactNode;
  /** Below the title and meta lines, outside the band the controls center on. */
  readonly footer?: ReactNode;
  /** Joins the parent row's connector. `last` is the parent's last child. */
  readonly branch?: { readonly last: boolean; readonly active: boolean } | null;
  /** The row has children: a stem runs from its leading mark to its bottom edge. */
  readonly stem?: { readonly active: boolean } | null;
  /** Without it the row does not open and shows no disclosure. */
  readonly onPress?: () => void;
  readonly disclosure?: AppSymbolName;
  readonly accessibilityRole?: "link" | "button";
  readonly accessibilityLabel?: string;
  readonly accessibilityHint?: string;
  readonly accessibilityState?: { readonly expanded?: boolean };
  readonly stop?: TreeRowStop | null;
  /** The menu a long press opens, on a row that opens. */
  readonly menuActions?: ReadonlyArray<TreeRowAction>;
  /** Identifies what the menu acts on, for lists that recycle rows. */
  readonly menuKey?: string;
  /** Precomputed ancestor vertical trunk lines for flattened virtualized rows. */
  readonly trunkLines?: ReadonlyArray<{ readonly level: number; readonly active: boolean }>;
}

export interface TreeBranchProps {
  /** The level of the child row this branch holds. */
  readonly level: number;
  /** The child has later siblings, so the parent's trunk runs past this subtree. */
  readonly continues: boolean;
  /** The trunk leads to an active later sibling. */
  readonly active: boolean;
  readonly children: ReactNode;
}
