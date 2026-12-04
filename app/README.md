# Auto Hierarchical Sorter v3.4.0

## New in v3.4.0
- **Centralised Error & Warning Reporting (`reportIssue`):** Records errors, partial batch-move failures, and skipped folder deletions into `activityLog` and surfaces an alert banner in both the toolbar popup (`popup.html`) and the Preview, Filter Exporter & Activity Log tab (`dashboard.html`).
- **Exact Batch Accounting:** `moveMessagesInChunks` reports exact moved vs. failed counts across Sort, Unsort, Merge, and Undo passes.
