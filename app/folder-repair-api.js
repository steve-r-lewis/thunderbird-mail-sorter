/**
 * @fileoverview Experiment API `folderRepair` for Auto Hierarchical Sorter.
 *
 * Thunderbird's MailExtension API has no "Repair Folder". This privileged script does the
 * same steps as Folder Properties > Repair Folder for a local (POP3 / Local Folders) folder:
 * it marks the folder's index (.msf) out of date, closes it, and asks Thunderbird to
 * rebuild it from the mail file, then waits for Thunderbird's "FolderLoaded" event.
 *
 * It never writes to, moves or removes the mail file itself. (Thunderbird's own Repair
 * Folder also deletes the offline store of IMAP folders; this API refuses non-local
 * folders instead, so that step is never needed.)
 */
"use strict";

(function (exports) {
  const { ExtensionCommon } = ChromeUtils.importESModule("resource://gre/modules/ExtensionCommon.sys.mjs");
  const { MailServices } = ChromeUtils.importESModule("resource:///modules/MailServices.sys.mjs");
  const { setTimeout, clearTimeout } = ChromeUtils.importESModule("resource://gre/modules/Timer.sys.mjs");

  /** Server types whose folders are files on this computer. */
  const LOCAL_SERVER_TYPES = new Set(["pop3", "none", "rss", "movemail"]);
  const DEFAULT_TIMEOUT_MS = 120000;

  /** Rebuilds still waiting for Thunderbird, ended early if the add-on shuts down. */
  const pending = new Set();

  /**
   * Finds the nsIMsgFolder for a MailExtension `{ accountId, path }` (path like "/Inbox/Amazon").
   * MailExtension paths are the folder URI after the account root, with each part URI-decoded.
   */
  function findFolder(accountId, path) {
    const account = MailServices.accounts.getAccount(accountId);
    const server = account && account.incomingServer;
    if (!server) return null;
    const root = server.rootFolder;
    if (!path || path === "/") return { server, folder: root };
    const rootURI = root.URI;
    for (const folder of root.descendants) {
      const rel = folder.URI.substring(rootURI.length);
      let decoded = rel;
      try {
        decoded = rel.split("/").map((part) => decodeURIComponent(part)).join("/");
      } catch (_) {
        // a literal "%" in a name: compare undecoded only
      }
      if (decoded === path || rel === path) return { server, folder };
    }
    return null;
  }

  /** How much is in the folder's mail file (mbox) or mail directory (maildir). */
  function describeStore(folder) {
    let file = null;
    try {
      file = folder.filePath;
    } catch (_) {
      return { storeKnown: false, storeBytes: null, hasData: null };
    }
    if (!file || !file.exists()) return { storeKnown: true, storeBytes: 0, hasData: false };
    if (file.isFile()) {
      const bytes = file.fileSize;
      return { storeKnown: true, storeBytes: bytes, hasData: bytes > 0 };
    }
    if (file.isDirectory()) {
      let files = 0;
      for (const sub of ["cur", "new"]) {
        const dir = file.clone();
        dir.append(sub);
        if (!dir.exists() || !dir.isDirectory()) continue;
        for (const entry of dir.directoryEntries) {
          if (entry) files += 1;
        }
      }
      return { storeKnown: true, storeBytes: files, hasData: files > 0 };
    }
    return { storeKnown: false, storeBytes: null, hasData: null };
  }

  function safeCount(folder) {
    try {
      return folder.getTotalMessages(false);
    } catch (_) {
      return null;
    }
  }

  /** Thunderbird's "the index (.msf) is out of date" result code. */
  const NS_MSG_ERROR_FOLDER_SUMMARY_OUT_OF_DATE = 0x80550005;
  /** Thunderbird's "the index (.msf) is missing" result code. */
  const NS_MSG_ERROR_FOLDER_SUMMARY_MISSING = 0x80550006;

  /**
   * Whether Thunderbird can open the folder's index. Thunderbird's own message listing
   * swallows an out-of-date index and reports the folder as empty, so this asks directly.
   * A database this opens just to check is closed again.
   * @returns {{ index: "ok"|"out-of-date"|"missing"|"error", indexError: string|null }}
   */
  function describeIndex(folder) {
    let wasOpen = true;
    try {
      wasOpen = Boolean(folder.databaseOpen);
    } catch (_) {
      // unknown: leave it as it is
    }
    try {
      const db = folder.msgDatabase;
      if (!db) return { index: "error", indexError: "no index" };
      let valid = true;
      try {
        valid = db.summaryValid !== false;
      } catch (_) {
        // older Thunderbird: assume valid
      }
      if (!wasOpen) {
        try {
          folder.msgDatabase = null;
        } catch (_) {
          // stays cached; harmless
        }
      }
      return valid ? { index: "ok", indexError: null } : { index: "out-of-date", indexError: "the index is marked out of date" };
    } catch (err) {
      const code = err && typeof err.result === "number" ? err.result >>> 0 : null;
      if (code === NS_MSG_ERROR_FOLDER_SUMMARY_OUT_OF_DATE) return { index: "out-of-date", indexError: "NS_MSG_ERROR_FOLDER_SUMMARY_OUT_OF_DATE" };
      if (code === NS_MSG_ERROR_FOLDER_SUMMARY_MISSING) return { index: "missing", indexError: "NS_MSG_ERROR_FOLDER_SUMMARY_MISSING" };
      const text = errorText(err);
      if (/SUMMARY_OUT_OF_DATE/.test(text)) return { index: "out-of-date", indexError: "NS_MSG_ERROR_FOLDER_SUMMARY_OUT_OF_DATE" };
      return { index: "error", indexError: text };
    }
  }

  function errorText(err) {
    return err && err.message ? err.message : String(err);
  }

  class FolderRepairApi extends ExtensionCommon.ExtensionAPI {
    onShutdown() {
      for (const finish of Array.from(pending)) finish(false, "the add-on was shut down");
    }

    getAPI() {
      return {
        folderRepair: {
          async inspect(accountId, path) {
            let found;
            try {
              found = findFolder(accountId, path);
            } catch (err) {
              return { found: false, reason: errorText(err) };
            }
            if (!found) return { found: false, reason: "folder not found" };
            const { server, folder } = found;
            let locked = false;
            try {
              locked = Boolean(folder.locked);
            } catch (_) {
              // unknown: treat as not locked
            }
            return {
              found: true,
              local: LOCAL_SERVER_TYPES.has(server.type),
              serverType: server.type,
              locked,
              count: safeCount(folder),
              ...describeStore(folder),
              ...describeIndex(folder)
            };
          },

          async rebuild(accountId, path, timeoutMs) {
            let found;
            try {
              found = findFolder(accountId, path);
            } catch (err) {
              return { ok: false, reason: errorText(err) };
            }
            if (!found) return { ok: false, reason: "folder not found" };
            const { server, folder } = found;
            if (!LOCAL_SERVER_TYPES.has(server.type)) {
              return { ok: false, reason: `only local folders can be repaired automatically (this is ${server.type})` };
            }
            try {
              if (folder.locked) return { ok: false, reason: "Thunderbird is busy with this folder" };
            } catch (_) {
              // carry on
            }

            const waitMs = Number.isInteger(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_TIMEOUT_MS;
            const started = Date.now();

            return new Promise((resolve) => {
              let timer = null;
              let listener = null;
              const finish = (ok, reason) => {
                if (!pending.has(finish)) return;
                pending.delete(finish);
                if (timer) clearTimeout(timer);
                try {
                  if (listener) MailServices.mailSession.RemoveFolderListener(listener);
                } catch (_) {
                  // already removed
                }
                resolve({ ok, reason: reason || "", count: safeCount(folder), ms: Date.now() - started });
              };
              pending.add(finish);

              listener = {
                QueryInterface: ChromeUtils.generateQI(["nsIFolderListener"]),
                onFolderEvent(eventFolder, event) {
                  if (eventFolder && eventFolder.URI === folder.URI && String(event) === "FolderLoaded") {
                    finish(true, "");
                  }
                }
              };

              try {
                MailServices.mailSession.AddFolderListener(listener, Ci.nsIFolderListener.event);
                timer = setTimeout(() => finish(false, `Thunderbird did not finish within ${Math.round(waitMs / 1000)}s`), waitMs);

                // The same steps as Folder Properties > Repair Folder (rebuildSummary).
                try {
                  MailServices.mfn.notifyFolderReindexTriggered(folder);
                } catch (_) {
                  // older Thunderbird: only a notification
                }
                try {
                  const db = folder.msgDatabase;
                  if (db) db.summaryValid = false;
                } catch (_) {
                  // an out-of-date index may refuse to open; it is rebuilt below anyway
                }
                try {
                  folder.closeAndBackupFolderDB("");
                } catch (_) {
                  try {
                    folder.ForceDBClosed();
                  } catch (_) {
                    // nothing open
                  }
                }
                folder.updateFolder(null);
              } catch (err) {
                finish(false, errorText(err));
              }
            });
          }
        }
      };
    }
  }

  exports.folderRepair = FolderRepairApi;
})(this);
