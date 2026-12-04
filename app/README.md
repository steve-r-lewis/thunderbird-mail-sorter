# Auto Hierarchical Sorter v3.6.1

## Release Notes (v3.6.1 — Controlled Incremental Passes for 10k–50k Inboxes)
- **Max Messages Per Run (`maxMessagesPerRun`):** Added a configurable cap in **Settings → Section 1** (`0` = Unlimited, or e.g. `2000` / `5000`) that limits how many sortable emails are processed in a single run after Active Mail Guards are applied.
- **Deferred Count Reporting & Undo Compatibility:** Reports how many eligible messages were deferred to subsequent runs in both the **Dry-Run Preview** banner and **Activity Log**, and scales the undo journal limit up to `5,000` entries when `maxMessagesPerRun` is used.
