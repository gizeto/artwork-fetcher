# Guidelines

- Choose the simplest solution that fully meets the request; keep code, tests, and documentation concise.
- Keep changes focused. Avoid unrelated refactoring, speculative features, and unnecessary dependencies.
- Follow existing patterns. Add abstractions or configuration only when they clearly simplify the current task.
- Focus documentation on setup, usage, and essential caveats. Include implementation details only when requested or needed to explain behavior.
- Add code comments only to explain non-obvious intent or constraints.
- Do not use real titles and release group names in tests - use generic replacements instead.

## Validation

- Add or update tests for changed behavior and bug fixes. Test observable behavior and relevant failure cases.
- Run tests relevant to the change. Run the full suite from the repository root when changes span multiple components.
- For documentation-only changes, verify accuracy and run `git diff --check`; application tests are unnecessary.

## Implementation and review

- Delegate independent subtasks to subagents when useful.
- Give agents editing the same worktree separate file ownership.
- After implementation and relevant checks, the coordinating agent must spawn a separate review subagent to inspect the combined task diff before reporting completion.
- Reviewers must check for bugs, regressions, and missing tests without editing files or spawning additional reviewers. Implementation subagents report back to the coordinator instead of starting their own reviews.
- Resolve actionable findings, rerun affected checks, and request another review of substantive fixes.
- In the final response, summarize changes, validation performed (or why it was skipped), and remaining findings or limitations.
