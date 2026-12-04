# Auto Hierarchical Sorter & Remediation Utility (v2.4.0)

## What's New in v2.4.0
1. **Subject-Bridged Relay Resolution:** Links third-party webinar/calendar relays (`zoom.us`, `zohocalendar.com`) back to the true parent organisation (`Outskill`) when they share distinctive subject topics (such as `Generative Training` or `Generative Mastermind`)—even when the individual host (`Om Asnani`) doesn't email from the main domain.
2. **4-Character Brand-Family Unification:** Automatically merges `Zoho`, `Zohoaccounts`, and `Zohocalendar` under `Zoho`, and `Zoom` + `Zoom Webinars and Events` under `Zoom`.
3. **Fine-Grained Folder Merge Remediation:** Right-click any stray folder -> **Remediation: Mark Folder to Merge Into Another...**, then right-click the destination folder -> **Remediation: Merge Marked Folder Here & Delete Empty** to consolidate folders (including nested subfolders) in two clicks without re-running the whole tree.

## Installation on Windows 11
1. Rename `auto-hierarchical-sorter-v2.4.zip` to `auto-hierarchical-sorter-v2.4.xpi`.
2. In Thunderbird (`Ctrl + Shift + A` -> **Extensions** -> gear icon `⚙`), choose **Install Add-on From File...** and select the `.xpi` file.
