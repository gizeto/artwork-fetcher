# Guidelines

- Prefer simple, focused changes that follow existing patterns. Avoid speculative features, unrelated refactors, and unnecessary dependencies.
- Keep documentation to setup, usage, and essential caveats unless more detail is needed. Comment only on non-obvious intent or constraints.
- Use fictional titles and URLs in tests.

## Validation

- Cover behavior changes and bug fixes with tests for observable outcomes and relevant failures.
- Run affected tests. For changes across components, run `npm test` from the repository root.
- For documentation-only changes, verify accuracy and run `git diff --check`. Skip application tests.

## Review

- Delegate independent work when useful. Assign each file to one editor per worktree.
- After implementation and checks, the coordinator must have a separate subagent review the combined diff for bugs, regressions, and missing tests. Reviewers make no edits. Only the coordinator starts reviews.
- Address actionable findings, rerun affected checks, and request another review for substantive fixes.
- Report changes, checks run or skipped (with reasons), and any remaining findings or limitations.
