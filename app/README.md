# Auto Hierarchical Sorter v3.6.5

## Release Notes (v3.6.5)
- **Newsletters keep their own folder:** Mail sent through a newsletter or mailing platform (Substack, Beehiiv, Kajabi, Patreon and others) is filed under the author, e.g. `/Inbox/Grace Blakeley`, instead of a brand that happened to share one subject phrase (previously Grace Blakeley's newsletter landed under Amazon). A relay sender is now linked to another brand only when at least two of its emails, and at least half of them, point at that brand. A phrase that is just the sender's own name, or your own name in `To:`, no longer counts.
- **Built-in relay platforms:** Common newsletter and bulk-mail platforms are always treated as relays, even if your saved relay list is older.
- **Cleaner sender names:** "Author from Publication" becomes "Author", and "(via Patreon)" suffixes are dropped.
- **No more near-duplicate folders:** Folder names that differ only in case, spacing, punctuation or a plural "s" share one folder (e.g. `Grace-Blakeley` / `Grace Blakeley`, `Smallholdings-For-Sale` / `Smallholdingsforsale`). The Filter Exporter also merges duplicate brands.
- **Safe folder names:** New folder names use plain ASCII letters, digits, spaces, dots, hyphens and underscores, at most 40 characters. Accents are folded, apostrophes dropped, "&" becomes "and", and emoji, flags and brackets are removed. A name with nothing usable left is skipped, so those emails stay where they are.

## Release Notes (v3.6.4)
- **Plan-then-execute sort:** The whole run is planned in memory first, every destination folder is created before any email moves, and each email is moved exactly once.
- **Pre-flight folder-creation check:** A live run first creates and deletes a test folder under the target; if Thunderbird refuses, the run stops with nothing moved.
- **Folder-creation circuit breaker:** Retries, cool-downs and an automatic abort (with clean-up of empty folders created this run) when Thunderbird stops creating folders.
- **Stricter subject-topic folders (Pass 2):** Built-in stop words, path-context filtering, coverage limits and at most 6 topics per folder.
- **Last Run Report:** New dashboard card showing status, counts per stage, timings, checks, warnings, refused folders and the folders a run would create.
- **Fix:** Large inboxes (12K+ emails) no longer abort with "An unexpected error occurred"; failures are reported with the stage they happened in.

## Release Notes (v3.6.3)
- **Serialized Context Menu Registration (`menuRebuildQueue`):** Prevents concurrent `rebuildContextMenus()` calls from `initExtension()`, `onInstalled`, `onStartup`, and `storage.onChanged` from racing on `browser.menus.removeAll()` / `browser.menus.create()` and colliding on duplicate menu IDs.
