#import <AppKit/AppKit.h>
#import <ApplicationServices/ApplicationServices.h>
#import "axOutcome.h"
#import "peerVerification.h"
#include <dlfcn.h>
#include <node_api.h>
#include <pthread.h>
#include <stdatomic.h>
#include <signal.h>
#include <sys/proc_info.h>
#include <sys/sysctl.h>

static napi_value boolean(napi_env env, bool value) {
    napi_value result;
    napi_get_boolean(env, value, &result);
    return result;
}

static napi_value undefined(napi_env env) {
    napi_value result;
    napi_get_undefined(env, &result);
    return result;
}

static napi_value number(napi_env env, double value) {
    napi_value result;
    napi_create_double(env, value, &result);
    return result;
}

static napi_value string(napi_env env, NSString *value) {
    napi_value result;
    napi_create_string_utf8(env, value ? value.UTF8String : "", NAPI_AUTO_LENGTH, &result);
    return result;
}

static bool bsdInfo(pid_t pid, struct proc_bsdinfo *info) {
    return pid > 0 && proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, info, sizeof(*info)) == sizeof(*info);
}

static double processStart(pid_t pid) {
    int query[] = {CTL_KERN, KERN_PROC, KERN_PROC_PID, pid};
    struct kinfo_proc info;
    size_t length = sizeof(info);
    if (pid <= 0 || sysctl(query, 4, &info, &length, NULL, 0) != 0 || length != sizeof(info) ||
        info.kp_proc.p_pid != pid) return 0;
    const struct timeval start = info.kp_proc.p_starttime;
    return 1000.0 * start.tv_sec + start.tv_usec / 1000.0;
}

static napi_value inspect(napi_env env, napi_callback_info args) {
    @autoreleasepool {
        size_t count = 1;
        napi_value values[1];
        int32_t pid;
        struct proc_bsdinfo info;
        if (napi_get_cb_info(env, args, &count, values, NULL, NULL) != napi_ok || count != 1 ||
            napi_get_value_int32(env, values[0], &pid) != napi_ok || !bsdInfo(pid, &info)) return undefined(env);
        NSRunningApplication *app = [NSRunningApplication runningApplicationWithProcessIdentifier:pid];
        napi_value result;
        napi_create_object(env, &result);
        napi_set_named_property(env, result, "bundleId", string(env, app.bundleIdentifier));
        napi_set_named_property(env, result, "appName", string(env, app.localizedName));
        napi_set_named_property(env, result, "processStartTimeMs", number(env, processStart(pid)));
        napi_set_named_property(env, result, "parentPid", number(env, info.pbi_ppid));
        return result;
    }
}

static NSNumber *findWindowOwner(uint32_t windowId) {
    NSArray *windows = CFBridgingRelease(CGWindowListCopyWindowInfo(kCGWindowListOptionIncludingWindow, windowId));
    NSDictionary *window = windows.firstObject;
    if ([window[(__bridge NSString *)kCGWindowNumber] unsignedIntValue] != windowId ||
        [window[(__bridge NSString *)kCGWindowLayer] intValue] != 0 ||
        ![window[(__bridge NSString *)kCGWindowIsOnscreen] boolValue]) return @0;
    return @([window[(__bridge NSString *)kCGWindowOwnerPID] intValue]);
}

static napi_value children(napi_env env, napi_callback_info args) {
    pid_t pids[128] = {0};
    int bytes = proc_listchildpids(getpid(), pids, sizeof(pids));
    if (bytes < 0 || bytes >= sizeof(pids)) {
        napi_throw_error(env, NULL, "UNAVAILABLE_HOST");
        return undefined(env);
    }
    napi_value result;
    napi_create_array(env, &result);
    for (int i = 0, index = 0; i < sizeof(pids) / sizeof(*pids); i++) {
        if (pids[i] > 0) napi_set_element(env, result, index++, number(env, pids[i]));
    }
    return result;
}

static napi_value terminateWorker(napi_env env, napi_callback_info args) {
    size_t count = 2;
    napi_value values[2], result;
    int32_t pid;
    double start;
    struct proc_bsdinfo info;
    bool stopped = napi_get_cb_info(env, args, &count, values, NULL, NULL) == napi_ok && count == 2 &&
        napi_get_value_int32(env, values[0], &pid) == napi_ok && napi_get_value_double(env, values[1], &start) == napi_ok &&
        bsdInfo(pid, &info) && info.pbi_ppid == getpid() && start > 0 && processStart(pid) == start && kill(pid, SIGKILL) == 0;
    napi_get_boolean(env, stopped, &result);
    return result;
}

static NSArray<NSDictionary *> *visibleWindows(void) {
    return CFBridgingRelease(CGWindowListCopyWindowInfo(
        kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements, kCGNullWindowID));
}

static NSArray *collectWindows(void) {
    NSMutableArray *windows = [NSMutableArray array];
    for (NSDictionary *row in visibleWindows()) {
        if (windows.count >= 256) break;
        if ([row[(__bridge NSString *)kCGWindowLayer] intValue] != 0) continue;
        NSString *title = row[(__bridge NSString *)kCGWindowName];
        [windows addObject:@{
            @"windowId": @([row[(__bridge NSString *)kCGWindowNumber] unsignedIntValue]),
            @"pid": @([row[(__bridge NSString *)kCGWindowOwnerPID] intValue]),
            @"title": [title substringToIndex:MIN(title.length, 512)] ?: @"",
        }];
    }
    return windows;
}

static NSString *readString(napi_env env, napi_value value, size_t max) {
    size_t length;
    if (napi_get_value_string_utf16(env, value, NULL, 0, &length) != napi_ok || length > max) return nil;
    NSMutableData *buffer = [NSMutableData dataWithLength:(length + 1) * sizeof(unichar)];
    size_t copied;
    if (napi_get_value_string_utf16(env, value, buffer.mutableBytes, length + 1, &copied) != napi_ok || copied != length) return nil;
    return [[NSString alloc] initWithCharacters:buffer.bytes length:copied];
}

static napi_value verifyHostPeer(napi_env env, napi_callback_info args) {
    @autoreleasepool {
        size_t count = 1;
        napi_value value, result;
        int32_t fd;
        if (napi_get_cb_info(env, args, &count, &value, NULL, NULL) != napi_ok || count != 1 ||
            napi_get_value_int32(env, value, &fd) != napi_ok || ![NSBundle.mainBundle.bundleIdentifier isEqualToString:MAIN_ID])
            return undefined(env);
        NSDictionary *peer = verifyPeer(fd, canonical(NSBundle.mainBundle.bundleURL.path), true, 0);
        if (![peer[@"installProtected"] boolValue]) return undefined(env);
        bool control = ![peer[@"verifiedMode"] isEqualToString:@"probe-only"];
        napi_create_object(env, &result);
        napi_set_named_property(env, result, "verifiedMode", string(env, peer[@"verifiedMode"]));
        napi_set_named_property(env, result, "verifiedPeerPid", number(env, [peer[@"verifiedPeerPid"] intValue]));
        napi_set_named_property(env, result, "supportsObserve", boolean(env, control));
        napi_set_named_property(env, result, "supportsControl", boolean(env, control));
        if (peer[@"diagnosticReason"]) napi_set_named_property(env, result, "diagnosticReason", string(env, peer[@"diagnosticReason"]));
        return result;
    }
}

typedef AXError (*AXWindowID)(AXUIElementRef, CGWindowID *);
typedef struct {
    int32_t pid;
    double start;
    uint32_t windowId;
    AXWindowID getWindow;
} AXTarget;

static id axAttribute(AXUIElementRef element, CFStringRef key) {
    CFTypeRef value = NULL;
    if (AXUIElementCopyAttributeValue(element, key, &value) != kAXErrorSuccess) return nil;
    return CFBridgingRelease(value);
}

static NSString *axString(AXUIElementRef element, CFStringRef key) {
    id value = axAttribute(element, key);
    return [value isKindOfClass:NSString.class] ? value : nil;
}

static NSArray *axArray(AXUIElementRef element, CFStringRef key, CFIndex maxCount) {
    CFIndex count;
    CFArrayRef result = NULL;
    if (AXUIElementGetAttributeValueCount(element, key, &count) != kAXErrorSuccess || count <= 0 ||
        AXUIElementCopyAttributeValues(element, key, 0, MIN(count, maxCount), &result) != kAXErrorSuccess) return @[];
    return CFBridgingRelease(result);
}

static AXUIElementRef axElement(id value) {
    CFTypeRef ref = (__bridge CFTypeRef)value;
    return ref && CFGetTypeID(ref) == AXUIElementGetTypeID() ? ref : NULL;
}

static bool targetLive(AXTarget target, NSString *bundle) {
    if (!bundle.length || target.start <= 0 || processStart(target.pid) != target.start) return false;
    NSRunningApplication *app = [NSRunningApplication runningApplicationWithProcessIdentifier:target.pid];
    if (![app.bundleIdentifier isEqualToString:bundle]) return false;
    for (NSDictionary *window in visibleWindows()) {
        if ([window[(__bridge NSString *)kCGWindowNumber] unsignedIntValue] == target.windowId &&
            [window[(__bridge NSString *)kCGWindowOwnerPID] intValue] == target.pid &&
            [window[(__bridge NSString *)kCGWindowLayer] intValue] == 0)
            return processStart(target.pid) == target.start;
    }
    return false;
}

static id axWindow(AXTarget target) {
    AXUIElementRef app = AXUIElementCreateApplication(target.pid);
    if (!app) return nil;
    AXUIElementSetMessagingTimeout(app, 0.25);
    NSArray *windows = axArray(app, kAXWindowsAttribute, 256);
    CFRelease(app);
    for (id candidate in windows) {
        AXUIElementRef window = axElement(candidate);
        CGWindowID id = 0;
        pid_t owner = 0;
        if (window && AXUIElementGetPid(window, &owner) == kAXErrorSuccess && owner == target.pid &&
            target.getWindow(window, &id) == kAXErrorSuccess && id == target.windowId) return candidate;
    }
    return nil;
}

static bool belongsTo(AXUIElementRef element, AXUIElementRef window, AXTarget target) {
    __attribute__((objc_precise_lifetime)) id current = (__bridge id)element;
    for (int depth = 0; depth <= 32; depth++) {
        AXUIElementRef node = axElement(current);
        pid_t owner;
        CGWindowID windowId = 0;
        if (!node || AXUIElementGetPid(node, &owner) != kAXErrorSuccess || owner != target.pid) return false;
        if (CFEqual(node, window)) return true;
        if (target.getWindow(node, &windowId) == kAXErrorSuccess && windowId && windowId != target.windowId) return false;
        current = axAttribute(node, kAXParentAttribute);
    }
    return false;
}

static bool secure(NSString *value) {
    if (!value.length) return false;
    return [value rangeOfString:@"secure|password|passcode|pin entry|verification code|one.time code"
        options:NSCaseInsensitiveSearch | NSRegularExpressionSearch].location != NSNotFound;
}

static bool textRole(NSString *role) {
    return [@[@"AXTextField", @"AXTextArea", @"AXComboBox", @"AXSearchField"] containsObject:role ?: @""];
}

static bool hasAXBool(AXUIElementRef element, CFStringRef key, bool fallback) {
    id value = axAttribute(element, key);
    return [value isKindOfClass:NSNumber.class] ? [value boolValue] : fallback;
}

static NSArray<NSString *> *labelsFor(AXUIElementRef element, AXUIElementRef window, AXTarget target) {
    __attribute__((objc_precise_lifetime)) id title = axAttribute(element, kAXTitleUIElementAttribute);
    AXUIElementRef titleElement = axElement(title);
    bool staticTitle = titleElement && belongsTo(titleElement, window, target) &&
        [axString(titleElement, kAXRoleAttribute) isEqualToString:@"AXStaticText"] &&
        !secure(axString(titleElement, kAXSubroleAttribute));
    return @[axString(element, kAXTitleAttribute) ?: @"", axString(element, kAXDescriptionAttribute) ?: @"",
        axString(element, CFSTR("AXPlaceholderValue")) ?: @"", axString(element, kAXHelpAttribute) ?: @"",
        staticTitle ? (axString(titleElement, kAXValueAttribute) ?: @"") : @""];
}

static bool safeRole(AXUIElementRef element, NSString *role, NSString *subrole, NSArray<NSString *> *labels) {
    if (!role.length || secure(role) || secure(subrole) || hasAXBool(element, CFSTR("AXProtectedContent"), false)) return false;
    for (NSString *label in labels) if (secure(label)) return false;
    return true;
}

static bool editable(AXUIElementRef element, NSString *role) {
    Boolean settable = false;
    return textRole(role) && AXUIElementIsAttributeSettable(element, kAXValueAttribute, &settable) == kAXErrorSuccess && settable;
}

static NSArray<NSString *> *actionsFor(AXUIElementRef element) {
    CFArrayRef actions = NULL;
    if (AXUIElementCopyActionNames(element, &actions) != kAXErrorSuccess) return @[];
    return CFBridgingRelease(actions);
}

static NSString *limited(NSString *value, NSUInteger max) {
    if (value.length <= max) return value;
    NSRange last = [value rangeOfComposedCharacterSequenceAtIndex:max - 1];
    return [value substringToIndex:NSMaxRange(last) > max ? last.location : max];
}

static void releaseLocator(napi_env env, void *locator, void *hint) {
    CFRelease(locator);
}

static void walkAX(AXTarget target, AXUIElementRef window, AXUIElementRef element,
    NSMutableArray *rows, int *budget, int depth) {
    if (depth > 24 || rows.count >= 160 || --*budget < 0) return;
    pid_t owner;
    if (AXUIElementGetPid(element, &owner) != kAXErrorSuccess || owner != target.pid ||
        hasAXBool(element, CFSTR("AXHidden"), false)) return;
    NSString *role = axString(element, kAXRoleAttribute);
    NSString *subrole = axString(element, kAXSubroleAttribute);
    NSArray *labels = labelsFor(element, window, target);
    if (!safeRole(element, role, subrole, labels)) return;
    NSArray *actions = actionsFor(element);
    bool enabled = hasAXBool(element, kAXEnabledAttribute, false);
    bool canEdit = enabled && editable(element, role);
    NSString *label = @"";
    for (NSString *found in labels) if (found.length) { label = found; break; }
    if (((enabled && (actions.count || textRole(role))) || [role isEqualToString:@"AXStaticText"]) &&
        belongsTo(element, window, target)) {
        NSMutableArray *actionNames = [NSMutableArray array];
        for (NSString *name in actions) {
            if (actionNames.count >= 24) break;
            if (name.length && name.length <= 256) [actionNames addObject:name];
        }
        NSMutableDictionary *row = [@{
            @"token": (__bridge id)element,
            @"refId": [NSString stringWithFormat:@"ax-%lu", rows.count + 1],
            @"role": limited(role, 256),
            @"enabled": @(enabled),
            @"focused": @(hasAXBool(element, kAXFocusedAttribute, false)),
            @"editable": @(canEdit),
            @"actionNames": actionNames,
        } mutableCopy];
        if (subrole.length) row[@"subrole"] = limited(subrole, 256);
        if (label.length) row[@"label"] = limited(label, 512);
        if (textRole(role)) row[@"value"] = limited(axString(element, kAXValueAttribute), 1024);
        [rows addObject:row];
    }
    for (id child in axArray(element, kAXChildrenAttribute, MAX(*budget, 0))) {
        AXUIElementRef node = axElement(child);
        if (node) walkAX(target, window, node, rows, budget, depth + 1);
        if (*budget <= 0 || rows.count >= 160) break;
    }
}

static NSString *axArgs(napi_env env, napi_callback_info args, size_t expected, napi_value *values, AXTarget *target) {
    size_t count = expected;
    if (napi_get_cb_info(env, args, &count, values, NULL, NULL) != napi_ok || count != expected ||
        napi_get_value_int32(env, values[0], &target->pid) != napi_ok ||
        napi_get_value_double(env, values[1], &target->start) != napi_ok ||
        napi_get_value_uint32(env, values[2], &target->windowId) != napi_ok || !target->windowId) return nil;
    target->getWindow = (AXWindowID)dlsym(RTLD_DEFAULT, "_AXUIElementGetWindow");
    if (!target->getWindow) return nil;
    return readString(env, values[3], 1024);
}

typedef enum { AxSnapshot, AxPress, AxSetValue, ListWindows, WindowOwner } AxOperation;
static pthread_mutex_t axLock = PTHREAD_MUTEX_INITIALIZER;
static atomic_uint_fast64_t actionEpoch;

@interface AxWork : NSObject
@property AxOperation operation;
@property AXTarget target;
@property uint64_t epoch;
@property (strong) NSString *bundle;
@property (strong) NSString *text;
@property (strong) id locator;
@property (strong) id result;
@property napi_async_work work;
@property napi_deferred deferred;
@end

@implementation AxWork
@end

static napi_value cancelAxActions(napi_env env, napi_callback_info args) {
    atomic_fetch_add(&actionEpoch, 1);
    return undefined(env);
}

static id snapshot(AXTarget target, NSString *bundle) {
    if (!targetLive(target, bundle)) return nil;
    __attribute__((objc_precise_lifetime)) id window = axWindow(target);
    if (!window) return nil;
    NSMutableArray *rows = [NSMutableArray array];
    int budget = 200;
    AXUIElementRef ref = axElement(window);
    walkAX(target, ref, ref, rows, &budget, 0);
    return targetLive(target, bundle) ? rows : nil;
}

static NSString *performAxAction(AxWork *job) {
    AXTarget target = job.target;
    NSString *bundle = job.bundle;
    AXUIElementRef element = axElement(job.locator);
    if (job.epoch != atomic_load(&actionEpoch) || !element || !targetLive(target, bundle)) return @"refused";
    __attribute__((objc_precise_lifetime)) id window = axWindow(target);
    if (!window || !belongsTo(element, axElement(window), target)) return @"refused";
    NSString *role = axString(element, kAXRoleAttribute);
    if (!safeRole(element, role, axString(element, kAXSubroleAttribute), labelsFor(element, axElement(window), target)) ||
        !hasAXBool(element, kAXEnabledAttribute, false) || hasAXBool(element, CFSTR("AXHidden"), false)) return @"refused";
    // Stop advances the epoch without waiting for AX. If dispatch already crossed this fence,
    // the session drains the in-flight Promise before acknowledging Stop.
    if (job.operation == AxPress) {
        if (![role isEqualToString:@"AXButton"] || ![actionsFor(element) containsObject:(__bridge NSString *)kAXPressAction] ||
            !targetLive(target, bundle) || job.epoch != atomic_load(&actionEpoch)) return @"refused";
        return axDispatchOutcome(AXUIElementPerformAction(element, kAXPressAction));
    }
    NSString *text = job.text;
    if (!editable(element, role) || !targetLive(target, bundle) || job.epoch != atomic_load(&actionEpoch)) return @"refused";
    AXError status = AXUIElementSetAttributeValue(element, kAXValueAttribute, (__bridge CFStringRef)text);
    if (status != kAXErrorSuccess) return axDispatchOutcome(status);
    return [axString(element, kAXValueAttribute) isEqualToString:text] ? @"confirmed" : @"unconfirmed";
}

static void executeAxWork(napi_env env, void *data) {
    @autoreleasepool {
        AxWork *job = (__bridge AxWork *)data;
        pthread_mutex_lock(&axLock);
        switch (job.operation) {
            case WindowOwner: job.result = findWindowOwner(job.target.windowId); break;
            case ListWindows: job.result = collectWindows(); break;
            case AxSnapshot: job.result = snapshot(job.target, job.bundle); break;
            case AxPress:
            case AxSetValue: job.result = performAxAction(job); break;
        }
        pthread_mutex_unlock(&axLock);
    }
}

static napi_value axResult(napi_env env, id value) {
    if ([value isKindOfClass:NSString.class]) return string(env, value);
    if ([value isKindOfClass:NSNumber.class]) {
        if (CFGetTypeID((__bridge CFTypeRef)value) == CFBooleanGetTypeID()) return boolean(env, [value boolValue]);
        return number(env, [value doubleValue]);
    }
    napi_value result;
    if ([value isKindOfClass:NSArray.class]) {
        napi_create_array(env, &result);
        uint32_t index = 0;
        for (id entry in value) napi_set_element(env, result, index++, axResult(env, entry));
        return result;
    }
    if ([value isKindOfClass:NSDictionary.class]) {
        napi_create_object(env, &result);
        for (NSString *key in value) napi_set_named_property(env, result, key.UTF8String, axResult(env, value[key]));
        return result;
    }
    AXUIElementRef locator = axElement(value);
    if (locator && napi_create_external(env, (void *)locator, releaseLocator, NULL, &result) == napi_ok) {
        CFRetain(locator);
        return result;
    }
    return undefined(env);
}

static void completeAxWork(napi_env env, napi_status status, void *data) {
    @autoreleasepool {
        AxWork *job = CFBridgingRelease(data);
        if (status == napi_ok) napi_resolve_deferred(env, job.deferred, axResult(env, job.result));
        else napi_reject_deferred(env, job.deferred, string(env, @"UNAVAILABLE_HOST"));
        napi_delete_async_work(env, job.work);
    }
}

static napi_value queueAxWork(napi_env env, napi_callback_info args, AxOperation operation) {
    @autoreleasepool {
        AxWork *job = [AxWork new];
        job.operation = operation;
        job.epoch = atomic_load(&actionEpoch);
        AXTarget target = {0};
        if (operation == WindowOwner) {
            size_t count = 1;
            napi_value window;
            if (napi_get_cb_info(env, args, &count, &window, NULL, NULL) != napi_ok || count != 1 ||
                napi_get_value_uint32(env, window, &target.windowId) != napi_ok || !target.windowId) goto invalid;
        } else if (operation != ListWindows) {
            napi_value values[6];
            bool action = operation != AxSnapshot;
            job.bundle = axArgs(env, args, operation == AxSetValue ? 6 : action ? 5 : 4, values, &target);
            if (!job.bundle) goto invalid;
            if (action) {
                void *locator = NULL;
                if (napi_get_value_external(env, values[4], &locator) != napi_ok || !locator) goto invalid;
                job.locator = (__bridge id)locator;
            }
            if (operation == AxSetValue && !(job.text = readString(env, values[5], 8192))) goto invalid;
        }
        job.target = target;
        napi_value promise;
        napi_deferred deferred;
        napi_async_work work;
        if (napi_create_promise(env, &deferred, &promise) != napi_ok) goto invalid;
        job.deferred = deferred;
        void *data = (__bridge_retained void *)job;
        if (napi_create_async_work(env, NULL, string(env, @"ComputerUseAX"), executeAxWork, completeAxWork, data, &work) == napi_ok) {
            job.work = work;
            if (napi_queue_async_work(env, work) == napi_ok) return promise;
            napi_delete_async_work(env, work);
        }
        CFRelease(data);
        napi_reject_deferred(env, deferred, string(env, @"UNAVAILABLE_HOST"));
        return promise;
    invalid:
        napi_throw_error(env, NULL, "UNAVAILABLE_HOST");
        return undefined(env);
    }
}

static napi_value windowOwner(napi_env env, napi_callback_info args) { return queueAxWork(env, args, WindowOwner); }
static napi_value listWindows(napi_env env, napi_callback_info args) { return queueAxWork(env, args, ListWindows); }
static napi_value axSnapshot(napi_env env, napi_callback_info args) { return queueAxWork(env, args, AxSnapshot); }
static napi_value axPress(napi_env env, napi_callback_info args) { return queueAxWork(env, args, AxPress); }
static napi_value axSetValue(napi_env env, napi_callback_info args) { return queueAxWork(env, args, AxSetValue); }

NAPI_MODULE_INIT() {
    napi_property_descriptor methods[] = {
        {"inspect", NULL, inspect, NULL, NULL, NULL, napi_default, NULL},
        {"cancelAxActions", NULL, cancelAxActions, NULL, NULL, NULL, napi_default, NULL},
        {"windowOwner", NULL, windowOwner, NULL, NULL, NULL, napi_default, NULL},
        {"children", NULL, children, NULL, NULL, NULL, napi_default, NULL},
        {"terminateWorker", NULL, terminateWorker, NULL, NULL, NULL, napi_default, NULL},
        {"verifyHostPeer", NULL, verifyHostPeer, NULL, NULL, NULL, napi_default, NULL},
        {"listWindows", NULL, listWindows, NULL, NULL, NULL, napi_default, NULL},
        {"ax_snapshot", NULL, axSnapshot, NULL, NULL, NULL, napi_default, NULL},
        {"ax_press", NULL, axPress, NULL, NULL, NULL, napi_default, NULL},
        {"ax_set_value", NULL, axSetValue, NULL, NULL, NULL, napi_default, NULL},
    };
    napi_define_properties(env, exports, sizeof(methods) / sizeof(*methods), methods);
    return exports;
}
