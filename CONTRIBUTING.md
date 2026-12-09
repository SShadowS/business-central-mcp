# Contributing

Thanks for helping. A few things about how PRs get checked here.

- CI runs typecheck and the unit tests (`npm run typecheck`, `npx vitest run`). Please run both before you push.
- The integration suite needs a live Business Central container, so CI cannot run it. Before I merge, I run `npm run verify-pr -- <PR number>` against my BC 28 container. It tests the PR head as it is (nothing is merged, so the head must already contain current `master`) and posts a `verify (Cronus28)` status on the PR. Merging requires that status.
- In the PR description, please say whether you ran the integration suite (`npx vitest run --config vitest.integration.config.ts`) and against which BC version. If you cannot run it, say so; I will.
- Your PR head needs to contain current `master`. If it falls behind, rebase or use "Update branch" and I will verify again. Any new push needs a new verification.
- Protocol behavior is checked against the decompiled BC source, not assumptions. If your change touches the wire protocol, name the BC class or file that confirms it.
