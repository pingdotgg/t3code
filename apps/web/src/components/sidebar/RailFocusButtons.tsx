import { useGT } from "gt-react";
import { NewspaperIcon, SquareKanbanIcon } from "lucide-react";
import { useState } from "react";

import { useHiddenNavigationEntries } from "../../hooks/useHiddenNavigationEntries";
import { useNowMinute } from "../../hooks/useNowMinute";
import { useIssuesSupported } from "../../state/environments";
import { dailyUpdated } from "../daily/dailySummary.logic";
import { useDailySummary } from "../daily/useDailySummary";
import { sprintCounts, type SprintProject } from "./mySprint.logic";
import { railBadge, railFocusItems } from "./persistentRail.logic";
import { RAIL_GROUP, RailButton } from "./RailButton";
import { useSprintProjectStore } from "./sprintProjectStore";
import { useAppPageNavigation } from "./useAppPageNavigation";
import { summaryLabel, useFocusSummaries } from "./useFocusSummaries";
import { useMySprint } from "./useMySprint";

/**
 * My sprint and Daily as rail icons, each with a count badge that its label and tooltip say in
 * words. Each opens its page in the main window; Today's priorities sit on the My sprint page.
 */
export function RailFocusButtons() {
  const project = useSprintProjectStore((state) => state.project);
  const items = railFocusItems({
    hasSprintProject: project !== null,
    issuesSupported: useIssuesSupported(),
    hiddenEntries: useHiddenNavigationEntries()[0],
  });
  if (project === null || items.length === 0) return null;
  return <RailFocusGroup project={project} />;
}

function RailFocusGroup({ project }: { project: SprintProject }) {
  const gt = useGT();
  const pages = useAppPageNavigation();
  const summaries = useFocusSummaries();
  const [today] = useState(() => new Date());
  // The minute tick is a UTC minute ("2026-03-09T12:00"), completed to the instant it names.
  const now = new Date(`${useNowMinute()}:00.000Z`);
  const sprint = useMySprint(project, today);
  const daily = useDailySummary(project, null);

  const counts = sprintCounts(sprint.lanes, today.getTime());
  const blocked = daily.summary?.groups.blocked.length ?? 0;
  const sprintLabel = summaryLabel(gt`Today`, summaries.sprint(counts));
  const dailyLabel = summaryLabel(
    gt`Daily`,
    summaries.daily(dailyUpdated(daily.summary, now), blocked),
  );

  return (
    <div aria-label={gt`Work tracking`} className={RAIL_GROUP} role="group">
      <RailButton
        label={sprintLabel}
        badge={railBadge(counts.items)}
        onClick={() => pages.openMySprint(project)}
      >
        <SquareKanbanIcon />
      </RailButton>
      <RailButton
        label={dailyLabel}
        badge={railBadge(blocked)}
        onClick={() => pages.openDaily(project)}
      >
        <NewspaperIcon />
      </RailButton>
    </div>
  );
}
