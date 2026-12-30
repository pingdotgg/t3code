#include <ApplicationServices/ApplicationServices.h>
#include <CoreFoundation/CoreFoundation.h>
#include <CoreGraphics/CoreGraphics.h>
#include <dispatch/dispatch.h>
#include <errno.h>
#include <signal.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <time.h>
#include <unistd.h>

typedef struct {
    uint64_t both;
    uint64_t held;
    uint64_t synced_at;
    uint64_t started_at;
    uint32_t idle_key_downs;
    bool armed;
} ModifierPairState;

/* A hold in progress when monitoring starts (or resumes) has unknown typing history. */
static void resync(ModifierPairState *state, uint64_t now, uint64_t flags, uint32_t key_downs) {
    state->held = flags & state->both;
    state->synced_at = now;
    state->started_at = 0;
    state->idle_key_downs = key_downs;
    state->armed = state->held == 0;
}

static bool pressed(ModifierPairState *state, uint64_t flags) {
    const uint64_t previous = state->held;
    state->held = flags & state->both;
    if (!state->held) state->armed = true;
    return state->armed && state->held == state->both && previous != state->both;
}

/* The tap can queue events before our initial sample. Don't replay an older release
 * that would re-arm a partially held shortcut. */
static bool on_flags(ModifierPairState *state, uint64_t flags, uint64_t timestamp) {
    if (timestamp <= state->synced_at) return false;
    if (!state->held) state->started_at = timestamp;
    return pressed(state, flags);
}

static bool no_typing_since(uint64_t start, uint64_t now, double seconds_since_key_down) {
    return now >= start && seconds_since_key_down > (double)(now - start) / NSEC_PER_SEC;
}

static bool on_poll(ModifierPairState *state, uint64_t flags, uint32_t key_downs) {
    const bool pair = pressed(state, flags);
    if (!state->held) state->idle_key_downs = key_downs;
    return pair && key_downs == state->idle_key_downs;
}

#ifndef T3_MODIFIER_PAIR_TEST

enum {
    FALLBACK_POLL_INTERVAL_NS = 20 * NSEC_PER_MSEC,
    FALLBACK_POLL_LEEWAY_NS = 2 * NSEC_PER_MSEC,
    FALLBACK_TAP_RETRY_TICKS = 250,
};

static ModifierPairState g_state;
static CFMachPortRef g_tap = NULL;
static CFRunLoopSourceRef g_tap_source = NULL;
static dispatch_source_t g_poll_timer = NULL;
static int g_poll_ticks = 0;

static uint32_t current_key_downs(void) {
    return CGEventSourceCounterForEventType(kCGEventSourceStateCombinedSessionState, kCGEventKeyDown);
}

static uint64_t current_flags(void) {
    return (uint64_t)CGEventSourceFlagsState(kCGEventSourceStateCombinedSessionState);
}

static void sync_modifiers(void) {
    const uint64_t now = clock_gettime_nsec_np(CLOCK_UPTIME_RAW);
    const uint64_t flags = current_flags();
    resync(&g_state, now, flags, current_key_downs());
}

static void emit_line(const char *line) {
    if (fputs(line, stdout) == EOF || fflush(stdout) == EOF) {
        _exit(0);
    }
}

/* Preflight without prompting so users without Input Monitoring or Accessibility
 * never see an unexpected macOS permission dialog. */
static bool can_use_event_tap(void) {
    return CGPreflightListenEventAccess() || AXIsProcessTrusted();
}

static void start_fallback_polling(void);

static void teardown_event_tap(void) {
    if (g_tap_source != NULL) {
        CFRunLoopRemoveSource(CFRunLoopGetMain(), g_tap_source, kCFRunLoopCommonModes);
        CFRelease(g_tap_source);
        g_tap_source = NULL;
    }
    if (g_tap != NULL) {
        CFMachPortInvalidate(g_tap);
        CFRelease(g_tap);
        g_tap = NULL;
    }
}

static CGEventRef event_tap_callback(
    CGEventTapProxy proxy,
    CGEventType type,
    CGEventRef event,
    void *user_info
) {
    (void)proxy;
    (void)user_info;

    if (type == kCGEventTapDisabledByTimeout || type == kCGEventTapDisabledByUserInput) {
        if (g_tap != NULL) {
            CGEventTapEnable(g_tap, true);
            sync_modifiers();
            if (!CGEventTapIsEnabled(g_tap)) {
                teardown_event_tap();
                start_fallback_polling();
            }
        }
        return event;
    }

    if (type == kCGEventFlagsChanged &&
        on_flags(&g_state, CGEventGetFlags(event), CGEventGetTimestamp(event))) {
        /* Match the script fallback. Check through dispatch, including system shortcuts
         * like Command-Tab, without subscribing to individual keystrokes. */
        const double elapsed = CGEventSourceSecondsSinceLastEventType(
            kCGEventSourceStateCombinedSessionState, kCGEventKeyDown);
        if (no_typing_since(g_state.started_at, clock_gettime_nsec_np(CLOCK_UPTIME_RAW), elapsed)) {
            emit_line("trigger\n");
        }
    }
    return event;
}

static bool install_event_tap(void) {
    if (!can_use_event_tap()) {
        return false;
    }
    const CGEventMask mask = CGEventMaskBit(kCGEventFlagsChanged);
    CFMachPortRef tap = CGEventTapCreate(
        kCGSessionEventTap,
        kCGHeadInsertEventTap,
        kCGEventTapOptionListenOnly,
        mask,
        event_tap_callback,
        NULL
    );
    if (tap == NULL) {
        return false;
    }
    CFRunLoopSourceRef source = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, tap, 0);
    if (source == NULL) {
        CFMachPortInvalidate(tap);
        CFRelease(tap);
        return false;
    }
    g_tap = tap;
    g_tap_source = source;
    CFRunLoopAddSource(CFRunLoopGetMain(), source, kCFRunLoopCommonModes);
    CGEventTapEnable(tap, true);
    if (!CGEventTapIsEnabled(tap)) {
        teardown_event_tap();
        return false;
    }
    return true;
}

static void stop_fallback_polling(void) {
    if (g_poll_timer != NULL) {
        dispatch_source_cancel(g_poll_timer);
        dispatch_release(g_poll_timer);
        g_poll_timer = NULL;
    }
}

static void start_fallback_polling(void) {
    if (g_poll_timer != NULL) {
        return;
    }
    g_poll_ticks = 0;
    dispatch_source_t timer =
        dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, 0, dispatch_get_main_queue());
    if (timer == NULL) {
        _exit(1);
    }
    dispatch_source_set_timer(
        timer,
        dispatch_time(DISPATCH_TIME_NOW, FALLBACK_POLL_INTERVAL_NS),
        FALLBACK_POLL_INTERVAL_NS,
        FALLBACK_POLL_LEEWAY_NS
    );
    dispatch_source_set_event_handler(timer, ^{
        const uint64_t flags = current_flags();
        if (on_poll(&g_state, flags, current_key_downs())) {
            emit_line("trigger\n");
        }
        g_poll_ticks++;
        if (g_poll_ticks >= FALLBACK_TAP_RETRY_TICKS) {
            g_poll_ticks = 0;
            if (install_event_tap()) {
                sync_modifiers();
                stop_fallback_polling();
            }
        }
    });
    g_poll_timer = timer;
    dispatch_resume(timer);
}

static bool parse_mask(const char *raw, uint64_t *out) {
    if (raw == NULL || raw[0] == '\0' || raw[0] == '-') {
        return false;
    }
    errno = 0;
    char *end = NULL;
    unsigned long long parsed = strtoull(raw, &end, 0);
    if (errno != 0 || end == raw || *end != '\0' || parsed == 0) {
        return false;
    }
    *out = (uint64_t)parsed;
    return true;
}

static void watch_parent_exit(pid_t parent_pid) {
    if (parent_pid <= 1) {
        _exit(0);
    }
    dispatch_source_t proc_source = dispatch_source_create(
        DISPATCH_SOURCE_TYPE_PROC,
        (uintptr_t)parent_pid,
        DISPATCH_PROC_EXIT,
        dispatch_get_main_queue()
    );
    if (proc_source == NULL) _exit(1);
    dispatch_source_set_event_handler(proc_source, ^{
        _exit(0);
    });
    /* The parent can exit before libdispatch finishes registering the source. */
    dispatch_source_set_registration_handler(proc_source, ^{
        if (getppid() != parent_pid) _exit(0);
    });
    dispatch_resume(proc_source);
}

static void handle_exit_signal(int sig) {
    (void)sig;
    _exit(0);
}

int main(int argc, char **argv) {
    uint64_t left = 0;
    uint64_t right = 0;
    if (argc != 3 || !parse_mask(argv[1], &left) || !parse_mask(argv[2], &right)) {
        return 64;
    }

    setvbuf(stdout, NULL, _IOLBF, 0);
    signal(SIGPIPE, SIG_IGN);
    signal(SIGTERM, handle_exit_signal);
    signal(SIGINT, handle_exit_signal);

    const pid_t parent_pid = getppid();
    watch_parent_exit(parent_pid);

    g_state.both = left | right;
    if (!install_event_tap()) start_fallback_polling();
    sync_modifiers();

    emit_line("ready\n");
    CFRunLoopRun();
    return 0;
}

#endif
