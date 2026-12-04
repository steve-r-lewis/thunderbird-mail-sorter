# Auto Hierarchical Sorter for Thunderbird (v2.2.0)

A zero-configuration Thunderbird MailExtension (WebExtension MV2) that recursively sorts any selected folder tree using a four-stage heuristic pipeline:

1. **Subtree Taxonomy Indexing:** Respects your existing nested folder hierarchy (e.g., routing `electricfix.com` directly into `Suppliers/Building Supplies/Screwfix/Electricfix`, or `OUTSKILL` into `Learning/OutSkill`).
2. **Cross-Message Identity Graph & Relay Resolution:** Detects third-party platform relays (`zoom.us`, `zohocalendar.com`, `webcollect.org.uk`, `eventbrite.com`, `patreon.com`, `substack.com`, etc.) and links sender display names (such as `Om Asnani`) and `To:` recipient labels (such as `OUTSKILL <no-reply@zoom.us>`) back to the true parent organisation instead of creating generic `Zoom` or `Zohocalendar` folders.
3. **Pass 1A & 1B (Canonical Domain + Local-Part / Sender):** Merges TLD and spelling variants (`.uk`, `.co.uk`, hyphens) and splits multi-mailbox domains into subfolders (such as `Me` and `Admin`).
4. **Pass 2 (Subject Topic Clustering):** Scans leaf folders for repeating subject keywords/phrases and creates topic subfolders automatically.

## Installation on Windows 11
1. Rename `auto-hierarchical-sorter-v2.zip` to `auto-hierarchical-sorter-v2.xpi` (ensure file extensions are visible in File Explorer).
2. In Thunderbird, press `Ctrl + Shift + A` -> **Extensions** -> gear icon (`⚙`) -> **Install Add-on From File...** and select the `.xpi` file.
3. Right-click any folder in the folder pane and select **Auto-Sort Folder Tree (Domain → Sender → Subject)**.
