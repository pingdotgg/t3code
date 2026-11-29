import {
  createContext,
  use,
  useEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";

/** Answers whether the modal may close now: false keeps it open, as it was. */
type KinCloseGuard = () => boolean | Promise<boolean>;
const KinCloseGuardContext = createContext<((guard: KinCloseGuard | null) => void) | null>(null);

/**
 * For a page inside T3's route modal (Settings): veto its close (Esc, the close button, a backdrop
 * press) while it holds unsaved work. The route's own blocker answers too late: the popup is gone.
 */
export function useKinModalCloseGuard(guard: KinCloseGuard | null) {
  const register = use(KinCloseGuardContext);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers this page's guard with the modal that owns the close, and takes it back on unmount
  useEffect(() => {
    if (register === null || guard === null) return;
    register(guard);
    return () => register(null);
  }, [register, guard]);
}

/**
 * The route modal's side, its hook into Kin: with no page guarding, every close goes on exactly as
 * the modal does it; with one, the close waits for the page's answer.
 */
export function useKinModalCloseGuardHost(
  popupRef: RefObject<HTMLElement | null>,
  setOpen: (open: boolean) => void,
) {
  const guardRef = useRef<KinCloseGuard | null>(null);
  const [register] = useState(() => (guard: KinCloseGuard | null) => {
    guardRef.current = guard;
  });
  const ask = (guard: KinCloseGuard) =>
    void Promise.resolve(guard()).then((may) => {
      if (!may) return;
      // As the modal's own close: blur first, so commit-on-blur rows keep what was typed.
      const focused = document.activeElement;
      if (focused instanceof HTMLElement && popupRef.current?.contains(focused)) focused.blur();
      setOpen(false);
    });
  return {
    /** Esc or the close button: true when a page guards, after cancelling this close to ask. */
    holds: (details: { readonly cancel: () => void }) => {
      const guard = guardRef.current;
      if (guard === null) return false;
      details.cancel();
      ask(guard);
      return true;
    },
    /** A backdrop press: asks first when a page guards, otherwise closes. */
    close: () => {
      const guard = guardRef.current;
      if (guard === null) setOpen(false);
      else ask(guard);
    },
    provide: (children: ReactNode) => (
      <KinCloseGuardContext value={register}>{children}</KinCloseGuardContext>
    ),
  };
}
