type PostMessage = (target: Window, message: unknown, transfer: Transferable[]) => void;
const popoutPosters = new WeakMap<Window, PostMessage>();

// A sandbox accepts messages only from its parent. React portals run in the main
// window, so a pop-out needs its own sender for shortcuts, scroll and Find.
export function postMessageFrom(
  view: Window,
  target: Window,
  message: unknown,
  transfer: Transferable[] = [],
) {
  let post = view === window ? undefined : popoutPosters.get(view);
  if (view !== window && post === undefined) {
    const script = view.document.createElement("script");
    script.textContent = "window.t3PostMessage=function(t,m,p){t.postMessage(m,'*',p)}";
    view.document.head.append(script);
    script.remove();
    const posted: unknown = Reflect.get(view, "t3PostMessage");
    if (typeof posted === "function") {
      post = (to, data, ports) => Reflect.apply(posted, undefined, [to, data, ports]);
      popoutPosters.set(view, post);
    }
  }
  if (post === undefined) target.postMessage(message, "*", transfer);
  else post(target, message, transfer);
}
