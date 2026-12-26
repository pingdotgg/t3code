// Installed before page scripts in Canvas only. The host cannot access a sandbox's document.
// Give entrance transitions and canvas painters a first frame before holding an idle page.
export const CANVAS_MOTION_SCRIPT = String.raw`(() => {
  const realFrame = window.requestAnimationFrame.bind(window);
  const realCancel = window.cancelAnimationFrame.bind(window);
  const held = new Map();
  let nextId = 0;
  let frozen = false;
  let paused = [];
  let style;
  window.requestAnimationFrame = (callback) => {
    if (!frozen) return realFrame(callback);
    const id = --nextId;
    // Timers can keep scheduling work for hours while this frame is off screen.
    if (held.size >= 64) held.delete(held.keys().next().value);
    held.set(id, callback);
    return id;
  };
  window.cancelAnimationFrame = (id) => {
    if (id < 0) held.delete(id);
    else realCancel(id);
  };
  const hold = (item) => {
    item.pause();
    paused.push(item);
  };
  document.addEventListener("play", (event) => {
    if (frozen && event.target instanceof HTMLMediaElement && !event.target.paused) hold(event.target);
  }, true);
  const freeze = (on) => {
    if (on === frozen) return;
    frozen = on;
    if (on) {
      style = document.createElement("style");
      style.setAttribute("data-t3-canvas", "");
      style.textContent = "*,*::before,*::after{animation-play-state:paused!important}";
      document.documentElement.appendChild(style);
      for (const animation of document.getAnimations?.() || []) {
        if (animation.playState === "running") hold(animation);
      }
      for (const media of document.querySelectorAll("video, audio")) {
        if (!media.paused) hold(media);
      }
      for (const svg of document.querySelectorAll("svg")) {
        if (svg.pauseAnimations && !svg.animationsPaused()) { svg.pauseAnimations(); paused.push(svg); }
      }
      return;
    }
    style.remove();
    for (const item of paused) {
      try {
        if (item.unpauseAnimations) item.unpauseAnimations();
        else item.play()?.catch?.(() => {});
      } catch {}
    }
    paused = [];
    for (const [id, callback] of held) {
      realFrame((time) => {
        if (!frozen && held.delete(id)) callback(time);
      });
    }
  };
  let settle;
  let initialized = false;
  window.addEventListener("message", (event) => {
    const data = event.data;
    if (event.source !== parent || data?.source !== "t3-canvas-host" || data.type !== "freeze") return;
    if (data.on && settle !== undefined) return;
    clearTimeout(settle);
    settle = undefined;
    if (!initialized && data.on) settle = setTimeout(() => { settle = undefined; freeze(true); }, 1250);
    else freeze(!!data.on);
    initialized = true;
  });
})();`;
