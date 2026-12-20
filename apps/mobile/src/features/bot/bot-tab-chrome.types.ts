import type { ReactNode } from "react";

import type { AppBarAction, AppBarMenu, AppBarPillMenu } from "../../components/ui/AppBar.types";

export interface BotTabChromeProps {
  readonly title: string;
  readonly subtitle?: string | null;
  readonly renderTitleContent?: (subtitle: string | null) => ReactNode;
  readonly pillMenu?: AppBarPillMenu;
  readonly actions: ReadonlyArray<AppBarAction>;
  readonly menus?: ReadonlyArray<AppBarMenu>;
  /** In-stream Bot decision cards; the thread feed renders it at the end of the conversation. */
  readonly feedFooter?: ReactNode;
  /** The queue dock drawn directly above the composer. */
  readonly composerAccessory?: ReactNode;
  /** Compact one-line pending queue banner drawn directly below the AppBar. */
  readonly topBanner?: ReactNode;
}
