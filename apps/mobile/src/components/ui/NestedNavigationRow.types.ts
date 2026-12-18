import type { ReactNode } from "react";

export type NestedNavigationRowProps = {
  readonly title: string;
  readonly subtitle: string;
  readonly leading: ReactNode;
  readonly disabled?: boolean;
  readonly onPress: () => void;
};
