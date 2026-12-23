# Eval Failure Log

**Rule:** log only real failures from real runs. Each entry links to its run artifact. **No entries yet: no evaluation has been run (R02, 2026-12-23).**

## Template

```
### F-<nnn>: <short title>
- Date (IST):
- Run artifact: eval/results/<file>.json   (git SHA: <sha>, model: <id>)
- Suite / case: A-<intent id> | B<nn> | C<nn>
- Symptom: what the checker reported (metric, values)
- Transcript / trace excerpt: <tool calls, error codes; no secrets>
- Root cause: policy | search/ranking | prompt | agent loop | contract | infra | test bug
- Severity: violation (safety) | task failure | latency/cost | flaky
- Fix: what changed (file/function, decision-log id if any)
- Verification: re-run artifact(s) and result (e.g., 3/3 pass)
- Walkthrough-ready one-liner: "<failure> → <change> → <result>"
```

## Entries

*(none yet)*
