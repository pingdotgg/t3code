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

int main(void) {
    test_event_tap_state_machine();
    test_fallback_polled_state_machine();
    return 0;
}
