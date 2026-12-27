import { OPEN_IMAGE_METHOD } from "./protocol.ts";

const zoomProperty =
  /^(?:transform|scale|(?:(?:min|max)-)?(?:width|height|inline-size|block-size))$/;

function transparent(element) {
  for (let node = element; node; node = node.parentElement ?? node.getRootNode().host) {
    if (Number.parseFloat(getComputedStyle(node).opacity) === 0) return true;
  }
  return false;
}

// An opacity-zero slide can still receive the click. Hit test before the page changes slides.
function visibleTarget(event) {
  const target = event.composedPath()[0];
  if (!(target instanceof Element) || target.closest("a[href],button")) return;
  if (!transparent(target)) return target;
  if (
    target.closest("input,select,textarea,label") ||
    (!event.detail && !event.clientX && !event.clientY)
  )
    return;

  const firstVisible = (root) =>
    root.elementsFromPoint?.(event.clientX, event.clientY).find((node) => !transparent(node));
  const root = target.getRootNode();
  return firstVisible(root) ?? (root !== document ? firstVisible(document) : undefined);
}

function describe(image) {
  return { src: image.currentSrc || image.src, name: image.alt || image.title || "" };
}

export function listenForImages(post) {
  window.addEventListener(
    "click",
    (event) => {
      if (
        !event.isTrusted ||
        event.defaultPrevented ||
        event.button !== 0 ||
        event.metaKey ||
        event.ctrlKey ||
        event.shiftKey ||
        event.altKey
      )
        return;
      const image = visibleTarget(event);
      if (image?.tagName !== "IMG" || image.closest("a[href],button")) return;
      const clicked = describe(image);
      if (!clicked.src) return;
      const before = image.getBoundingClientRect();
      const active = image.getAnimations();

      const open = (bubbled) => {
        if (bubbled !== event) return;
        window.removeEventListener("click", open);
        if (event.defaultPrevented) return;
        // Pages can zoom the image in place without cancelling the click.
        const after = image.getBoundingClientRect();
        if (before.width !== after.width || before.height !== after.height) return;
        // During a transition delay the box still has its original dimensions.
        for (const animation of image.getAnimations()) {
          if (!active.includes(animation) && zoomProperty.test(animation.transitionProperty))
            return;
        }

        const images = [];
        let index = -1;
        for (const item of document.images) {
          if (item.closest("a[href],button")) continue;
          const entry = describe(item);
          if (!entry.src) continue;
          if (item === image) index = images.length;
          images.push(entry);
        }
        post({ jsonrpc: "2.0", method: OPEN_IMAGE_METHOD, params: { ...clicked, images, index } });
      };
      window.addEventListener("click", open);
      setTimeout(() => window.removeEventListener("click", open));
    },
    true,
  );
}
