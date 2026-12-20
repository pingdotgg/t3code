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
#include <unistd.h>

typedef struct {
    uint64_t both;
    bool active;
    bool any_down;
    bool key_typed;
    uint32_t idle_key_downs;
} ModifierPairState;

static void modifier_pair_init(
    ModifierPairState *state,
    uint64_t both,
    uint64_t initial_flags,
    uint32_t initial_key_downs
) {
    const uint64_t masked = initial_flags & both;
    state->both = both;
    state->any_down = masked != 0;
    state->active = masked == both;
    state->key_typed = false;
    state->idle_key_downs = initial_key_downs;
}

/* Event-tap path: modifier and key-down events arrive in strict event order, so
 * brief scheduling delays cannot lose typing that happened between modifier presses. */
static void modifier_pair_on_key_down(ModifierPairState *state) {
    if (state->any_down) {
        state->key_typed = true;
    }
}

static bool modifier_pair_on_flags_event(ModifierPairState *state, uint64_t flags) {
    const uint64_t masked = flags & state->both;
    const bool any_down = masked != 0;
    const bool pressed = masked == state->both;
    const bool triggered = pressed && !state->active && !state->key_typed;
    state->active = pressed;
    state->any_down = any_down;
    if (!any_down) {
        state->key_typed = false;
    }
    return triggered;
}

/* Fallback polling path (used only when Input Monitoring/Accessibility is not granted):
 * keeps the last fully-released key-down baseline so Shift+letter within one poll suppresses. */
static bool modifier_pair_update_polled(
    ModifierPairState *state,
    uint64_t flags,
    uint32_t key_downs
) {
    const uint64_t masked = flags & state->both;
    const bool pressed = masked == state->both;
    const bool triggered = pressed && !state->active && !state->key_typed &&
        key_downs == state->idle_key_downs;
    state->active = pressed;
    state->any_down = masked != 0;
    if (masked == 0) {
        state->idle_key_downs = key_downs;
        state->key_typed = false;
    }
    return triggered;
}

/* Events may have been missed (tap disabled, or switching between tap and polling): while
 * either modifier is still held, suppress until both are released, as a typed key would. */
static void modifier_pair_resync(ModifierPairState *state, uint64_t flags, uint32_t key_downs) {
    modifier_pair_init(state, state->both, flags, key_downs);
    state->key_typed = state->any_down;
}

#ifndef T3_MODIFIER_PAIR_TEST

enum {
    FALLBACK_POLL_INTERVAL_NS = 50ULL * 1000ULL * 1000ULL,
    FALLBACK_POLL_LEEWAY_NS = 5ULL * 1000ULL * 1000ULL,
    FALLBACK_TAP_RETRY_TICKS = 100,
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
        modifier_pair_resync(&g_state, current_flags(), current_key_downs());
        if (g_tap != NULL) {
            CGEventTapEnable(g_tap, true);
            if (!CGEventTapIsEnabled(g_tap)) {
                teardown_event_tap();
                start_fallback_polling();
            }
        }
        return event;
    }

    if (type == kCGEventKeyDown) {
        modifier_pair_on_key_down(&g_state);
    } else if (type == kCGEventFlagsChanged) {
        if (modifier_pair_on_flags_event(&g_state, (uint64_t)CGEventGetFlags(event))) {
            emit_line("trigger\n");
        }
    }
    return event;
}

static bool install_event_tap(void) {
    if (!can_use_event_tap()) {
        return false;
    }
    const CGEventMask mask = CGEventMaskBit(kCGEventFlagsChanged) | CGEventMaskBit(kCGEventKeyDown);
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
        const uint32_t key_downs = current_key_downs();
        if (modifier_pair_update_polled(&g_state, current_flags(), key_downs)) {
            emit_line("trigger\n");
        }
        g_poll_ticks++;
        if (g_poll_ticks >= FALLBACK_TAP_RETRY_TICKS) {
            g_poll_ticks = 0;
            if (install_event_tap()) {
                modifier_pair_resync(&g_state, current_flags(), current_key_downs());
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
    if (proc_source != NULL) {
        dispatch_source_set_event_handler(proc_source, ^{
            _exit(0);
        });
        dispatch_resume(proc_source);
    }
    if (getppid() != parent_pid || getppid() == 1) {
        _exit(0);
    }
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

    modifier_pair_init(&g_state, left | right, current_flags(), current_key_downs());
    if (install_event_tap()) {
        /* Keys typed while the tap was being created never reached the callback. */
        modifier_pair_resync(&g_state, current_flags(), current_key_downs());
    } else {
        start_fallback_polling();
    }

    emit_line("ready\n");
    CFRunLoopRun();
    return 0;
}

#endif
