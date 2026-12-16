import { lazy, Suspense } from "react";

import { useJiraAgentWizardStore } from "./jiraAgentWizardStore";

const LazyJiraAgentWizard = lazy(() =>
  import("./JiraAgentWizard").then((module) => ({ default: module.JiraAgentWizard })),
);

/** Mounted once under the app root: the wizard opens from Settings and the command palette. */
export function JiraAgentWizardHost() {
  const open = useJiraAgentWizardStore((state) => state.open);
  const closeWizard = useJiraAgentWizardStore((state) => state.closeWizard);
  if (open === null) return null;
  return (
    <Suspense fallback={null}>
      <LazyJiraAgentWizard
        key={open.environmentId}
        environmentId={open.environmentId}
        initialStep={open.step}
        initialAccount={open.account}
        onClose={closeWizard}
      />
    </Suspense>
  );
}
