# Auto Hierarchical Sorter v3.6.2

## Release Notes (v3.6.2)
- **Fixed Background Script Regex Syntax Error:** Escaped the `/` character inside the `sanitizeFolderSegment` regular expression (`/[<>:"\/\\|?*\x00-\x1f]+/g`) which had prevented `background.js` from loading and registering the `folder_pane` right-click context menu in `v3.6.0`/`v3.6.1`.
- **Lifecycle Menu Registration:** Added explicit `browser.runtime.onInstalled` and `browser.runtime.onStartup` listeners alongside `initExtension()` so context menus always rebuild cleanly upon extension update or Thunderbird startup.
