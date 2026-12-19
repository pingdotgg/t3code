import { lazy, Suspense } from "react";
import { create } from "zustand";

const LazyAddProjectDialogBody = lazy(() =>
  import("./AddProjectDialogBody").then((module) => ({
    default: module.AddProjectDialogBody,
  })),
);

const useAddProjectDialog = create<{ open: boolean; session: number }>(() => ({
  open: false,
  session: 0,
}));

/** Opens the dialog that adds a project: pick a machine, then a folder on it. */
export function openAddProjectDialog() {
  useAddProjectDialog.setState((state) => ({ open: true, session: state.session + 1 }));
}

function closeAddProjectDialog() {
  useAddProjectDialog.setState({ open: false });
}

export function AddProjectDialogHost() {
  const open = useAddProjectDialog((state) => state.open);
  const session = useAddProjectDialog((state) => state.session);
  return open ? (
    <Suspense fallback={null}>
      <LazyAddProjectDialogBody key={session} onClose={closeAddProjectDialog} />
    </Suspense>
  ) : null;
}
