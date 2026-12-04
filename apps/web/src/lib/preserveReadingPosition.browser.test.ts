import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";

import { preserveReadingPosition } from "./preserveReadingPosition";

describe("preserveReadingPosition", () => {
  it("keeps the reader's line through a resize that lands before the first layout report", async () => {
    const scroller = document.createElement("div");
    scroller.style.cssText =
      "width: 600px; height: 300px; overflow-y: auto; font: 16px/20px serif;";
    // The marker fits one line at both widths, so whichever caret the probe picks shares its top.
    scroller.innerHTML = Array.from({ length: 30 }, (_, index) =>
      index === 15
        ? "<p>Marker line.</p>"
        : `<p>${"Filler words that wrap across several lines. ".repeat(8)}</p>`,
    ).join("");
    document.body.append(scroller);
    onTestFinished(() => scroller.remove());
    const markerText = [...scroller.querySelectorAll("p")][15]!.firstChild!;
    const markerTop = () => {
      const range = document.createRange();
      range.setStart(markerText, 0);
      range.collapse(true);
      return range.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
    };

    const stop = preserveReadingPosition(scroller);
    onTestFinished(stop);
    scroller.scrollTop += markerTop() - 24;
    scroller.dispatchEvent(new Event("scroll"));
    const before = markerTop();
    scroller.style.width = "300px";

    await vi.waitFor(() => expect(Math.abs(markerTop() - before)).toBeLessThan(2));
  });
  it.each(["input", "textarea"])(
    "anchors on text below a <%s> under the probe point",
    async (tag) => {
      const scroller = document.createElement("div");
      scroller.style.cssText =
        "width: 400px; height: 200px; overflow-y: auto; overflow-anchor: none; font: 16px/20px serif;";
      scroller.innerHTML = `<p style="margin: 0">${"Filler words that wrap across several lines. ".repeat(12)}</p><${tag} style="display: block; width: 350px; height: 40px; margin: 0; box-sizing: border-box"></${tag}><p style="margin: 0">Below the field.</p><div style="height: 400px"></div>`;
      document.body.append(scroller);
      onTestFinished(() => scroller.remove());
      const field = scroller.querySelector<HTMLInputElement | HTMLTextAreaElement>(tag)!;
      field.value = "hello world from inside a text field";
      const belowText = scroller.querySelectorAll("p")[1]!.firstChild!;
      const belowTop = () => {
        const range = document.createRange();
        range.setStart(belowText, 0);
        range.collapse(true);
        return range.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
      };
      const errors: unknown[] = [];
      const onError = (event: ErrorEvent) => {
        errors.push(event.error);
        event.preventDefault();
      };
      window.addEventListener("error", onError);
      onTestFinished(() => window.removeEventListener("error", onError));

      const stop = preserveReadingPosition(scroller);
      onTestFinished(stop);
      scroller.scrollTop = field.offsetTop - scroller.offsetTop;
      scroller.dispatchEvent(new Event("scroll"));
      expect(errors).toEqual([]);
      const before = belowTop();
      scroller.style.width = "300px";
      // Created after the helper's observer, so this delivery runs after its synchronous restore.
      await new Promise<void>((resolve) => {
        const observer = new ResizeObserver(() => {
          observer.disconnect();
          resolve();
        });
        observer.observe(scroller);
      });

      expect(scroller.clientWidth).toBeLessThan(400);
      expect(Math.abs(belowTop() - before)).toBeLessThan(2);
      expect(errors).toEqual([]);
    },
  );

  it("defers caret probes across a continuous wheel scroll until scrolling settles and still restores on resize", async () => {
    const scroller = document.createElement("div");
    scroller.style.cssText =
      "width: 600px; height: 300px; overflow-y: auto; font: 16px/20px serif;";
    scroller.innerHTML = Array.from({ length: 30 }, (_, index) =>
      index === 15
        ? "<p>Marker line.</p>"
        : `<p>${"Filler words that wrap across several lines. ".repeat(8)}</p>`,
    ).join("");
    document.body.append(scroller);
    onTestFinished(() => scroller.remove());
    const markerText = [...scroller.querySelectorAll("p")][15]!.firstChild!;
    const markerTop = () => {
      const range = document.createRange();
      range.setStart(markerText, 0);
      range.collapse(true);
      return range.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
    };

    const probeSpy =
      typeof document.caretPositionFromPoint === "function"
        ? vi.spyOn(document, "caretPositionFromPoint")
        : vi.spyOn(document, "caretRangeFromPoint");
    onTestFinished(() => probeSpy.mockRestore());

    const stop = preserveReadingPosition(scroller);
    onTestFinished(stop);
    const targetScrollTop = scroller.scrollTop + markerTop() - 24;
    for (let step = 1; step <= 10; step += 1) {
      scroller.dispatchEvent(new WheelEvent("wheel", { deltaY: 40 }));
      scroller.scrollTop = (targetScrollTop * step) / 10;
      scroller.dispatchEvent(new Event("scroll"));
    }
    expect(probeSpy).not.toHaveBeenCalled();

    await vi.waitFor(() => expect(probeSpy).toHaveBeenCalled());

    const before = markerTop();
    scroller.style.width = "300px";
    await vi.waitFor(() => expect(Math.abs(markerTop() - before)).toBeLessThan(2));
  });
});
