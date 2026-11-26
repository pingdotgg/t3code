import type { ReactNode } from "react";

export function AndroidHomeFabLayout(props: {
  readonly onStartNewTask: () => void;
  readonly children?: ReactNode;
  readonly sidebar?: boolean;
  readonly paneWidth?: number;
  readonly disabled?: boolean;
  readonly reserveSafeAreaBottom?: boolean;
}) {
  return <>{props.children}</>;
}

/**
 * The filter button stacks on the New thread FAB from this same origin so the two
 * cannot drift apart. In dp rather than a rem class so Material's 16dp margin does
 * not grow with the app's text size.
 */
export function androidHomeFabPosition(
  safeAreaBottom: number,
  sidebar: boolean | undefined,
  safeAreaEnd = 0,
) {
  return {
    end: Math.max(16, safeAreaEnd),
    bottom: sidebar ? Math.max(safeAreaBottom, 12) + 6 : safeAreaBottom + 16,
  };
}
