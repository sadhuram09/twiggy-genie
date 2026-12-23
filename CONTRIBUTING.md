# Contributing

This is a time-boxed competition project, but every change follows the same bar.

1. **Branch from `main`.** Keep each change scoped to one milestone task.
2. **Run `pnpm check` before pushing:** typecheck, lint, format check, unit tests and build. Run `pnpm test:integration` with a PostgreSQL `TEST_DATABASE_URL` when you touch database code.
3. **Safety rules live in code.** Diet, allergen, availability, budget and confirmation rules belong in the shared domain and policy modules, never only in prompts or UI.
4. **No secrets, no dataset.** Never commit `.env` files, tokens, keys, raw dataset files or eval traces with credentials. Review staged files with `git diff --cached --stat` before committing.
5. **Truthful docs.** Mark a feature as implemented only when it is merged and tested. Never add invented results, screenshots or compatibility claims.
6. **Decisions.** A change to an architectural decision gets a new entry in `docs/DECISION_LOG.md`, with the evidence.
