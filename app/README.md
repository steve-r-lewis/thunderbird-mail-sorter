# Auto Hierarchical Sorter v3.6.0

## Release Notes (v3.6.0 — Large 10k+ Collection Hardening)
- **Windows POP3 Folder Name & Handle Hardening (`getOrCreateChildFolder`):** Uses `parentFolder.id || parentFolder`, re-checks existing child folders on collision, and sanitizes Windows-reserved folder names (`CON`, `PRN`, `AUX`, `NUL`, `COM1`–`COM9`, `LPT1`–`LPT9`) and trailing dots/spaces that cause `NS_ERROR_UNEXPECTED` ("An unexpected error occurred") on POP3 `mbox` folders.
- **10k+ Pagination & Event-Loop Yields:** Yields every 10 pagination pages in `getAllMessagesInFolder` and every 1,000 messages during Pass 1A grouping, caps per-folder Pass 2 topic scanning to 2,500 messages, and caps `lastUndoJournal` persistence at 3,000 entries.
- **Stage-Level Error Diagnostics:** Reports the exact pipeline stage and folder path if any error occurs during a bulk sort.
