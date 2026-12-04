# Auto Hierarchical Sorter v3.5.8

## Release Notes (v3.5.8)
- **Fresh Live Folder Lookup & Detailed Diagnostics in `pruneEmptyBranches`:** Re-resolves the live folder handle from the account tree right before `browser.folders.delete()` and includes `id` and `type` in any warning report if Thunderbird rejects deletion.
