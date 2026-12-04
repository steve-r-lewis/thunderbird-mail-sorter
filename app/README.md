# Auto Hierarchical Sorter v3.2.0

## New in v3.2.0
1. **Debounced Settle Delay (`settleDelaySeconds`, default 20s):** Waits for multi-account mail fetch bursts to finish settling before executing a single clean sort pass.
2. **Optional Quiet-Hours Window (`quietHoursStart` – `quietHoursEnd`):** Defers automatic incoming sorting during active work hours (or overnight windows) and flushes queued Inboxes automatically as soon as quiet hours end, with a **Run Queued Inbox(es) Now** override button in the toolbar popup.
