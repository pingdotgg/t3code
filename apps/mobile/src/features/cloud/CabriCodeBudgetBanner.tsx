import { useAtomValue } from "@effect/atom-react";
import {
  budgetNoticeText,
  createBudgetStatusAtoms,
  dismissBudgetNotice,
  shownBudgetNotice,
} from "@t3tools/client-runtime/state/cabricodeBudgetStatus";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useGT, useLocale, useMessages } from "gt-react-native";
import { View } from "react-native";

import { Notice } from "../../components/ui/Notice";
import * as Runtime from "../../lib/runtime";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";
import { cabricodeAccount } from "./cabricodeAccount";
import { resolveCloudPublicConfig } from "./publicConfig";

const { noticesAtom } = createBudgetStatusAtoms(Atom.runtime(Runtime.layer), {
  label: "mobile:cabricode",
  relayUrl: () => resolveCloudPublicConfig().relay.url ?? "",
  activeOrgAtom: cabricodeAccount.activeOrgAtom,
});

/** Says that a monthly budget is nearly or wholly used up. It never holds back work. */
export function CabriCodeBudgetBanner() {
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const notices = useAtomValue(noticesAtom);
  const preferences = useAtomValue(mobilePreferencesAtom);
  const save = useAtomCommand(saveMobilePreferences);
  // Until they are read, a dismissed notice would flash.
  if (!AsyncResult.isSuccess(preferences)) return null;
  const notice = shownBudgetNotice(notices, preferences.value.dismissedBudgetNotices ?? []);
  if (notice === null) return null;
  const { title, message } = budgetNoticeText(notice, locale);
  return (
    <View className="px-4 py-2">
      <Notice
        title={m(title)}
        message={m(message)}
        tone={notice.status === "exceeded" ? "danger" : "warning"}
        icon="exclamationmark.triangle"
        dismissLabel={gt`Dismiss budget notice`}
        onDismiss={() =>
          void save({
            transform: (current) => ({
              dismissedBudgetNotices: dismissBudgetNotice(
                current.dismissedBudgetNotices ?? [],
                notice,
              ),
            }),
          })
        }
      />
    </View>
  );
}
