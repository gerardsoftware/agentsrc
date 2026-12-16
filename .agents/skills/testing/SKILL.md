---
name: testing
description: Decide which tests are worth keeping, write tests that detect meaningful faults, and verify behavioral changes. Use when implementing features, fixing bugs, writing or reviewing tests, or auditing test suites.
---

# Testing

Optimize for confidence, not coverage. Permanent tests must justify their execution and maintenance costs.

## Select Valuable Tests

Before adding or retaining a test, identify:

- The concrete, plausible production fault it detects.
- The consequences of that fault reaching production.
- Why existing tests, types, schemas, or static analysis would not catch it.
- Whether a failure warrants an engineering response.

Prioritize core behavior, domain invariants, data integrity, persistence, migrations, security boundaries, state transitions, concurrency, synchronization, failure handling, recovery, integration contracts, and explicit performance constraints.

Omit tests of language or framework guarantees, trivial wrappers, incidental implementation details, cosmetic presentation, inconsequential edge cases, and behavior already protected elsewhere. Test a UI or dependency contract when its failure is consequential, not simply because it exists.

A test can detect a real fault and still not be worth maintaining. Zero new permanent tests is a valid outcome.

## Verify Changes

Verify every meaningful behavioral change. For bug fixes, reproduce the failure and demonstrate the correction when practical.

Use the cheapest convincing evidence: existing tests, temporary reproduction scripts or tests, static analysis, runtime traces, visual comparisons, or end-to-end scenarios. Proof does not have to become a permanent test. Retain temporary verification only if it meets the selection criteria; otherwise remove it.

## Write Tests

Choose the cheapest boundary that reliably exposes the fault. Use unit tests for isolated rules, integration tests for interactions, and end-to-end tests for workflows requiring the complete system. Prefer a real integration test over a heavily mocked unit test when it provides better confidence at lower cost. Cover a behavior at multiple boundaries only when each protects against a distinct consequential fault.

Exercise the real behavior responsible for the fault. Assert observable outcomes, state changes, and meaningful side effects. Test configuration through its effects and agent instructions through resulting behavior. Assert interactions only when they are themselves a contract.

Derive expected results independently from the specification or domain rules. Use concrete values or independently derived invariants. Never compute expectations using the production logic under test or merely confirm that a mock returns its configured value.

Prefer real dependencies when practical, deterministic, and inexpensive. Substitute the narrowest necessary boundary for external I/O, cost, nondeterminism, availability, or destructive effects. Preserve contract-relevant behavior, errors, and side effects with realistic, valid fixtures. Prefer behavioral fakes to chains of interaction mocks; check reusable fakes against the real contract where divergence matters.

Keep setup direct and test support outside production code. Introduce production abstractions only when they serve production needs. Extend existing tests when clear; parameterize distinct behaviors rather than equivalent inputs. Use snapshots only for meaningful output contracts.

Control time, randomness, and external inputs. Await observable completion instead of sleeping. Isolate mutable state and clean up resources. Keep execution and setup costs low.

## Establish Fault Detection

A passing test is not evidence that it catches its intended fault. For a regression test, show that it fails against the faulty behavior and passes against the correction whenever practical.

When fault detection is uncertain, temporarily introduce a plausible fault and check that the test fails for the expected reason. If it survives, strengthen or replace it only when the fault warrants protection. Restore every temporary mutation and remove temporary instrumentation.

## Review and Maintain Tests

When auditing, pruning, or performance-tuning existing tests, read [Review Existing Tests](references/review-existing-tests.md).

Preserve meaningful regression protection. Fix valuable flaky tests at their cause; remove low-value flaky tests. Never weaken assertions or conceal failures with retries, longer timeouts, or arbitrary delays just to pass CI.

## Completion

Verify the intended behavior and run the relevant checks. Confirm that new permanent tests meet the selection criteria and detect their intended faults. Remove temporary verification artifacts. Report material evidence and limitations without inventing coverage obligations.
