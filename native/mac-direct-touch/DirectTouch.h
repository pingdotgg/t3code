#include <stdint.h>

enum { T3DirectTouchBegin, T3DirectTouchMove, T3DirectTouchEnd, T3DirectTouchCancel };
/** A cancel for this contact cancels every contact in the region. */
enum { T3DirectTouchAllContacts = 0 };

/** Points are top-left-origin in the host view. */
typedef void (*T3DirectTouchCallback)(int32_t region, int32_t phase, int32_t contact, double x,
                                      double y);

/** Takes the window's content NSView; returns NULL before macOS 27, off the main thread, or
 * without a view or callback. */
void *t3DirectTouchInstall(uint64_t view, T3DirectTouchCallback callback);

/** A positive size adds or moves a region; any other size removes it. */
void t3DirectTouchSetRegion(void *recognizer, int32_t region, double x, double y, double width,
                            double height);

/** Detaches and releases the recognizer; the callback is never called afterwards. */
void t3DirectTouchRemove(void *recognizer);
