# Auto Hierarchical Sorter v3.5.7

## Release Notes (v3.5.7)
- **Fallback Handle & Diagnostic Logging in `pruneEmptyBranches`:** Attempts `browser.folders.delete(folder.id)` first, retries with the `folder` object handle if needed, and includes `folder.id` in warning reports if Thunderbird rejects deletion.
