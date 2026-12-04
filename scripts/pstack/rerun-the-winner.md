**Rerun the winner.** The run that picks a winner overstates its gain. When [ASRI re-ran 150 prompt edits](https://agent-sciences.org/blog/ams/) that had beaten their parents, only 22% still beat them by at least one standard error. These rules hold through every step below:

- Before you trust a gap, measure the unchanged code (or the control) twice, in separate runs. The difference between those two runs is the noise floor. A median or a bootstrap inside one run cannot see drift between runs.
- Launch the control together with the change or variant it is compared with. A control from an earlier batch can fake a gap.
- Before you keep a change for its gain, or promote a variant, rerun it in a fresh run that alternates it with its parent or control. Keep it only if the gain holds there, and report the number from that run. A simplification kept because it holds the number must hold it in that run, not beat it.
