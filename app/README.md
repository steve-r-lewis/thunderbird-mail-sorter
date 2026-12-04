# Auto Hierarchical Sorter v3.6.3

## Release Notes (v3.6.3)
- **Serialized Context Menu Registration (`menuRebuildQueue`):** Prevents concurrent `rebuildContextMenus()` calls from `initExtension()`, `onInstalled`, `onStartup`, and `storage.onChanged` from racing on `browser.menus.removeAll()` / `browser.menus.create()` and colliding on duplicate menu IDs.
