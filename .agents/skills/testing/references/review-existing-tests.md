# Review Existing Tests

For each test, identify the behavior protected, a plausible fault, its consequences, and existing protection. Classify it as keep, improve, consolidate, move, or remove.

- Remove obsolete or low-value tests without requiring replacement coverage.
- For redundant tests, demonstrate that surviving tests catch the relevant faults. Matching code coverage alone does not establish redundancy.
- For uncertain fault detection, temporarily introduce a representative fault and run the candidate and surviving tests. A surviving mutation does not prove that a test protects nothing else. Consider other behavioral guarantees before removal.
- Move tests to cheaper boundaries only when the new boundary preserves meaningful protection.
- Measure execution and setup costs before performance-driven changes. Compare equivalent runs before and after.
- Check suspected isolation problems by running tests individually, in a different order, or repeatedly as appropriate. Investigate shared state and timing rather than hiding failures with retries.
- Replace runtime tests with static guarantees where those guarantees actually cover the fault.
- Preserve required project checks and contractual coverage obligations.

Run the relevant surviving suite, restore temporary mutations, and report material protection changes, observed performance improvements, and remaining uncertainty.
