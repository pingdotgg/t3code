// Linked only into mobile:experiment's test builds (see ../../README.md).
// Starts the bundle that Documents/mobile-experiment/request.json names, and writes what only native
// code can see to <run>/native.jsonl beside it, in wall-clock ms.
#import <Foundation/Foundation.h>
#import <QuartzCore/QuartzCore.h>
#import <UIKit/UIKit.h>
#import <objc/runtime.h>
#import <sys/sysctl.h>
#import <cmath>

static NSFileHandle *sLog;
static dispatch_queue_t sWriter;

static double WallMs(void) { return [NSDate date].timeIntervalSince1970 * 1000; }

static void Record(NSString *event, double at, NSDictionary *data) {
  NSMutableDictionary *line = data ? [data mutableCopy] : [NSMutableDictionary dictionary];
  line[@"e"] = event;
  line[@"t"] = @(std::round(at));
  dispatch_async(sWriter, ^{
    NSMutableData *json = [[NSJSONSerialization dataWithJSONObject:line options:0 error:nil] mutableCopy];
    if (!json) return;
    [json appendBytes:"\n" length:1];
    [sLog writeData:json];
  });
}

static double ProcessStartMs(void) {
  struct kinfo_proc info;
  size_t size = sizeof(info);
  int mib[4] = {CTL_KERN, KERN_PROC, KERN_PROC_PID, getpid()};
  if (sysctl(mib, 4, &info, &size, nullptr, 0) != 0) return 0;
  return info.kp_proc.p_starttime.tv_sec * 1000.0 + info.kp_proc.p_starttime.tv_usec / 1000.0;
}

@interface T3RecorderFrame : NSObject
@end
@implementation T3RecorderFrame
/** Records when the frame being built now reaches the screen. */
- (void)tick:(CADisplayLink *)link {
  Record(@"firstFrame", WallMs() + (link.targetTimestamp - CACurrentMediaTime()) * 1000, nil);
  [link invalidate];
}
@end

/** expo-splash-screen fades the splash with this UIKit call; the app is visible from its first frame. */
static void WatchSplash(void) {
  SEL selector = @selector(transitionWithView:duration:options:animations:completion:);
  Method method = class_getClassMethod(UIView.class, selector);
  auto original =
      (void (*)(id, SEL, id, NSTimeInterval, NSUInteger, id, id))method_getImplementation(method);
  __block BOOL seen = NO;
  method_setImplementation(
      method, imp_implementationWithBlock(^(id me, UIView *view, NSTimeInterval duration,
                                            UIViewAnimationOptions options, id animations,
                                            void (^completion)(BOOL)) {
        original(me, selector, view, duration, options, animations, completion);
        if (seen || ![NSStringFromClass(view.class) containsString:@"RCTSurfaceHosting"]) return;
        seen = YES;
        CADisplayLink *link = [CADisplayLink displayLinkWithTarget:[T3RecorderFrame new]
                                                          selector:@selector(tick:)];
        [link addToRunLoop:NSRunLoop.mainRunLoop forMode:NSRunLoopCommonModes];
      }));
}

/** The app asks for main.jsbundle. The other bundles sit beside it as main-1.jsbundle and up. */
static void ChooseBundle(NSInteger index) {
  if (index == 0) return;
  SEL selector = @selector(URLForResource:withExtension:);
  Method method = class_getInstanceMethod(NSBundle.class, selector);
  auto original = (NSURL * (*)(id, SEL, id, id)) method_getImplementation(method);
  NSString *chosen = [NSString stringWithFormat:@"main-%ld", (long)index];
  method_setImplementation(
      method, imp_implementationWithBlock(^NSURL *(NSBundle *me, NSString *name, NSString *extension) {
        BOOL app = [name isEqual:@"main"] && [extension isEqual:@"jsbundle"];
        return original(me, selector, app ? chosen : name, extension);
      }));
}

static id ReadJson(NSURL *url) {
  NSData *data = url ? [NSData dataWithContentsOfURL:url] : nil;
  return data ? [NSJSONSerialization JSONObjectWithData:data options:0 error:nil] : nil;
}

@interface T3Recorder : NSObject
@end
@implementation T3Recorder

+ (void)load {
  NSFileManager *files = NSFileManager.defaultManager;
  NSURL *documents = [files URLsForDirectory:NSDocumentDirectory inDomains:NSUserDomainMask].firstObject;
  NSURL *root = [documents URLByAppendingPathComponent:@"mobile-experiment"];
  NSDictionary *request = ReadJson([root URLByAppendingPathComponent:@"request.json"]);
  NSString *run = request[@"run"];
  if (!run) return;
  NSURL *shell = [NSBundle.mainBundle URLForResource:@"t3-experiment" withExtension:@"json"];
  ChooseBundle([request[@"bundle"] integerValue]);

  NSURL *directory = [root URLByAppendingPathComponent:run];
  [files createDirectoryAtURL:directory withIntermediateDirectories:YES attributes:nil error:nil];
  NSURL *file = [directory URLByAppendingPathComponent:@"native.jsonl"];
  // A second process of the same run adds to the file, which makes the run invalid.
  if (![files fileExistsAtPath:file.path]) [files createFileAtPath:file.path contents:nil attributes:nil];
  sLog = [NSFileHandle fileHandleForWritingToURL:file error:nil];
  [sLog seekToEndOfFile];
  sWriter = dispatch_queue_create(
      "t3.recorder", dispatch_queue_attr_make_with_qos_class(DISPATCH_QUEUE_SERIAL, QOS_CLASS_UTILITY, 0));

  NSProcessInfo *process = NSProcessInfo.processInfo;
  Record(@"process", ProcessStartMs(), @{
    @"shell" : ReadJson(shell)[@"shell"] ?: @"unknown",
    @"prewarmed" : @([process.environment[@"ActivePrewarm"] isEqualToString:@"1"]),
    @"thermal" : @(process.thermalState),
    @"lowPower" : @(process.lowPowerModeEnabled),
    @"os" : process.operatingSystemVersionString,
  });
  NSDictionary<NSNotificationName, NSString *> *states = @{
    UIApplicationWillEnterForegroundNotification : @"willEnterForeground",
    UIApplicationDidBecomeActiveNotification : @"didBecomeActive",
    UIApplicationWillResignActiveNotification : @"willResignActive",
    UIApplicationDidEnterBackgroundNotification : @"didEnterBackground",
  };
  [states enumerateKeysAndObjectsUsingBlock:^(NSNotificationName name, NSString *state, BOOL *stop) {
    [NSNotificationCenter.defaultCenter addObserverForName:name
                                                    object:nil
                                                     queue:nil
                                                usingBlock:^(NSNotification *note) {
      Record(@"app", WallMs(), @{@"state" : state});
    }];
  }];
  WatchSplash();

  // Each run is pulled before the next, so only this one is needed.
  dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 5 * NSEC_PER_SEC), sWriter, ^{
    for (NSString *name in [files contentsOfDirectoryAtPath:root.path error:nil]) {
      if ([name isEqualToString:run] || [name isEqualToString:@"request.json"]) continue;
      [files removeItemAtURL:[root URLByAppendingPathComponent:name] error:nil];
    }
  });
}

@end
