import type { DisplayMediaRequestHandlerHandlerRequest, Session, Streams } from "electron";

/** What to capture for a page's `getDisplayMedia`, or null when the request isn't this one's. */
export type DisplayMediaAnswer = (
  request: DisplayMediaRequestHandlerHandlerRequest,
) => Streams | null;

const answersBySession = new WeakMap<Session, Set<DisplayMediaAnswer>>();

/**
 * Electron takes one display media handler per session, and preview recordings and huddles both
 * need it. A page that nobody armed a capture for gets nothing.
 */
export function answerDisplayMedia(session: Session, answer: DisplayMediaAnswer): void {
  const held = answersBySession.get(session);
  if (held) {
    held.add(answer);
    return;
  }
  const answers = new Set([answer]);
  answersBySession.set(session, answers);
  session.setDisplayMediaRequestHandler((request, callback) => {
    for (const candidate of answers) {
      const streams = candidate(request);
      if (streams) return callback(streams);
    }
    callback({});
  });
}
