#import <AppKit/AppKit.h>
#import "DirectTouch.h"

static int failures = 0;
static int cancels = 0;

static void expect(BOOL condition, const char *message) {
  if (condition) return;
  fprintf(stderr, "FAIL: %s\n", message);
  failures++;
}

static void callback(int32_t region, int32_t phase, int32_t contact, double x, double y) {
  (void)region, (void)contact, (void)x, (void)y;
  if (phase == 3) cancels++;
}

int main(void) {
  @autoreleasepool {
    NSView *view = [[NSView alloc] initWithFrame:NSMakeRect(0, 0, 400, 300)];
    NSUInteger (^attached)(void) = ^{ return view.gestureRecognizers.count; };
    void *recognizer = t3DirectTouchInstall((uint64_t)(uintptr_t)(__bridge void *)view, callback);
    expect(recognizer != NULL, "installs on macOS 27");
    if (!recognizer) return 1;
    expect(attached() == 0, "starts detached");
    NSGestureRecognizer *installed = (__bridge NSGestureRecognizer *)recognizer;
    expect(installed.allowedTouchTypes == NSTouchTypeMaskDirect, "accepts only direct touches");
    expect([installed respondsToSelector:NSSelectorFromString(@"isCancellableByScrollGesture")] &&
               ![[installed valueForKey:@"cancellableByScrollGesture"] boolValue],
           "is not cancelled by scroll gestures");
    t3DirectTouchSetRegion(recognizer, 1, 10, 10, 100, 100);
    expect(attached() == 1, "attaches for the first region");
    t3DirectTouchSetRegion(recognizer, 2, 200, 10, 100, 100);
    t3DirectTouchSetRegion(recognizer, 1, 20, 20, 100, 100);
    expect(attached() == 1, "stays attached once with several regions");
    t3DirectTouchSetRegion(recognizer, 1, 0, 0, 0, 0);
    expect(attached() == 1, "stays attached while a region remains");
    t3DirectTouchSetRegion(recognizer, 2, 0, 0, 0, 0);
    expect(attached() == 0, "detaches after the last region");
    t3DirectTouchSetRegion(recognizer, 2, 0, 0, 0, 0);
    expect(attached() == 0, "ignores removing an unknown region");
    t3DirectTouchSetRegion(recognizer, 3, 0, 0, 50, 50);
    expect(attached() == 1, "attaches again for a new region");
    t3DirectTouchRemove(recognizer);
    expect(attached() == 0, "detaches on removal");
    expect(cancels == 0, "sends no cancellation without contacts");
    expect(t3DirectTouchInstall(0, callback) == NULL, "rejects a null view");
  }
  if (failures) return 1;
  printf("ok\n");
  return 0;
}
