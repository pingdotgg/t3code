#define T3_MODIFIER_PAIR_TEST
#include "main.c"

#include <assert.h>

static void test_event_tap_state_machine(void) {
    const uint64_t left = 0x2;
    const uint64_t right = 0x4;
    const uint64_t both = left | right;
    ModifierPairState state;

    /* Idle typing while neither modifier is held does not suppress a deliberate chord. */
    modifier_pair_init(&state, both, 0, 0);
    modifier_pair_on_key_down(&state);
    modifier_pair_on_key_down(&state);
    assert(!modifier_pair_on_flags_event(&state, left));
    assert(modifier_pair_on_flags_event(&state, both));
    assert(!modifier_pair_on_flags_event(&state, both));
    assert(!modifier_pair_on_flags_event(&state, left));
    assert(!modifier_pair_on_flags_event(&state, 0));

    /* Simultaneous press from idle triggers once. */
    assert(modifier_pair_on_flags_event(&state, both));
    assert(!modifier_pair_on_flags_event(&state, 0));

    /* Rolled Shift while typing a capital letter must not trigger (#42474),
     * even when all events arrive queued in one burst. */
    assert(!modifier_pair_on_flags_event(&state, left));
    modifier_pair_on_key_down(&state);
    assert(!modifier_pair_on_flags_event(&state, both));
    assert(!modifier_pair_on_flags_event(&state, right));
    assert(!modifier_pair_on_flags_event(&state, 0));

    /* After releasing both, the next deliberate chord triggers again. */
    assert(!modifier_pair_on_flags_event(&state, right));
    assert(modifier_pair_on_flags_event(&state, both));
    assert(!modifier_pair_on_flags_event(&state, 0));
}

static void test_fallback_polled_state_machine(void) {
    const uint64_t left = 0x2;
    const uint64_t right = 0x4;
    const uint64_t both = left | right;
    ModifierPairState state;

    /* Idle polls advance the baseline; a deliberate chord then triggers once. */
    modifier_pair_init(&state, both, 0, 10);
    assert(!modifier_pair_update_polled(&state, 0, 50));
    assert(!modifier_pair_update_polled(&state, left, 50));
    assert(modifier_pair_update_polled(&state, both, 50));
    assert(!modifier_pair_update_polled(&state, both, 50));
    assert(!modifier_pair_update_polled(&state, 0, 50));

    /* Left Shift + letter typed within the same poll interval must still suppress (#42474). */
    assert(!modifier_pair_update_polled(&state, left, 51));
    assert(!modifier_pair_update_polled(&state, both, 51));
    assert(!modifier_pair_update_polled(&state, right, 51));
    assert(!modifier_pair_update_polled(&state, 0, 51));

    /* After full release, the next deliberate chord triggers again. */
    assert(!modifier_pair_update_polled(&state, right, 51));
    assert(modifier_pair_update_polled(&state, both, 51));
}

static void test_tap_to_polling_handover(void) {
    const uint64_t left = 0x2;
    const uint64_t right = 0x4;
    const uint64_t both = left | right;
    ModifierPairState state;

    /* Left Shift + letter, then the tap dies and polling takes over with the
     * post-typing counter as baseline: rolling onto right Shift must not trigger. */
    modifier_pair_init(&state, both, 0, 10);
    assert(!modifier_pair_on_flags_event(&state, left));
    modifier_pair_on_key_down(&state);
    modifier_pair_resync(&state, left, 11);
    assert(!modifier_pair_update_polled(&state, both, 11));
    assert(!modifier_pair_update_polled(&state, right, 11));
    assert(!modifier_pair_update_polled(&state, 0, 11));

    /* After full release the next deliberate chord triggers. */
    assert(modifier_pair_update_polled(&state, both, 11));
}

static void test_letter_lost_before_tap_install(void) {
    const uint64_t left = 0x2;
    const uint64_t right = 0x4;
    const uint64_t both = left | right;
    ModifierPairState state;

    /* Left Shift held at startup and a letter typed before the tap existed:
     * the resync after installing the tap must keep rolling onto right Shift quiet. */
    modifier_pair_init(&state, both, left, 10);
    modifier_pair_resync(&state, left, 11);
    assert(!modifier_pair_on_flags_event(&state, both));
    assert(!modifier_pair_on_flags_event(&state, 0));
    assert(modifier_pair_on_flags_event(&state, both));
}

int main(void) {
    test_event_tap_state_machine();
    test_fallback_polled_state_machine();
    test_tap_to_polling_handover();
    test_letter_lost_before_tap_install();
    return 0;
}
