// Runs in the sandboxed document, without access to the desktop bridge. The parent
// draws the controls. No receiver information or privileged commands cross this port.
(() => {
  const { port1: page, port2: client } = new MessageChannel();
  window.parent.postMessage("t3:html-video-page", "*", [client]);
  let nextId = 0;
  const videos = new Map();
  const sources = new WeakMap();
  let previous = "";
  let scheduled = false;
  const schedule = () => {
    if (scheduled) return;
    scheduled = true;
    requestAnimationFrame(measure);
  };
  const resize = new ResizeObserver(schedule);
  const visibility = new IntersectionObserver(schedule);
  resize.observe(document.documentElement);

  function sourceOf(video) {
    if (video.srcObject) return "";
    if (video.currentSrc) return video.currentSrc;
    if (video.getAttribute("src")) return video.src;
    return (
      Array.from(video.querySelectorAll("source[src]")).find(
        (child) =>
          (!child.type || video.canPlayType(child.type)) &&
          (!child.media || matchMedia(child.media).matches),
      )?.src ?? ""
    );
  }

  function measure() {
    scheduled = false;
    const boxes = [];
    videos.clear();
    for (const video of document.querySelectorAll("video")) {
      const url = sourceOf(video);
      if (!url) continue;
      let entry = sources.get(video);
      if (entry?.url !== url) {
        entry = { id: ++nextId, url };
        sources.set(video, entry);
        resize.observe(video);
        visibility.observe(video);
      }
      videos.set(entry.id, video);
      const rect = video.getBoundingClientRect();
      const top = Math.max(0, rect.top);
      const right = Math.min(rect.right, document.documentElement.clientWidth);
      const visible =
        right - Math.max(0, rect.left) >= 52 &&
        Math.min(rect.bottom, innerHeight) - top >= 48 &&
        video.checkVisibility({ opacityProperty: true, visibilityProperty: true });
      boxes.push({
        id: entry.id,
        visible,
        top: Math.round(top),
        right: Math.round(innerWidth - right),
      });
      if (boxes.length === 128) break;
    }
    const snapshot = JSON.stringify(boxes);
    if (previous === snapshot) return;
    previous = snapshot;
    page.postMessage({ type: "layout", boxes }, []);
  }

  const localPlay = (event) => {
    const source = sources.get(event.target);
    if (source) page.postMessage({ type: "local-play", id: source.id }, []);
  };
  page.onmessage = ({ data, ports }) => {
    const video = videos.get(data.id);
    const url = video && sources.get(video)?.url;
    const reply = ports[0];
    if (!video?.isConnected || !url || url !== sourceOf(video)) {
      reply?.postMessage(null, []);
      return;
    }
    switch (data.type) {
      case "select": {
        const time = video.ended || !Number.isFinite(video.currentTime) ? 0 : video.currentTime;
        // Leave data URIs and object URLs in their originating document.
        reply.postMessage({ time, url: /^https?:/i.test(url) ? url : "" }, []);
        reply.close();
        break;
      }
      case "blob": {
        const abort = new AbortController();
        reply.onmessage = () => abort.abort();
        void fetch(url, { signal: abort.signal, credentials: "omit" })
          .then((result) => (result.ok ? result.blob() : null))
          .then((blob) => reply.postMessage(blob, []))
          .catch(() => reply.postMessage(null, []))
          .finally(() => reply.close());
        break;
      }
      case "pause":
        video.pause();
        video.addEventListener("play", localPlay);
        break;
      case "restore":
        video.removeEventListener("play", localPlay);
        if (Number.isFinite(video.duration))
          video.currentTime = Math.min(data.time, video.duration);
        break;
    }
  };

  new MutationObserver(schedule).observe(document, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeFilter: ["class", "style", "hidden", "src", "type", "media", "open"],
  });
  for (const event of [
    "scroll",
    "resize",
    "load",
    "loadedmetadata",
    "emptied",
    "transitionend",
    "animationend",
  ]) {
    window.addEventListener(event, schedule, { capture: true, passive: true });
  }
  schedule();
})();
