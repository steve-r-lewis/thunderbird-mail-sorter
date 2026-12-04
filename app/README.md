# Auto Hierarchical Sorter v3.5.6

## Release Notes (v3.5.6)
- **Use `folder.id` (`MailFolderId`) in Folder Deletion & Subfolder Lookup:** Passes `folder.id || folder` to `browser.folders.delete()` and `browser.folders.getSubFolders()` inside `pruneEmptyBranches` for compatibility with Thunderbird 121+ where `folders.delete()` requires a `MailFolderId`.
