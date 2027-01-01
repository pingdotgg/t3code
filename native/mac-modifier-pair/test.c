#define T3_MODIFIER_PAIR_TEST
#include "main.c"

#include <assert.h>

enum { left = 0x2, right = 0x4, both = left | right };

static void test_brief_overlap(void) {
    ModifierPairState state = {.both = both};
    resync(&state, 0, 0, 0);
    assert(!on_flags(&state, left, 100));
    assert(on_flags(&state, both, 101));
    assert(no_typing_since(state.started_at, 120, 1));
    assert(!on_flags(&state, both, 102));
    assert(!on_flags(&state, right, 103));
    assert(!on_flags(&state, 0, 104));
    assert(on_flags(&state, both, 105));
}

/* Delayed delivery must not hide typing between Shifts or a subsequent key-down. */
static void test_queued_typing(void) {
    ModifierPairState state = {.both = both};
    resync(&state, 0, 0, 0);
    assert(!on_flags(&state, left, 100 * NSEC_PER_MSEC));
    assert(on_flags(&state, both, 120 * NSEC_PER_MSEC));
    assert(!no_typing_since(state.started_at, 150 * NSEC_PER_MSEC, 0.040));
    assert(!no_typing_since(state.started_at, 150 * NSEC_PER_MSEC, 0.010));
    assert(no_typing_since(state.started_at, 150 * NSEC_PER_MSEC, 0.060));
}

static void test_resync_with_queued_release(void) {
    ModifierPairState state = {.both = both};
    resync(&state, 100, left, 10);
    assert(!on_flags(&state, 0, 95));
    assert(!on_flags(&state, both, 105));
    assert(!on_flags(&state, 0, 110));
    assert(on_flags(&state, both, 115));
}

static void test_polling_after_tap_failure(void) {
    ModifierPairState state = {.both = both};
    resync(&state, 100, right, 10);
    assert(!on_poll(&state, both, 10));
    assert(!on_poll(&state, 0, 10));
    /* Shift + letter within a single poll must still suppress the overlap (#42474). */
    assert(!on_poll(&state, left, 11));
    assert(!on_poll(&state, both, 11));
    assert(!on_poll(&state, 0, 11));
    assert(on_poll(&state, both, 11));
    assert(!on_poll(&state, both, 11));
}

int main(void) {
    test_brief_overlap();
    test_queued_typing();
    test_resync_with_queued_release();
    test_polling_after_tap_failure();
    return 0;
}
