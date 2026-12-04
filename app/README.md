# Auto Hierarchical Sorter v3.6.4

## Release Notes (v3.6.4)
- **Plan-then-execute sort:** The whole run is planned in memory first, every destination folder is created before any email moves, and each email is moved exactly once.
- **Pre-flight folder-creation check:** A live run first creates and deletes a test folder under the target; if Thunderbird refuses, the run stops with nothing moved.
- **Folder-creation circuit breaker:** Retries, cool-downs and an automatic abort (with clean-up of empty folders created this run) when Thunderbird stops creating folders.
- **Stricter subject-topic folders (Pass 2):** Built-in stop words, path-context filtering, coverage limits and at most 6 topics per folder.
- **Last Run Report:** New dashboard card showing status, counts per stage, timings, checks, warnings, refused folders and the folders a run would create.
- **Fix:** Large inboxes (12K+ emails) no longer abort with "An unexpected error occurred"; failures are reported with the stage they happened in.

## Release Notes (v3.6.3)
- **Serialized Context Menu Registration (`menuRebuildQueue`):** Prevents concurrent `rebuildContextMenus()` calls from `initExtension()`, `onInstalled`, `onStartup`, and `storage.onChanged` from racing on `browser.menus.removeAll()` / `browser.menus.create()` and colliding on duplicate menu IDs.
