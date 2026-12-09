# Auto Hierarchical Sorter v3.6.22

## Release Notes (v3.6.22)

- **Out-of-date folders are now detected even when Thunderbird hides the error.** Thunderbird 161 catches its own "index out of date" error (`NS_MSG_ERROR_FOLDER_SUMMARY_OUT_OF_DATE`), logs "Failed to retrieve content of folder", and hands the add-on an empty list, so such folders looked empty. The add-on now asks Thunderbird directly (through its Repair Folder helper) whether a folder that lists nothing has an out-of-date index. If so, the folder is repaired and read again, as before.
- **Mass guard: many out-of-date folders stop the action before it changes anything.** If more than 10 folders in one Auto-Sort, Unsort or Prune (or their Previews) are out of date at once, the action stops before planning, moving, creating or deleting anything. The Run Report and alert explain the likely causes: Thunderbird is compacting folders, or something outside Thunderbird (OneDrive, a backup tool, antivirus) changed the mail files. Wait a few minutes or restart Thunderbird, then try again. The report lists the folders concerned.
- **New right-click item: "Repair All Folders in this Branch".** It checks every folder in the branch (protected folders included) and rebuilds the index of each one Thunderbird reports as out of date, missing or unreadable, one at a time, with progress on the toolbar button. It only rebuilds index files: no email is moved or changed. The Run Report lists the folders repaired and any it could not repair. It works on POP3 and Local Folders accounts.
- **Prune Preview** no longer counts a folder with an out-of-date index as empty; a live Prune repairs it and checks again before deleting.
- **A clearer test-folder refusal.** When Thunderbird refuses the test folder and the same scan found out-of-date folders, the report now says that this is the most likely cause and what to do.
- To upgrade, install the new XPI over the old one. Do not uninstall first: uninstalling deletes your settings, aliases and undo history.

## Release Notes (v3.6.21)

- **Unsort never deletes folders.** "Unsort All Subfolders → Move Mail to Inbox" only moves mail. The folders it empties stay until you run **Prune Empty Folders**, which is now the only action that removes empty folders. The Preview shows how many folders would be left empty instead of a list of folders to remove.
- **Fixed: Unsort could delete deep folders that still held mail.** When Thunderbird's index (`.msf`) for a rarely opened folder deep in a tree is out of date, Thunderbird lists no emails in it, although its mail file still holds them. Unsort then moved nothing from it and its clean-up deleted the "empty" folder with the mail in it. Unsort no longer deletes, and both Unsort and Prune now check for this (below).
- **Automatic Repair Folder.** When Thunderbird cannot read a folder, or lists no emails while the folder's mail file holds data, the add-on rebuilds that folder's index, as Properties > Repair Folder does, and reads it again. This happens during Auto-Sort, Unsort and their Previews. Repair rebuilds only the index and never changes the mail. Thunderbird's add-on API has no Repair Folder, so 3.6.21 includes a small Experiment API (`folder-repair-api.js`). Because of it, Thunderbird asks when you install the update for permission to "have full, unrestricted access to Thunderbird and your computer". Only POP3 and Local Folders accounts are repaired.
- **Prune checks the mail file before removing a folder.** If the folder's mail file is not empty, Prune rebuilds the folder's index and looks again. A folder where that finds emails, or that cannot be checked, is kept and listed in the Run Report under "Looked empty, kept". After mail is moved out of a folder, its mail file keeps the old copies until Thunderbird compacts it, so most emptied folders get this check; it takes a moment per folder.
- **One unreadable folder no longer stops an Unsort or a Sort.** Each folder is read on its own. A folder that still cannot be read after the repair is listed in the Run Report (with Thunderbird's error and how to repair it by hand) and the rest carry on. Before, an Unsort stopped at that folder with "Unsort to Inbox failed", and a Sort could stop too.
- **Unsort checks its work.** After moving, a live Unsort reads every folder it touched again. The Run Report lists any folder still holding mail, how many emails are left and why (could not be read, move refused, index out of date).
- **Run Reports for Unsort and Prune.** The Last Run Report card now covers Unsort (folders checked, moved, now empty, repaired, mail left behind) and Prune (folders removed with every path, folders kept and why). The Prune activity-log entry lists every folder it removed.
- **Build:** the XPI now also needs `folder-repair-schema.json`:
  `cd app && zip -X -q ../xpi_code_package/auto-hierarchical-sorter-vX.Y.Z.xpi manifest.json folder-repair-schema.json *.js *.html`
- To upgrade, install the new XPI over the old one. Do not uninstall first: uninstalling deletes your settings, aliases and undo history.

## Release Notes (v3.6.20)

- **Fixed: "Apply This Sort Now" after a Preview failed with "Thunderbird refused to create a test folder".** The preview stored the folder without Thunderbird's internal id, and Thunderbird 161 will not create folders from that form (`NS_MSG_CANT_CREATE_FOLDER`). Apply now looks the folder up again first. Running "Run Now" straight from the right-click menu was not affected.
- **Every folder call now passes the folder id.** `folders.create`, `getSubFolders`, `getFolderInfo`, `delete`, `messages.list` and `messages.move` no longer get the whole folder object, which Thunderbird has deprecated since version 121. This removes the "requires to specify a MailFolderId" warnings from the Error Console and stops the first test-folder attempts failing.
- **Folders Thunderbird cannot read are reported.** When Thunderbird's index for a folder is out of date (`NS_MSG_ERROR_FOLDER_SUMMARY_OUT_OF_DATE`), the add-on sees no emails in it, so they were silently left out of the sort. The Run Report now lists these folders and how many emails each holds, and the activity log mentions them. To fix one, click it once in Thunderbird so it rebuilds, or right-click it and choose Properties, then Repair Folder. Then run the sort again.
- To upgrade, install the new XPI over the old one. Do not uninstall first: uninstalling deletes your settings, aliases and undo history.

## Release Notes (v3.6.19)

- **The new-folder count survives add-on updates.** The count of folders made in this Thunderbird session (limit 400) is now saved. Updating or reloading the add-on no longer gives a fresh allowance while Thunderbird keeps running; only a real Thunderbird start resets it. The paused banner in the Run Report has a **"Thunderbird has been restarted: reset the count"** button for the one case the add-on cannot detect (an add-on loaded temporarily from the Debugging page).
- **The test folder is retried.** Before a live run creates any folders, it makes a test folder. If Thunderbird refuses, the sort now tries 3 times over 30 seconds before giving up, because Thunderbird can be busy just after it starts (downloading POP3 mail, compacting), which is when Startup Catch-Up runs.
- **A clearer report when the test folder still fails.** The Run Report and alert say nothing was created or moved, how many tries were made, how many sub-folders the folder has, and the likely causes and fixes (fully quit Thunderbird; Repair Folder; the add-on console for Thunderbird's own error). Each failed try is logged to the console.

**Updating:** install the new `.xpi` over the old one; do not uninstall first. Uninstalling an add-on deletes everything it saved: your settings, custom aliases, the undo record and the activity log.

## Release Notes (v3.6.18)

Clearer reporting when a big sort pauses for a Thunderbird restart. Nothing went wrong in the run that prompted this: it had made 400 new folders in one session, counting earlier test runs, so it paused as designed. The wording made that look like an error.

- **The two activity-log lines no longer contradict each other.** When the sort pauses for a restart, the run's own line now says the remaining emails "will be sorted after Thunderbird is restarted" instead of "run the sort again to continue".
- **"Sorted 4859 messages into 318 folders (323 new)" is explained.** It now reads "into 318 folders; created 323 new folders, 5 of them parent folders that only hold sub-folders". The Run Report shows "Folders Created (5 parent-only)".
- **A paused sort is clear in the Run Report.** The status reads "Paused: restart needed" instead of "Completed", and a yellow banner at the top says to restart Thunderbird, how many emails are left, and whether Startup Catch-Up will carry on by itself. A sequence stopped by problems and a run with mail left over (automatic continuing off) get a banner too.

## Release Notes (v3.6.17)

- **Preview or Run, straight from the right-click menu.** The Dry-Run toggle from 3.6.16 is gone: Thunderbird closes an add-on's menu on every click, so switching the mode meant right-clicking again before doing the task. Instead, Auto-Sort, Unsort All Subfolders, Prune Empty Folders and Merge each open a sub-menu with **Preview (Dry-Run, Changes Nothing)…** and **Run Now**. Either is one right-click and one click away, and there is no mode to remember.
- A Preview opens the Preview tab with **Apply … Now**, as in 3.6.16.
- A Merge preview keeps the folder marked, so you can pick **Run Now** next without marking it again.
- Automatic sorts of new mail and Startup Catch-Up always run for real. A Dry-Run setting saved by 3.6.16 is no longer used.

## Release Notes (v3.6.16)

- **Dry-Run is now a toggle in the folder right-click menu.** *Dry-Run (Preview Only, Changes Nothing)* is the first item of the menu and is always shown, even when the destructive actions are hidden. A tick means it is on. Its state is saved, and Auto-Sort, Unsort, Prune, Merge and the automatic sorts all follow it. While it is on, the actions are marked `[DRY RUN PREVIEW]`. The Dry-Run checkbox has been removed from Settings.
- **Unsort, Prune and Merge Dry-Runs now appear in the Preview panel and can be applied.** Each one opens the Preview tab with the emails that would move (from → to, with sample subjects) and the folders that would be removed once empty. **Apply This Unsort/Prune/Merge Now** then does it for real, whatever the toggle says. A merge preview also shows the alias it would learn.
- **Fixed: a Dry-Run Unsort reported "would prune 0 empty folders".** The preview now counts the folders the unsort would empty.
- **Fixed: a Dry-Run Merge did not count mail in nested sub-folders.**
- **The Preview tab refreshes by itself** when a new Dry-Run, run report or log entry is saved, so a tab that was already open no longer shows old results.

## Release Notes (v3.6.15)

- **Max New Folders Per Run is capped at 400.** Valid values are 1–400 (default 250). A saved 0 ("unlimited") or anything above 400 is treated as 400. The "more than 300 folders in one go" warning is gone, because a run can no longer go that high unchecked.
- **Continue Automatically Until Done** (new setting, on by default). After a clean live run that left emails for later, the next run starts by itself 3 seconds later, until everything is sorted.
  - One Thunderbird session makes at most 400 new folders in all. When that is reached the sort pauses and the activity log says to restart Thunderbird. With Startup Catch-Up on, the sort carries on by itself after the restart; otherwise run the sort again.
  - Any run with problems stops the sequence, so you can read the Run Report first.
  - Dry-Run never continues automatically.
  - All runs in a sequence share one undo record: **Undo Last Sort** reverts every run at once.
  - The activity log and Run Report show a summary of the whole sequence (runs, emails moved, new folders, emails left).

## Release Notes (v3.6.14)

From the 3.6.13 live run (3,851 emails sorted into 366 new folders, no failures):

* **NHS in one folder again:** `login.nhs.uk` mail joins `nhs.net` mail under Nhs instead of a separate "Login.nhs.uk" folder (a 3.6.13 regression).
* **"Completed", not "Completed with problems", for a clean run:** planning advice such as "This run will create 366 new folders" is still shown, but no longer marks a run that had no refused folders, failed moves or emails left behind as having problems.
* **Two-letter names are acronyms:** `ee.co.uk` becomes "EE" and `qq.com` "QQ" instead of "Ee.co.uk" / "Qq.com". A folder already made under the old name (`Ee.co.uk`) keeps being used.

## Release Notes (v3.6.13)

From the second Dry-Run (4,034 emails, 359 new folders):

* **Clearer folder-limit warning:** it now says what "Max New Folders Per Run" is set to (0 = no limit, or a value over 300) and how many runs a limit of 250 would take, instead of suggesting a value that looked already set.
* **Matching folder counts:** the Dry-Run Preview's "New Folders" now includes new parent folders that only hold sub-folders, so it matches the Run Report (359, not 352).
* **Country web addresses:** `ebay.com.hk` is filed under Ebay (not "Com"), `restec.or.jp` joins Restec (not "Or.jp"), and `notifications.gov.scot` becomes "Gov.scot" (not "Gov"). Any address ending in `com`, `co`, `or`, `ne`, `go`, `ac`, `gov`, `org`, `net`, `edu` plus a two-letter country code is handled.
* **Channels as folders:** a folder whose subjects mostly read "Channel: title" (Rumble) is split by channel: `Rumble/London Real`, `Rumble/Kim Iversen`, `Rumble/The Jimmy Dore Show`, rather than by stray words like "Real", "Robert" or "Show". '"Channel" adds 1 new video' emails count too.
* **Word forms share one folder:** "Updates" and "Updating" (Coinbase), "Delivered" and "Delivery" (eBay) become one topic, named after the most common form.
* **No sub-folder named after its own brand:** no more `X-Plane/X-plane`.
* **Rol Klingberg:** the alias `rol klingberg = Rol Klingberg` is added to Custom Aliases (once; delete it in Settings if not wanted), so his Patreon emails (`bingo@patreon.com`) join `/Inbox/Rol Klingberg` instead of `Patreon/Bingo`. `hang gliderdev = Rol Klingberg` is added the same way (it matches only his sender name, not subjects mentioning hang gliders), so "Hang gliderDEV (via Patreon)" emails join him too instead of `/Inbox/Hang glider DEV`. An alias on a platform address no longer creates a sub-folder from the mailbox name ("Bingo").

## Release Notes (v3.6.12)

Safety fixes for everything that deletes folders (Prune Empty Folders, Unsort, Merge, Undo):

* **A folder is deleted only if it is really empty.** Before, "empty" meant "the message list is empty and there are no direct sub-folders". If Thunderbird's index for a folder was out of date (common for deep folders that are rarely opened), a folder full of email looked empty and was deleted with its mail. Now a folder must also have no sub-folders at any depth, and Thunderbird's own message count must be 0. If either check fails or gives an error, the folder is kept.
* **Merge can no longer target the folder's own sub-folder.** Merging a folder into one of its own sub-folders re-created its sub-folders under the destination again and again, nesting ever deeper. It is now refused with a warning.
* **Unsort of one folder only prunes inside that folder.** Before, it also deleted empty folders anywhere else in the account.

## Release Notes (v3.6.11)

From a live run where Thunderbird stopped creating folders after 503 ("An unexpected error occurred"), so nothing was moved:

* **New setting "Max New Folders Per Run" (default 250, 0 = unlimited):** a live sort plans the whole Inbox, then sorts whole top-level folders (each with all its sub-folders) until it reaches this many new folders. The rest wait in the Inbox for the next run; run the sort again to carry on. Folders that already exist don't count. A Dry-Run still shows the whole plan and says how many runs it will take.
* **Finished work is kept if Thunderbird fails anyway:** folders are created and emails moved in batches of about 50 new folders. If Thunderbird stops creating folders part-way, earlier batches stay sorted and can be undone; only the unfinished batch's empty folders are removed.
* **Clearer message:** for example "Thunderbird stopped creating folders after 503 new folders. 4,210 emails were sorted into 260 folders and can be undone; 6,900 emails were left in Inbox for the next run. Restart Thunderbird and run the sort again to continue."

## Release Notes (v3.6.10)

* **"Attention" is no longer a topic folder name:** Facebook's "… posted something new, and it's getting attention" emails no longer get a `…/Attention` sub-folder.

## Release Notes (v3.6.9)

From the 3.6.8 Dry-Run (811 new folders, 319 directly under Inbox):

* **No folders named after contractions:** "You're", "You've", "We've", "Don't" and similar words no longer become topic folders (`Youre`, `Youve`, `Weve`, `Dont`). "Something", "anything", "everything" and "nothing" are ignored too.
* **Live videos with several hosts:** each host in "Live video with Greg Williams and Azeem Azhar now" is tried in turn, so the email reaches the first host who has a folder (Azeem Azhar) instead of staying under Substack.
* **Apostrophes kept in folder names:** an apostrophe inside a word stays ("Kyla's Newsletter", "Danny O'Brien"); stray quote marks are still removed. Existing folders without the apostrophe ("Kylas Newsletter") are still matched and reused.

## Release Notes (v3.6.8)

From the 3.6.7 Dry-Run (808 new folders, 320 directly under Inbox):

* **No near-empty brand folders:** a new brand folder whose mail mostly went to another brand (Mozilla's Firefox sign-ins went to Firefox) is not created for the 1 or 2 emails left; they stay where they are.
* **Live videos reach the right host:** an author named exactly in "Live video with David Rothkopf and … now" wins over longer names that contain it ("Deep State with David Rothkopf").
* **Two-word topics only from neighbouring words:** words dropped in between ("Beware *of* Bad Actors", "Rubber *4* Roofs") or punctuation ("Home? Change") no longer join into a topic. Leftover web endings ("com", "org") are ignored.


## Release Notes (v3.6.7)

From the 3.6.6 Dry-Run (866 new folders, 322 directly under Inbox):

* **Fix — Filter Exporter and personal mail:** a person filed from Gmail, iCloud, Hotmail and similar is now matched by their own address (`From ends with susan.chinnery@gmail.com`), not by `@gmail.com`, which would have tagged everyone's Gmail with one name. Don't import a filter snippet made with 3.6.6.
* **Sender sub-folders only when they help:** a brand is split by sender only when at least two senders have enough mail each and the brand has at least 10 emails. No more "Grantcardone" with 1 email beside "Grantcardone/Info" with 233.
* **Cleaner sender folder names:** "no-reply" words and the repeated brand are dropped: `Google/Noreply-Photos` -> `Google/Photos`, `Amazon/Amazon-Offers` -> `Amazon/Offers`, `Google/Googledevelopers-Noreply` -> `Google/Developers`. Names that become the same share a folder; a sender folder you already have keeps its name.
* **Brand names from "mail" domains:** facebookmail.com signed "Facebook" is Facebook, redditmail.com is Reddit. Royal Mail stays Royal Mail.
* **Platform live videos with a guest:** "Live video with Mary L Trump and Dean Obeidallah now" goes to the host, Mary L Trump.
* **A platform's own newsletters go under it:** "Substack Reads" and "The Substack Post" become `Substack/Substack Reads` and `Substack/The Substack Post`.
* **More filler words ignored as topics:** Number, Item(s), Plus, Improve, Bring, Book, Plan, Save, Exclusive, Register, Special, Feature, Learn, Build, and others.
* **Names typed in lower case are capitalised:** "amanda phillips" -> "Amanda Phillips".


## Release Notes (v3.6.6)

Cleaner folder plan, from the 12K-message Dry-Run (1,053 new folders, 394 directly under Inbox):

* **Minimum size for new folders:** new setting *Minimum Emails for Any New Folder* (default 3). Brand and sender groups smaller than this stay where they are; existing folders still receive their mail.
* **Fewer duplicate folders:** a store name joins its brand ("3DMakerPro Official Store" -> 3dmakerpro), "get"/"try"/"join" domains join the brand (getpostman.com -> Postman), and a sender address named after another brand goes to that brand (firefox@mozilla.com -> Firefox).
* **No "Autodesk/Autodesk":** mail from the brand's own address stays in the brand folder.
* **Recognisable names:** domains that are ordinary or very short words keep their ending ("Service.gov.uk", "Judge.me"). A newsletter signed only "Matt" is named after its publication address instead.
* **People, not mail providers:** Gmail, Hotmail, iCloud and similar senders are filed under the person ("Susan Chinnery"), not "Gmail/Susan-Chinnery".
* **Better topic folders:** your own name and filler words (Hours, Chance, Going, Left, Read, Posted, Introducing, …) no longer become subject folders.
* **No hi@/hello@ folders:** greeting addresses stay in the brand folder.
* **Platform notifications go to the author:** "Live video with Mary L Trump now" from Substack goes to Mary L Trump.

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
