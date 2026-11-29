#import <AppKit/AppKit.h>
#import "DirectTouch.h"

// Declared here so release runners on the macOS 26 SDK can build it.
@interface NSGestureRecognizer (T3CancellableByScrollGesture)
@property (getter=isCancellableByScrollGesture) BOOL cancellableByScrollGesture;
@end

@interface T3DirectTouchRecognizer : NSGestureRecognizer <NSGestureRecognizerDelegate>
@end

@implementation T3DirectTouchRecognizer {
  @public
  NSView *__weak _host;
  T3DirectTouchCallback _callback;
  NSMutableDictionary<NSNumber *, NSValue *> *_regions;
  NSMutableDictionary<id<NSObject, NSCopying>, NSNumber *> *_contacts;
  int32_t _activeRegion;
  int32_t _nextContact;
}

- (NSPoint)position:(NSTouch *)touch {
  NSView *view = self.view;
  NSPoint point = [touch locationInView:view];
  CGFloat y = view.isFlipped ? point.y - NSMinY(view.bounds) : NSMaxY(view.bounds) - point.y;
  return NSMakePoint(point.x - NSMinX(view.bounds), y);
}

- (BOOL)gestureRecognizer:(NSGestureRecognizer *)recognizer shouldReceiveTouch:(NSTouch *)touch {
  if (touch.type != NSTouchTypeDirect) return NO;
  if (_activeRegion) return _regions[@(_activeRegion)] != nil;
  NSPoint point = [self position:touch];
  for (NSNumber *region in _regions) {
    if (NSPointInRect(point, _regions[region].rectValue)) {
      _activeRegion = region.intValue;
      return YES;
    }
  }
  return NO;
}

- (void)deliver:(NSEvent *)event touchPhase:(NSTouchPhase)touchPhase phase:(int32_t)phase {
  if (!_activeRegion) return;
  for (NSTouch *touch in [event touchesMatchingPhase:touchPhase inView:nil]) {
    if (touch.type != NSTouchTypeDirect) continue;
    NSNumber *contact = _contacts[touch.identity];
    if (!contact && touchPhase == NSTouchPhaseBegan) {
      contact = @(++_nextContact);
      _contacts[touch.identity] = contact;
    }
    if (!contact) continue;
    NSPoint point = [self position:touch];
    if (_callback) _callback(_activeRegion, phase, contact.intValue, point.x, point.y);
    if (phase == T3DirectTouchEnd || phase == T3DirectTouchCancel) {
      [_contacts removeObjectForKey:touch.identity];
    }
  }
  if (!_contacts.count) _activeRegion = 0;
}

- (void)touchesBeganWithEvent:(NSEvent *)event {
  [self deliver:event touchPhase:NSTouchPhaseBegan phase:T3DirectTouchBegin];
}
- (void)touchesMovedWithEvent:(NSEvent *)event {
  [self deliver:event touchPhase:NSTouchPhaseMoved phase:T3DirectTouchMove];
}
- (void)touchesEndedWithEvent:(NSEvent *)event {
  [self deliver:event touchPhase:NSTouchPhaseEnded phase:T3DirectTouchEnd];
}
- (void)touchesCancelledWithEvent:(NSEvent *)event {
  [self deliver:event touchPhase:NSTouchPhaseCancelled phase:T3DirectTouchCancel];
}

- (void)cancelActive {
  if (_activeRegion && _contacts.count && _callback) {
    _callback(_activeRegion, T3DirectTouchCancel, T3DirectTouchAllContacts, 0, 0);
  }
  [_contacts removeAllObjects];
  _activeRegion = 0;
}

- (void)reset {
  [self cancelActive];
  [super reset];
}
@end

void *t3DirectTouchInstall(uint64_t handle, T3DirectTouchCallback callback) {
  if (@available(macOS 27.0, *)) {
  } else {
    return NULL;
  }
  if (!NSThread.isMainThread || !handle || !callback) return NULL;
  NSView *view = (__bridge NSView *)(void *)(uintptr_t)handle;
  T3DirectTouchRecognizer *recognizer = [[T3DirectTouchRecognizer alloc] initWithTarget:nil
                                                                                 action:NULL];
  recognizer.allowedTouchTypes = NSTouchTypeMaskDirect;
  if (@available(macOS 27.0, *)) recognizer.cancellableByScrollGesture = NO;
  recognizer.delegate = recognizer;
  recognizer->_host = view;
  recognizer->_callback = callback;
  recognizer->_regions = [NSMutableDictionary dictionary];
  recognizer->_contacts = [NSMutableDictionary dictionary];
  return (__bridge_retained void *)recognizer;
}

void t3DirectTouchSetRegion(void *pointer, int32_t region, double x, double y, double width,
                            double height) {
  T3DirectTouchRecognizer *recognizer = (__bridge T3DirectTouchRecognizer *)pointer;
  NSMutableDictionary *regions = recognizer->_regions;
  if (width > 0 && height > 0) {
    regions[@(region)] = [NSValue valueWithRect:NSMakeRect(x, y, width, height)];
    if (!recognizer.view) [recognizer->_host addGestureRecognizer:recognizer];
    return;
  }
  if (!regions[@(region)]) return;
  [regions removeObjectForKey:@(region)];
  if (recognizer->_activeRegion == region) [recognizer cancelActive];
  // An attached direct-touch recognizer changes the view's compatibility mouse events, even
  // for touches it rejects, so it stays attached only while a region needs it.
  if (!regions.count) [recognizer.view removeGestureRecognizer:recognizer];
}

void t3DirectTouchRemove(void *pointer) {
  T3DirectTouchRecognizer *recognizer = (__bridge_transfer T3DirectTouchRecognizer *)pointer;
  recognizer->_callback = NULL;
  [recognizer->_regions removeAllObjects];
  [recognizer cancelActive];
  [recognizer.view removeGestureRecognizer:recognizer];
}
