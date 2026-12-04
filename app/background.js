// ============================================================================
// Auto Hierarchical Sorter v3.5.0
// Additions in v3.5.0:
//   - Optional Startup Catch-Up Sort (startupCatchUpSort): on extension/Thunderbird
//     launch, queues the Inbox of eligible accounts through the standard settle
//     delay & quiet-hours scheduler so mail downloaded at startup or left from a
//     previous session is sorted cleanly without blocking launch
// ============================================================================

const DEFAULT_SETTINGS = {
  minDomainCount: 2,
  minLocalPartCount: 2,
  minSubjectCount: 3,
  maxFolderDepth: 3,
  yearSplitThreshold: 0,
  moveBatchSize: 250,
  skipUnread: false,
  skipStarred: true,
  minAgeDays: 0,
  enableLocalPartSplit: true,
  enableSubjectSplit: true,
  autoLearnOnMerge: true,
  autoSortIncoming: false,
  startupCatchUpSort: false,
  settleDelaySeconds: 20,
  quietHoursEnabled: false,
  quietHoursStart: "09:00",
  quietHoursEnd: "17:30",
  autoSortAccountIds: [],
  dryRunMode: false,
  showDestructiveMenus: true,
  customAliases: [
    "om asnani = Outskill",
    "zohocalendar = Zoho",
    "zohoaccounts = Zoho"
  ].join("\n"),
  relayDomains: [
    "zoom.us", "zohocalendar.com", "eventbrite.com", "eventbrite.co.uk",
    "calendly.com", "meetup.com", "webcollect.org.uk", "patreon.com",
    "substack.com", "beehiiv.com", "convertkit.com", "mailchi.mp",
    "luma-mail.com", "lu.ma", "amazonses.com", "sendgrid.net", "mailgun.org"
  ].join(", "),
  protectedFolders: [
    "Drafts", "Sent", "Spam", "Junk", "Deleted", "Trash", "Archives", "Templates", "Outbox"
  ].join(", "),
  ignoredLocalParts: [
    "noreply", "no-reply", "donotreply", "do-not-reply",
    "bounce", "bounces", "mailer-daemon", "postmaster", "notification", "notifications"
  ].join(", "),
  stopWords: [
    "the", "and", "for", "with", "your", "you", "from", "that", "this", "are",
    "have", "has", "was", "were", "will", "can", "new", "update", "alert",
    "notification", "email", "message", "fwd", "re", "into", "out", "about",
    "now", "here", "today", "week", "month", "year", "order", "account", "hour",
    "reminder", "confirmed", "seat", "one", "day", "away", "kicking", "off", "excited",
    "or", "our", "info", "admin", "support", "news", "newsletter", "team", "user",
    "jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec",
    "january", "february", "march", "april", "june", "july", "august", "september",
    "october", "november", "december", "mon", "tue", "wed", "thu", "fri", "sat", "sun",
    "europe", "london", "intl", "gmt", "bst", "utc", "est", "pst", "welcome", "hello", "dear"
  ].join(", ")
};

const BUILTIN_PROTECTED_TYPES = new Set([
  "drafts", "sent", "junk", "trash", "templates", "outbox", "archives"
]);

const BUILTIN_PROTECTED_NAMES = new Set([
  "drafts", "sent", "sent items", "sent mail", "spam", "junk", "junk e-mail",
  "deleted", "deleted items", "trash", "bin", "outbox", "templates", "archives"
]);

const GENERIC_RELAY_DISPLAY_NAMES = new Set([
  "zoom", "zoom video communications", "zoom webinars", "zoho calendar", "zohocalendar",
  "eventbrite", "calendly", "meetup", "patreon", "substack", "beehiiv", "mailchimp",
  "luma", "webcollect", "no reply", "noreply", "do not reply", "donotreply", "notifications"
]);

const MULTI_PART_TLDS = new Set([
  "co.uk", "org.uk", "ac.uk", "gov.uk", "me.uk", "net.uk",
  "com.au", "net.au", "org.au", "co.nz", "co.za"
]);

const STRIP_DOMAIN_TOKENS = /(direct|online|group|mail|email|hq|app|uk|global|accounts|calendar)$/i;

let RUNTIME = buildRuntimeConfig(DEFAULT_SETTINGS);
let markedSourceFolder = null;
let isRunning = false;
let progressText = "";
let startupCatchUpTriggered = false;

const pendingInboxFolders = new Map();
let settleTimerId = null;
let nextRunAt = null;
let pendingReason = "";

function updateBadgeState() {
  if (isRunning) {
    browser.browserAction.setBadgeText({ text: "..." });
    browser.browserAction.setBadgeBackgroundColor({ color: "#0969da" });
  } else if (pendingInboxFolders.size > 0) {
    browser.browserAction.setBadgeText({ text: String(pendingInboxFolders.size) });
    browser.browserAction.setBadgeBackgroundColor({ color: "#9a6700" });
  } else {
    browser.browserAction.setBadgeText({ text: "" });
  }
}

function setStatusBadge(running, text = "") {
  isRunning = running;
  progressText = text;
  updateBadgeState();
}

async function appendActivityLog(action, target, summary) {
  const data = await browser.storage.local.get({ activityLog: [] });
  const log = Array.isArray(data.activityLog) ? data.activityLog : [];
  log.unshift({
    timestamp: Date.now(),
    action,
    target,
    summary
  });
  await browser.storage.local.set({ activityLog: log.slice(0, 75) });
}

async function reportIssue(level, target, detail, err = null) {
  const errMsg = err && err.message ? err.message : (err ? String(err) : "");
  const fullSummary = errMsg ? `${detail} (${errMsg})` : detail;

  if (level === "Error") {
    console.error(`[AutoSorter][ERROR] ${target}: ${fullSummary}`, err || "");
  } else {
    console.warn(`[AutoSorter][WARN] ${target}: ${fullSummary}`);
  }

  await appendActivityLog(level, target || "Global", fullSummary);
  await browser.storage.local.set({
    lastIssue: {
      timestamp: Date.now(),
      level,
      target: target || "Global",
      summary: fullSummary
    }
  });
}

function parseTimeToMinutes(hhmm, fallbackMinutes) {
  if (!hhmm || typeof hhmm !== "string") return fallbackMinutes;
  const parts = hhmm.split(":");
  if (parts.length !== 2) return fallbackMinutes;
  const h = parseInt(parts[0], 10);
  const m = parseInt(parts[1], 10);
  if (Number.isNaN(h) || Number.isNaN(m)) return fallbackMinutes;
  return h * 60 + m;
}

function isWithinQuietHours(now = new Date()) {
  if (!RUNTIME.quietHoursEnabled) return false;
  const startMin = parseTimeToMinutes(RUNTIME.quietHoursStart, 9 * 60);
  const endMin = parseTimeToMinutes(RUNTIME.quietHoursEnd, 17 * 60 + 30);
  if (startMin === endMin) return false;

  const curMin = now.getHours() * 60 + now.getMinutes();
  if (startMin < endMin) {
    return curMin >= startMin && curMin < endMin;
  }
  return curMin >= startMin || curMin < endMin;
}

function msUntilQuietHoursEnd(now = new Date()) {
  const endMin = parseTimeToMinutes(RUNTIME.quietHoursEnd, 17 * 60 + 30);
  const endTarget = new Date(now.getTime());
  endTarget.setHours(Math.floor(endMin / 60), endMin % 60, 5, 0);
  if (endTarget.getTime() <= now.getTime()) {
    endTarget.setDate(endTarget.getDate() + 1);
  }
  return Math.max(5000, endTarget.getTime() - now.getTime());
}

function clearSettleTimer() {
  if (settleTimerId !== null) {
    clearTimeout(settleTimerId);
    settleTimerId = null;
  }
  nextRunAt = null;
  pendingReason = "";
}

function schedulePendingInboxFlush(customReasonPrefix = null) {
  if (pendingInboxFolders.size === 0) {
    clearSettleTimer();
    updateBadgeState();
    return;
  }

  if (settleTimerId !== null) {
    clearTimeout(settleTimerId);
    settleTimerId = null;
  }

  const now = new Date();
  let delayMs = RUNTIME.settleDelaySeconds * 1000;

  if (isWithinQuietHours(now)) {
    const quietMs = msUntilQuietHoursEnd(now);
    delayMs = Math.max(delayMs, quietMs);
    pendingReason = `Quiet hours (${RUNTIME.quietHoursStart}–${RUNTIME.quietHoursEnd})`;
  } else if (customReasonPrefix) {
    pendingReason = `${customReasonPrefix} (${RUNTIME.settleDelaySeconds}s)`;
  } else {
    pendingReason = `Settling (${RUNTIME.settleDelaySeconds}s)`;
  }

  nextRunAt = Date.now() + delayMs;
  updateBadgeState();

  settleTimerId = setTimeout(() => {
    flushPendingInboxQueue();
  }, delayMs);
}

async function flushPendingInboxQueue(ignoreQuietHours = false) {
  if (pendingInboxFolders.size === 0) {
    clearSettleTimer();
    updateBadgeState();
    return;
  }

  if (!ignoreQuietHours && isWithinQuietHours(new Date())) {
    schedulePendingInboxFlush();
    return;
  }

  if (isRunning) {
    settleTimerId = setTimeout(() => flushPendingInboxQueue(ignoreQuietHours), 5000);
    return;
  }

  const foldersToProcess = Array.from(pendingInboxFolders.values());
  pendingInboxFolders.clear();
  clearSettleTimer();
  updateBadgeState();

  for (const inboxFolder of foldersToProcess) {
    try {
      await runHierarchicalSort(inboxFolder);
    } catch (err) {
      await reportIssue("Error", inboxFolder.path, "Scheduled auto-sort failed", err);
    }
  }
}

async function queueStartupCatchUpSort() {
  if (startupCatchUpTriggered) return;
  startupCatchUpTriggered = true;

  if (!RUNTIME.startupCatchUpSort) return;

  try {
    const accounts = await browser.accounts.list(true);
    const mailAccounts = accounts.filter((a) => a.type !== "none");
    let queuedCount = 0;

    for (const acc of mailAccounts) {
      if (RUNTIME.autoSortAccountIds.size > 0 && !RUNTIME.autoSortAccountIds.has(acc.id)) {
        continue;
      }
      const inbox = await findAccountInbox(acc.id);
      if (inbox && !isProtectedSpecialFolder(inbox)) {
        pendingInboxFolders.set(inbox.path, inbox);
        queuedCount++;
      }
    }

    if (queuedCount > 0) {
      console.log(`[AutoSorter] Startup catch-up queued ${queuedCount} Inbox(es) with ${RUNTIME.settleDelaySeconds}s settle delay.`);
      schedulePendingInboxFlush("Startup catch-up");
    }
  } catch (err) {
    await reportIssue("Error", "Startup Catch-Up", "Failed to enumerate accounts on launch", err);
  }
}

function yieldToEventLoop() {
  return new Promise((resolve) => setTimeout(resolve, 15));
}

async function moveMessagesInChunks(ids, destFolder, labelPrefix = "Moving") {
  if (!ids || ids.length === 0) return { movedCount: 0, failedCount: 0 };
  const chunkSize = RUNTIME.moveBatchSize || 250;
  let movedCount = 0;
  let failedCount = 0;
  const total = ids.length;

  for (let offset = 0; offset < total; offset += chunkSize) {
    const chunk = ids.slice(offset, offset + chunkSize);
    const done = Math.min(offset + chunk.length, total);
    if (total > chunkSize) {
      setStatusBadge(true, `${labelPrefix} ${destFolder.name} (${done}/${total})...`);
    }
    try {
      await browser.messages.move(chunk, destFolder);
      movedCount += chunk.length;
    } catch (err) {
      failedCount += chunk.length;
      await reportIssue(
        "Warning",
        destFolder.path,
        `Batch chunk failed (${chunk.length} messages)`,
        err
      );
    }
    if (offset + chunkSize < total) {
      await yieldToEventLoop();
    }
  }

  return { movedCount, failedCount };
}

function parseTokenList(raw) {
  return new Set(
    (raw || "")
      .split(/[,\n]+/)
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean)
  );
}

function parseAliasRules(raw) {
  const rules = [];
  for (const line of (raw || "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx === -1) continue;
    const pattern = trimmed.slice(0, eqIdx).trim().toLowerCase();
    const target = trimmed.slice(eqIdx + 1).trim();
    if (pattern && target) {
      rules.push({ pattern, target });
    }
  }
  return rules;
}

function buildRuntimeConfig(rawSettings) {
  const s = { ...DEFAULT_SETTINGS, ...rawSettings };
  const customProtected = parseTokenList(s.protectedFolders);
  const allProtectedNames = new Set([...BUILTIN_PROTECTED_NAMES, ...customProtected]);
  const rawDelay = Number(s.settleDelaySeconds);

  return {
    minDomainCount: Math.max(1, Number(s.minDomainCount) || 2),
    minLocalPartCount: Math.max(1, Number(s.minLocalPartCount) || 2),
    minSubjectCount: Math.max(2, Number(s.minSubjectCount) || 3),
    maxFolderDepth: Math.max(1, Number(s.maxFolderDepth) || 3),
    yearSplitThreshold: Math.max(0, Number(s.yearSplitThreshold) || 0),
    moveBatchSize: Math.max(25, Number(s.moveBatchSize) || 250),
    skipUnread: Boolean(s.skipUnread),
    skipStarred: Boolean(s.skipStarred),
    minAgeDays: Math.max(0, Number(s.minAgeDays) || 0),
    enableLocalPartSplit: Boolean(s.enableLocalPartSplit),
    enableSubjectSplit: Boolean(s.enableSubjectSplit),
    autoLearnOnMerge: Boolean(s.autoLearnOnMerge),
    autoSortIncoming: Boolean(s.autoSortIncoming),
    startupCatchUpSort: Boolean(s.startupCatchUpSort),
    settleDelaySeconds: Number.isNaN(rawDelay) ? 20 : Math.max(0, Math.min(3600, rawDelay)),
    quietHoursEnabled: Boolean(s.quietHoursEnabled),
    quietHoursStart: s.quietHoursStart || "09:00",
    quietHoursEnd: s.quietHoursEnd || "17:30",
    autoSortAccountIds: new Set(Array.isArray(s.autoSortAccountIds) ? s.autoSortAccountIds : []),
    dryRunMode: Boolean(s.dryRunMode),
    showDestructiveMenus: Boolean(s.showDestructiveMenus),
    aliasRules: parseAliasRules(s.customAliases),
    relayDomains: parseTokenList(s.relayDomains),
    protectedFolderNames: allProtectedNames,
    ignoredLocalParts: parseTokenList(s.ignoredLocalParts),
    stopWords: parseTokenList(s.stopWords)
  };
}

async function openExtensionTab(pageName) {
  const url = browser.runtime.getURL(pageName);
  const existing = await browser.tabs.query({ url });
  if (existing && existing.length > 0) {
    await browser.tabs.update(existing[0].id, { active: true });
    return;
  }
  await browser.tabs.create({ url });
}

async function initExtension() {
  const stored = await browser.storage.local.get(DEFAULT_SETTINGS);
  RUNTIME = buildRuntimeConfig(stored);
  await rebuildContextMenus();
  await queueStartupCatchUpSort();
}

async function reloadSettingsAndMenus() {
  const stored = await browser.storage.local.get(DEFAULT_SETTINGS);
  RUNTIME = buildRuntimeConfig(stored);
  await rebuildContextMenus();
  if (pendingInboxFolders.size > 0) {
    schedulePendingInboxFlush();
  }
}

// ============================================================================
// Context Menus & Runtime Message Bus
// ============================================================================

async function rebuildContextMenus() {
  await browser.menus.removeAll();

  browser.menus.create({
    id: "auto-sort-tree",
    title: RUNTIME.dryRunMode
      ? "Auto-Sort Folder Tree [DRY RUN PREVIEW]"
      : "Auto-Sort Folder Tree (Domain → Sender → Subject)",
    contexts: ["folder_pane"]
  });

  if (RUNTIME.showDestructiveMenus) {
    browser.menus.create({
      id: "unsort-to-inbox",
      title: RUNTIME.dryRunMode
        ? "Unsort All Subfolders → Inbox [DRY RUN PREVIEW]"
        : "Unsort All Subfolders → Move Mail to Inbox & Delete Empty Folders",
      contexts: ["folder_pane"]
    });

    browser.menus.create({
      id: "sep-1",
      type: "separator",
      contexts: ["folder_pane"]
    });

    browser.menus.create({
      id: "merge-mark-source",
      title: "Remediation: Mark Folder to Merge Into Another...",
      contexts: ["folder_pane"]
    });

    browser.menus.create({
      id: "merge-into-target",
      title: markedSourceFolder
        ? `Remediation: Merge "${markedSourceFolder.name}" Here & Delete Empty`
        : "Remediation: Merge Marked Folder Here & Delete Empty",
      contexts: ["folder_pane"],
      enabled: Boolean(markedSourceFolder)
    });
  }

  browser.menus.create({
    id: "sep-options",
    type: "separator",
    contexts: ["folder_pane"]
  });

  browser.menus.create({
    id: "open-dashboard",
    title: "Preview, Filter Exporter & Activity Log...",
    contexts: ["folder_pane"]
  });

  browser.menus.create({
    id: "open-options",
    title: "Auto Sorter Settings...",
    contexts: ["folder_pane"]
  });

  browser.menus.create({
    id: "open-help",
    title: "Auto Sorter Help & Guide",
    contexts: ["folder_pane"]
  });
}

browser.storage.onChanged.addListener((changes, areaName) => {
  if (areaName === "local") {
    reloadSettingsAndMenus();
  }
});

initExtension();

browser.runtime.onMessage.addListener(async (msg) => {
  if (msg.type === "GET_STATUS") {
    const data = await browser.storage.local.get({
      activityLog: [],
      lastUndoJournal: null,
      lastIssue: null
    });
    return {
      isRunning,
      progressText,
      dryRunMode: RUNTIME.dryRunMode,
      pendingCount: pendingInboxFolders.size,
      pendingReason,
      nextRunAt,
      inQuietHours: isWithinQuietHours(new Date()),
      quietHoursWindow: `${RUNTIME.quietHoursStart}–${RUNTIME.quietHoursEnd}`,
      lastActivity: (data.activityLog && data.activityLog[0]) || null,
      lastIssue: data.lastIssue || null,
      undoCount: data.lastUndoJournal?.moves?.length || 0
    };
  }
  if (msg.type === "CLEAR_LAST_ISSUE") {
    await browser.storage.local.set({ lastIssue: null });
    return { ok: true };
  }
  if (msg.type === "FLUSH_PENDING_NOW") {
    await flushPendingInboxQueue(true);
    return { ok: true };
  }
  if (msg.type === "OPEN_DASHBOARD") {
    await openExtensionTab("dashboard.html");
    return { ok: true };
  }
  if (msg.type === "OPEN_HELP") {
    await openExtensionTab("help.html");
    return { ok: true };
  }
  if (msg.type === "UNDO_LAST_SORT") {
    await executeUndoLastSort();
    return { ok: true };
  }
  if (msg.type === "APPLY_STAGED_PREVIEW") {
    const data = await browser.storage.local.get({ lastDryRunPlan: null });
    if (data.lastDryRunPlan?.rootFolder) {
      await runHierarchicalSort(data.lastDryRunPlan.rootFolder, { forceLive: true });
      await browser.storage.local.set({ lastDryRunPlan: null });
    }
    return { ok: true };
  }
});

browser.messages.onNewMailReceived.addListener((folder) => {
  if (!RUNTIME.autoSortIncoming) return;
  if (folder.type !== "inbox") return;
  if (RUNTIME.autoSortAccountIds.size > 0 && !RUNTIME.autoSortAccountIds.has(folder.accountId)) {
    return;
  }

  pendingInboxFolders.set(folder.path, folder);
  schedulePendingInboxFlush();
});

browser.menus.onClicked.addListener(async (info) => {
  if (info.menuItemId === "open-options") {
    await browser.runtime.openOptionsPage();
    return;
  }
  if (info.menuItemId === "open-dashboard") {
    await openExtensionTab("dashboard.html");
    return;
  }
  if (info.menuItemId === "open-help") {
    await openExtensionTab("help.html");
    return;
  }

  const selectedAccount = info.selectedAccount;
  const selectedFolder = info.selectedFolder;
  if (!selectedAccount && !selectedFolder) return;

  if (info.menuItemId === "auto-sort-tree") {
    try {
      const targetRoot = selectedFolder
        ? selectedFolder
        : await findAccountInbox(selectedAccount.id);

      if (!targetRoot) {
        await reportIssue("Error", selectedAccount?.name || "Account", "Could not locate account Inbox");
        return;
      }
      if (isProtectedSpecialFolder(targetRoot)) {
        await reportIssue("Warning", targetRoot.path, "Skipped sorting a protected special folder");
        return;
      }
      pendingInboxFolders.delete(targetRoot.path);
      await runHierarchicalSort(targetRoot);
    } catch (err) {
      await reportIssue("Error", selectedFolder?.path || selectedAccount?.name || "Sort", "Hierarchical sort failed", err);
      setStatusBadge(false);
    }
  } else if (info.menuItemId === "unsort-to-inbox") {
    try {
      if (selectedAccount) {
        await unsortAccountToInbox(selectedAccount.id);
      } else if (selectedFolder) {
        await unsortSubtreeToInbox(selectedFolder);
      }
    } catch (err) {
      await reportIssue("Error", selectedFolder?.path || selectedAccount?.name || "Unsort", "Unsort to Inbox failed", err);
      setStatusBadge(false);
    }
  } else if (info.menuItemId === "merge-mark-source" && selectedFolder) {
    if (isProtectedSpecialFolder(selectedFolder) || selectedFolder.type === "inbox") {
      await reportIssue("Warning", selectedFolder.path, "Cannot mark Inbox or a protected folder for merge");
      return;
    }
    markedSourceFolder = selectedFolder;
    await browser.menus.update("merge-into-target", {
      title: `Remediation: Merge "${selectedFolder.name}" Here & Delete Empty`,
      enabled: true
    });
  } else if (info.menuItemId === "merge-into-target" && markedSourceFolder && selectedFolder) {
    if (markedSourceFolder.path === selectedFolder.path) {
      await reportIssue("Warning", selectedFolder.path, "Source and destination folders are identical");
      return;
    }
    try {
      await mergeFolderIntoTarget(markedSourceFolder, selectedFolder);
      markedSourceFolder = null;
      await browser.menus.update("merge-into-target", {
        title: "Remediation: Merge Marked Folder Here & Delete Empty",
        enabled: false
      });
    } catch (err) {
      await reportIssue("Error", `${markedSourceFolder.name} → ${selectedFolder.name}`, "Folder merge failed", err);
      setStatusBadge(false);
    }
  }
});

// ============================================================================
// Surgical Undo Last Sort
// ============================================================================

async function findFolderByPath(accountId, targetPath) {
  const account = await browser.accounts.get(accountId, true);
  if (!account || !account.folders) return null;

  function search(list) {
    for (const f of list) {
      if (f.path === targetPath) return f;
      if (f.subFolders && f.subFolders.length > 0) {
        const found = search(f.subFolders);
        if (found) return found;
      }
    }
    return null;
  }
  return search(account.folders);
}

async function executeUndoLastSort() {
  const data = await browser.storage.local.get({ lastUndoJournal: null });
  const journal = data.lastUndoJournal;
  if (!journal || !Array.isArray(journal.moves) || journal.moves.length === 0) {
    return;
  }

  setStatusBadge(true, "Undoing last sort...");
  try {
    const byOrigin = new Map();
    for (const item of journal.moves) {
      if (!byOrigin.has(item.fromPath)) byOrigin.set(item.fromPath, []);
      byOrigin.get(item.fromPath).push(item.id);
    }

    let restoredCount = 0;
    let failedCount = 0;
    for (const [originPath, ids] of byOrigin.entries()) {
      const originFolder = await findFolderByPath(journal.accountId, originPath);
      if (originFolder) {
        const res = await moveMessagesInChunks(ids, originFolder, "Restoring");
        restoredCount += res.movedCount;
        failedCount += res.failedCount;
      } else {
        failedCount += ids.length;
        await reportIssue("Warning", originPath, `Original folder no longer exists (${ids.length} messages not moved)`);
      }
    }

    const createdPaths = (journal.createdPaths || []).sort((a, b) => b.length - a.length);
    for (const p of createdPaths) {
      const folderObj = await findFolderByPath(journal.accountId, p);
      if (!folderObj || isProtectedSpecialFolder(folderObj) || folderObj.type === "inbox") continue;
      try {
        const remMsgs = await getAllMessagesInFolder(folderObj);
        const remSubs = await browser.folders.getSubFolders(folderObj, false);
        if (remMsgs.length === 0 && remSubs.length === 0) {
          await browser.folders.delete(folderObj);
        }
      } catch (err) {
        await reportIssue("Warning", folderObj.path, "Could not delete folder during undo", err);
      }
    }

    await browser.storage.local.set({ lastUndoJournal: null });
    await appendActivityLog(
      "Undo",
      journal.rootPath,
      failedCount > 0
        ? `Restored ${restoredCount} messages; ${failedCount} failed`
        : `Restored ${restoredCount} messages to original folders`
    );
  } catch (err) {
    await reportIssue("Error", journal.rootPath, "Undo Last Sort encountered an error", err);
  } finally {
    setStatusBadge(false);
  }
}

// ============================================================================
// Protection, Active Mail Guards & Depth Helpers
// ============================================================================

function isProtectedSpecialFolder(folder) {
  if (!folder) return true;
  if (folder.type && BUILTIN_PROTECTED_TYPES.has(folder.type.toLowerCase())) {
    return true;
  }
  if (folder.name && RUNTIME.protectedFolderNames.has(folder.name.toLowerCase().trim())) {
    return true;
  }
  return false;
}

function getRelativeDepth(rootFolder, folder) {
  if (!rootFolder || !folder || folder.path === rootFolder.path) return 0;
  if (!folder.path.startsWith(rootFolder.path + "/")) return 0;
  const rel = folder.path.slice(rootFolder.path.length + 1);
  return rel.split("/").filter(Boolean).length;
}

function passesActiveMailGuards(msg) {
  if (RUNTIME.skipUnread && msg.read === false) return false;
  if (RUNTIME.skipStarred && msg.flagged === true) return false;
  if (RUNTIME.minAgeDays > 0 && msg.date) {
    const ageMs = Date.now() - new Date(msg.date).getTime();
    const minAgeMs = RUNTIME.minAgeDays * 24 * 60 * 60 * 1000;
    if (ageMs < minAgeMs) return false;
  }
  return true;
}

// ============================================================================
// Account & Subtree Unsort Utilities
// ============================================================================

async function findAccountInbox(accountId) {
  const account = await browser.accounts.get(accountId, true);
  if (!account || !account.folders) return null;

  function searchFolders(list) {
    for (const f of list) {
      if (f.type === "inbox") return f;
      if (f.subFolders && f.subFolders.length > 0) {
        const found = searchFolders(f.subFolders);
        if (found) return found;
      }
    }
    return null;
  }

  return searchFolders(account.folders);
}

async function collectSafeAccountFolders(accountId) {
  const account = await browser.accounts.get(accountId, true);
  if (!account || !account.folders) return [];

  const safeFolders = [];

  function walk(list, parentProtected) {
    for (const f of list) {
      const isProtected = parentProtected || isProtectedSpecialFolder(f);
      if (!isProtected) safeFolders.push(f);
      if (f.subFolders && f.subFolders.length > 0) {
        walk(f.subFolders, isProtected);
      }
    }
  }

  walk(account.folders, false);
  return safeFolders;
}

async function collectSafeSubtree(rootFolder) {
  if (isProtectedSpecialFolder(rootFolder)) return [];

  const folders = [rootFolder];
  const children = await browser.folders.getSubFolders(rootFolder, true);

  function walk(list, parentProtected) {
    for (const f of list) {
      const isProtected = parentProtected || isProtectedSpecialFolder(f);
      if (!isProtected) folders.push(f);
      if (f.subFolders && f.subFolders.length > 0) {
        walk(f.subFolders, isProtected);
      }
    }
  }

  walk(children, false);
  return folders;
}

async function unsortAccountToInbox(accountId) {
  const inboxFolder = await findAccountInbox(accountId);
  if (!inboxFolder) {
    await reportIssue("Error", accountId, "Could not locate account Inbox for unsort");
    return;
  }
  const allSafeFolders = await collectSafeAccountFolders(accountId);
  await executeUnsortToInbox(allSafeFolders, inboxFolder);
}

async function unsortSubtreeToInbox(targetFolder) {
  if (isProtectedSpecialFolder(targetFolder)) {
    await reportIssue("Warning", targetFolder.path, "Skipped unsorting a protected folder");
    return;
  }
  const inboxFolder = await findAccountInbox(targetFolder.accountId);
  if (!inboxFolder) {
    await reportIssue("Error", targetFolder.path, "Could not locate account Inbox for unsort");
    return;
  }
  const allSafeFolders = await collectSafeSubtree(targetFolder);
  await executeUnsortToInbox(allSafeFolders, inboxFolder);
}

async function executeUnsortToInbox(candidateFolders, inboxFolder) {
  setStatusBadge(true, "Unsorting to Inbox...");
  try {
    const deepestFirst = candidateFolders
      .filter((f) => f.path !== inboxFolder.path && f.type !== "inbox" && !isProtectedSpecialFolder(f))
      .sort((a, b) => b.path.length - a.path.length);

    let totalMoved = 0;
    let totalFailed = 0;
    let deletedFolders = 0;

    for (const folder of deepestFirst) {
      const msgs = await getAllMessagesInFolder(folder);
      if (msgs.length > 0) {
        const ids = msgs.map((m) => m.id);
        if (!RUNTIME.dryRunMode) {
          const res = await moveMessagesInChunks(ids, inboxFolder, "Unsorting");
          totalMoved += res.movedCount;
          totalFailed += res.failedCount;
        } else {
          totalMoved += ids.length;
        }
      }
    }

    for (const folder of deepestFirst) {
      if (folder.path === inboxFolder.path || folder.type === "inbox" || isProtectedSpecialFolder(folder)) {
        continue;
      }
      if (RUNTIME.dryRunMode) {
        deletedFolders++;
        continue;
      }
      try {
        const remainingMsgs = await getAllMessagesInFolder(folder);
        const remainingSubs = await browser.folders.getSubFolders(folder, false);
        if (remainingMsgs.length === 0 && remainingSubs.length === 0) {
          await browser.folders.delete(folder);
          deletedFolders++;
        }
      } catch (err) {
        await reportIssue("Warning", folder.path, "Could not delete folder during unsort", err);
      }
    }

    await appendActivityLog(
      RUNTIME.dryRunMode ? "Dry-Run Unsort" : "Unsort",
      inboxFolder.path,
      `${RUNTIME.dryRunMode ? "Would move" : "Moved"} ${totalMoved} messages to Inbox` +
      (totalFailed > 0 ? ` (${totalFailed} failed)` : "") +
      `, ${RUNTIME.dryRunMode ? "would delete" : "deleted"} ${deletedFolders} empty folders`
    );
  } finally {
    setStatusBadge(false);
  }
}

// ============================================================================
// Fine-Grained Folder Merge Remediation
// ============================================================================

async function recordLearnedAlias(sourceName, targetName) {
  if (!RUNTIME.autoLearnOnMerge) return;
  const pattern = sourceName.trim().toLowerCase();
  if (!pattern || pattern === targetName.trim().toLowerCase()) return;

  const alreadyExists = RUNTIME.aliasRules.some((r) => r.pattern === pattern);
  if (alreadyExists) return;

  const stored = await browser.storage.local.get({ customAliases: DEFAULT_SETTINGS.customAliases });
  const updated = `${stored.customAliases}\n${pattern} = ${targetName}`.trim();
  await browser.storage.local.set({ customAliases: updated });
}

async function mergeFolderIntoTarget(sourceFolder, destParentFolder) {
  if (isProtectedSpecialFolder(sourceFolder) || sourceFolder.type === "inbox") return;

  setStatusBadge(true, `Merging ${sourceFolder.name}...`);
  try {
    const directMsgs = await getAllMessagesInFolder(sourceFolder);
    let movedCount = 0;
    let failedCount = 0;

    if (directMsgs.length > 0) {
      if (!RUNTIME.dryRunMode) {
        const res = await moveMessagesInChunks(directMsgs.map((m) => m.id), destParentFolder, "Merging");
        movedCount += res.movedCount;
        failedCount += res.failedCount;
      } else {
        movedCount += directMsgs.length;
      }
    }

    async function mergeChildren(srcParent, dstParent) {
      const children = await browser.folders.getSubFolders(srcParent, false);
      for (const child of children) {
        if (isProtectedSpecialFolder(child)) continue;
        const childMsgs = await getAllMessagesInFolder(child);
        if (RUNTIME.dryRunMode) {
          movedCount += childMsgs.length;
          continue;
        }

        const dstChild = await getOrCreateChildFolder(dstParent, child.name, false, null);
        if (childMsgs.length > 0) {
          const res = await moveMessagesInChunks(childMsgs.map((m) => m.id), dstChild, "Merging");
          movedCount += res.movedCount;
          failedCount += res.failedCount;
        }
        await mergeChildren(child, dstChild);

        try {
          const remMsgs = await getAllMessagesInFolder(child);
          const remSubs = await browser.folders.getSubFolders(child, false);
          if (remMsgs.length === 0 && remSubs.length === 0) {
            await browser.folders.delete(child);
          }
        } catch (err) {
          await reportIssue("Warning", child.path, "Could not delete merged subfolder", err);
        }
      }
    }

    await mergeChildren(sourceFolder, destParentFolder);

    if (!RUNTIME.dryRunMode) {
      try {
        const finalMsgs = await getAllMessagesInFolder(sourceFolder);
        const finalSubs = await browser.folders.getSubFolders(sourceFolder, false);
        if (finalMsgs.length === 0 && finalSubs.length === 0) {
          await browser.folders.delete(sourceFolder);
        }
      } catch (err) {
        await reportIssue("Warning", sourceFolder.path, "Could not delete source folder after merge", err);
      }
      await recordLearnedAlias(sourceFolder.name, destParentFolder.name);
    }

    await appendActivityLog(
      RUNTIME.dryRunMode ? "Dry-Run Merge" : "Merge",
      `${sourceFolder.name} → ${destParentFolder.name}`,
      `${RUNTIME.dryRunMode ? "Would consolidate" : "Consolidated"} ${movedCount} messages` +
      (failedCount > 0 ? ` (${failedCount} failed)` : "") +
      `${RUNTIME.autoLearnOnMerge && !RUNTIME.dryRunMode ? " & learned alias" : ""}`
    );
  } finally {
    setStatusBadge(false);
  }
}

// ============================================================================
// Hardened Domain, Display Name, Local-Part & Alias Helpers
// ============================================================================

function getDomainSkeleton(rawName) {
  return (rawName || "")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "")
    .replace(STRIP_DOMAIN_TOKENS, "");
}

function editDistance(a, b) {
  if (Math.abs(a.length - b.length) > 2) return 99;
  const dp = Array.from({ length: a.length + 1 }, (_, i) => [i]);
  for (let j = 0; j <= b.length; j++) dp[0][j] = j;

  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[i][j] = Math.min(
        dp[i - 1][j] + 1,
        dp[i][j - 1] + 1,
        dp[i - 1][j - 1] + cost
      );
    }
  }
  return dp[a.length][b.length];
}

function areRelatedBrands(skelA, skelB) {
  if (!skelA || !skelB) return false;
  if (skelA === skelB) return true;

  const minLen = Math.min(skelA.length, skelB.length);
  if (minLen >= 4) {
    if (skelA.startsWith(skelB) || skelB.startsWith(skelA)) return true;
  }
  if (skelA.length >= 8 && skelB.length >= 8 && editDistance(skelA, skelB) <= 1) {
    return true;
  }
  return false;
}

function isMachineGeneratedLocalPart(cleanLocal) {
  if (!cleanLocal || cleanLocal.length < 2) return true;
  if (cleanLocal.length > 24) return true;
  if (/^[0-9a-f]{6,}$/i.test(cleanLocal)) return true;
  const digitCount = (cleanLocal.match(/\d/g) || []).length;
  if (digitCount / cleanLocal.length > 0.35) return true;
  return false;
}

function formatTitleTokens(raw) {
  return raw
    .split(/[._\s-]+/)
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())
    .join("-");
}

function formatCleanFolderTitle(raw) {
  return raw
    .trim()
    .replace(/[<>:"/\\|?*]+/g, "")
    .replace(/\s+/g, " ");
}

function extractDisplayName(headerStr) {
  if (!headerStr) return null;
  const match = headerStr.match(/^"?([^"<]+?)"?\s*<[^>]+>/);
  if (!match) return null;
  const name = match[1].trim();
  if (!name || name.includes("@")) return null;
  return formatCleanFolderTitle(name);
}

function isGenericRelayDisplay(name) {
  if (!name) return true;
  const lower = name.toLowerCase().trim();
  if (GENERIC_RELAY_DISPLAY_NAMES.has(lower)) return true;
  if (RUNTIME.stopWords.has(lower)) return true;
  return false;
}

function isPlatformRelay(fullDomain) {
  if (!fullDomain) return false;
  if (RUNTIME.relayDomains.has(fullDomain)) return true;
  for (const relay of RUNTIME.relayDomains) {
    if (fullDomain.endsWith("." + relay)) return true;
  }
  return false;
}

function matchCustomAlias(msg, parsed) {
  if (!RUNTIME.aliasRules.length) return null;
  const haystack = [
    parsed.brand,
    parsed.fullDomain,
    parsed.displayName || "",
    msg.subject || ""
  ].join(" ").toLowerCase();

  for (const rule of RUNTIME.aliasRules) {
    if (haystack.includes(rule.pattern)) {
      return rule.target;
    }
  }
  return null;
}

function parseAuthorAddress(author) {
  const match = author.match(/<([^>]+)>/) || author.match(/([^\s<>]+@[^\s<>]+)/);
  if (!match) return null;

  const atIndex = match[1].lastIndexOf("@");
  if (atIndex === -1) return null;

  const rawLocal = match[1].slice(0, atIndex).toLowerCase().trim();
  const fullDomain = match[1].slice(atIndex + 1).toLowerCase().trim();
  if (!rawLocal || !fullDomain) return null;

  const parts = fullDomain.split(".").filter(Boolean);
  if (parts.length < 2) return null;

  const lastTwo = parts.slice(-2).join(".");
  const rootName = MULTI_PART_TLDS.has(lastTwo) && parts.length >= 3
    ? parts[parts.length - 3]
    : parts[parts.length - 2];

  if (!rootName || rootName.length < 2 || RUNTIME.stopWords.has(rootName.toLowerCase())) {
    return null;
  }

  const brand = formatTitleTokens(rootName);

  const cleanLocal = rawLocal
    .split("+")[0]
    .replace(/[._-]*\d+$/, "")
    .trim();

  const validLocal = cleanLocal
    && !RUNTIME.ignoredLocalParts.has(cleanLocal)
    && !isMachineGeneratedLocalPart(cleanLocal);

  const localPart = validLocal ? formatTitleTokens(cleanLocal) : null;

  return {
    brand,
    localPart,
    fullDomain,
    displayName: extractDisplayName(author)
  };
}

// ============================================================================
// Hardened Subject Topic Extraction
// ============================================================================

function isNoisyTopicToken(word) {
  const lower = word.toLowerCase();
  if (word.length < 3 || word.length > 26) return true;
  if (RUNTIME.stopWords.has(lower)) return true;
  if (/[0-9$£€¥%]/.test(word)) return true;
  if (/^[0-9a-f]{5,}$/i.test(word)) return true;
  if (/^\d+(st|nd|rd|th)$/i.test(lower)) return true;
  return false;
}

function extractCandidateTopics(subject) {
  if (!subject) return [];
  const cleaned = subject
    .replace(/^((re|fwd|fw)\s*:\s*)+/gi, "")
    .replace(/\[[^\]]+\]/g, " ")
    .replace(/https?:\/\/\S+/gi, " ")
    .replace(/\b(inv|ord|ref|id|no|case|ticket)[-_#:\s]*[a-z0-9-]+\b/gi, " ")
    .replace(/[#@]\S+/g, " ")
    .replace(/[$£€¥]\s*[0-9.,]+/g, " ")
    .replace(/[^\w\s-]/g, " ")
    .trim();

  const words = cleaned
    .split(/\s+/)
    .filter((w) => !isNoisyTopicToken(w));

  const candidates = new Set();

  for (const w of words) {
    candidates.add(w.charAt(0).toUpperCase() + w.slice(1).toLowerCase());
  }

  for (let i = 0; i < words.length - 1; i++) {
    if (words[i].toLowerCase() === words[i + 1].toLowerCase()) continue;
    const phrase = `${words[i]} ${words[i + 1]}`
      .split(" ")
      .map((w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())
      .join(" ");
    candidates.add(phrase);
  }

  return Array.from(candidates);
}

function extractTwoWordPhrases(subject) {
  return extractCandidateTopics(subject).filter((t) => t.includes(" "));
}

// ============================================================================
// Cross-Message Identity & Subject-Bridge Graph
// ============================================================================

function buildIdentityGraph(allMessages, existingFolderBySkel) {
  const displayToBrand = new Map();
  const subjectPhraseToBrand = new Map();
  const phraseBrandCounts = new Map();

  for (const msg of allMessages) {
    const parsed = parseAuthorAddress(msg.author || "");
    if (!parsed || isPlatformRelay(parsed.fullDomain)) continue;

    const skel = getDomainSkeleton(parsed.brand);
    let resolvedBrand = parsed.brand;
    for (const [exSkel, folderObj] of existingFolderBySkel.entries()) {
      if (areRelatedBrands(skel, exSkel)) {
        resolvedBrand = folderObj.name;
        break;
      }
    }

    if (parsed.displayName && !isGenericRelayDisplay(parsed.displayName)) {
      const dispKey = parsed.displayName.toLowerCase();
      if (dispKey !== resolvedBrand.toLowerCase()) {
        displayToBrand.set(dispKey, resolvedBrand);
      }
    }

    for (const phrase of extractTwoWordPhrases(msg.subject)) {
      const pKey = phrase.toLowerCase();
      if (!phraseBrandCounts.has(pKey)) phraseBrandCounts.set(pKey, new Map());
      const bMap = phraseBrandCounts.get(pKey);
      bMap.set(resolvedBrand, (bMap.get(resolvedBrand) || 0) + 1);
    }
  }

  for (const [pKey, bMap] of phraseBrandCounts.entries()) {
    if (bMap.size === 1) {
      const [onlyBrand] = bMap.keys();
      subjectPhraseToBrand.set(pKey, onlyBrand);
    }
  }

  for (const msg of allMessages) {
    const parsed = parseAuthorAddress(msg.author || "");
    if (!parsed || !isPlatformRelay(parsed.fullDomain) || !parsed.displayName) continue;
    if (isGenericRelayDisplay(parsed.displayName)) continue;

    const dispKey = parsed.displayName.toLowerCase();
    if (displayToBrand.has(dispKey)) continue;

    const recipientNames = (msg.recipients || [])
      .map(extractDisplayName)
      .filter((n) => n && !isGenericRelayDisplay(n));

    for (const recName of recipientNames) {
      const recSkel = getDomainSkeleton(recName);
      for (const [exSkel, folderObj] of existingFolderBySkel.entries()) {
        if (areRelatedBrands(recSkel, exSkel)) {
          displayToBrand.set(dispKey, folderObj.name);
          break;
        }
      }
      if (displayToBrand.has(dispKey)) break;
    }

    if (!displayToBrand.has(dispKey)) {
      for (const phrase of extractTwoWordPhrases(msg.subject)) {
        const pKey = phrase.toLowerCase();
        if (subjectPhraseToBrand.has(pKey)) {
          displayToBrand.set(dispKey, subjectPhraseToBrand.get(pKey));
          break;
        }
      }
    }
  }

  return { displayToBrand, subjectPhraseToBrand };
}

function resolveMessageIdentity(msg, parsed, existingFolderBySkel, identityGraph) {
  const aliasTarget = matchCustomAlias(msg, parsed);
  if (aliasTarget) {
    const fromDisp = parsed.displayName;
    const subSender = fromDisp && !isGenericRelayDisplay(fromDisp) && fromDisp.toLowerCase() !== aliasTarget.toLowerCase()
      ? formatTitleTokens(fromDisp)
      : parsed.localPart;
    return { brand: aliasTarget, localPart: subSender, isAlias: true };
  }

  const { displayToBrand, subjectPhraseToBrand } = identityGraph;

  if (!isPlatformRelay(parsed.fullDomain)) {
    return { brand: parsed.brand, localPart: parsed.localPart, isAlias: false };
  }

  const fromDisp = parsed.displayName;
  const fromKey = fromDisp ? fromDisp.toLowerCase() : null;
  const usableFromDisp = fromDisp && !isGenericRelayDisplay(fromDisp);

  if (usableFromDisp && displayToBrand.has(fromKey)) {
    const orgName = displayToBrand.get(fromKey);
    const subSender = fromKey !== orgName.toLowerCase() ? formatTitleTokens(fromDisp) : null;
    return { brand: orgName, localPart: subSender, isAlias: false };
  }

  for (const phrase of extractTwoWordPhrases(msg.subject)) {
    const pKey = phrase.toLowerCase();
    if (subjectPhraseToBrand.has(pKey)) {
      const orgName = subjectPhraseToBrand.get(pKey);
      const subSender = usableFromDisp && fromKey !== orgName.toLowerCase()
        ? formatTitleTokens(fromDisp)
        : null;
      return { brand: orgName, localPart: subSender, isAlias: false };
    }
  }

  const candidateNames = [
    usableFromDisp ? fromDisp : null,
    ...(msg.recipients || []).map(extractDisplayName).filter((n) => n && !isGenericRelayDisplay(n))
  ].filter(Boolean);

  for (const cand of candidateNames) {
    const candSkel = getDomainSkeleton(cand);
    for (const [exSkel, folderObj] of existingFolderBySkel.entries()) {
      if (areRelatedBrands(candSkel, exSkel)) {
        const subSender = usableFromDisp && fromKey !== folderObj.name.toLowerCase()
          ? formatTitleTokens(fromDisp)
          : null;
        return { brand: folderObj.name, localPart: subSender, isAlias: false };
      }
    }
  }

  if (usableFromDisp) {
    return { brand: fromDisp, localPart: null, isAlias: false };
  }

  return { brand: parsed.brand, localPart: parsed.localPart, isAlias: false };
}

// ============================================================================
// Folder Tree & Message Helpers
// ============================================================================

async function getAllMessagesInFolder(folder) {
  const messages = [];
  let page = await browser.messages.list(folder);
  messages.push(...page.messages);
  while (page.id) {
    page = await browser.messages.continueList(page.id);
    messages.push(...page.messages);
  }
  return messages;
}

async function getOrCreateChildFolder(parentFolder, targetName, isDryRun, createdPathsSet) {
  if (!parentFolder.isDryRunPlaceholder) {
    const children = await browser.folders.getSubFolders(parentFolder, false);
    const existing = children.find(
      (f) => f.name.toLowerCase() === targetName.toLowerCase()
    );
    if (existing) return existing;
  }

  const newPath = `${parentFolder.path}/${targetName}`;
  if (createdPathsSet) createdPathsSet.add(newPath);

  if (isDryRun) {
    return {
      name: targetName,
      path: newPath,
      accountId: parentFolder.accountId,
      isDryRunPlaceholder: true
    };
  }
  return await browser.folders.create(parentFolder, targetName);
}

// ============================================================================
// Main Hierarchical Sort Pipeline
// ============================================================================

async function runHierarchicalSort(targetRootFolder, options = {}) {
  const isDryRun = options.forceLive ? false : RUNTIME.dryRunMode;
  setStatusBadge(true, `Scanning ${targetRootFolder.name}...`);

  const undoMoves = [];
  const createdPathsSet = new Set();
  const dryRunEntries = [];

  try {
    const subtreeFolders = await collectSafeSubtree(targetRootFolder);
    const existingFolderBySkel = new Map();

    for (const f of subtreeFolders) {
      if (f.path === targetRootFolder.path) continue;
      const skel = getDomainSkeleton(f.name);
      if (skel && !existingFolderBySkel.has(skel)) {
        existingFolderBySkel.set(skel, f);
      }
    }

    const rawMessages = [];
    for (const folder of subtreeFolders) {
      const msgs = await getAllMessagesInFolder(folder);
      rawMessages.push(...msgs);
    }

    const allMessages = [];
    let skippedGuardCount = 0;
    for (const msg of rawMessages) {
      if (passesActiveMailGuards(msg)) {
        allMessages.push(msg);
      } else {
        skippedGuardCount++;
      }
    }

    const identityGraph = buildIdentityGraph(allMessages, existingFolderBySkel);
    setStatusBadge(true, `Sorting ${allMessages.length} emails...`);

    const newBrandSkels = new Map();
    const domainBuckets = new Map();

    for (const msg of allMessages) {
      const parsed = parseAuthorAddress(msg.author || "");
      if (!parsed) continue;

      const identity = resolveMessageIdentity(msg, parsed, existingFolderBySkel, identityGraph);
      const skel = getDomainSkeleton(identity.brand);
      if (!skel) continue;

      let bucketKey = null;
      let existingFolder = null;
      let resolvedName = identity.brand;

      for (const [exSkel, folderObj] of existingFolderBySkel.entries()) {
        if (areRelatedBrands(skel, exSkel)) {
          bucketKey = `existing:${folderObj.path}`;
          existingFolder = folderObj;
          resolvedName = folderObj.name;
          break;
        }
      }

      if (!bucketKey) {
        for (const [newSkel, canonName] of newBrandSkels.entries()) {
          if (areRelatedBrands(skel, newSkel)) {
            bucketKey = `new:${canonName.toLowerCase()}`;
            resolvedName = canonName;
            if (identity.brand.length < canonName.length) {
              newBrandSkels.set(newSkel, identity.brand);
              resolvedName = identity.brand;
            }
            break;
          }
        }
      }

      if (!bucketKey) {
        newBrandSkels.set(skel, identity.brand);
        bucketKey = `new:${identity.brand.toLowerCase()}`;
      }

      if (!domainBuckets.has(bucketKey)) {
        domainBuckets.set(bucketKey, {
          existingFolder,
          brandName: resolvedName,
          items: [],
          nonRelayDomains: new Set(),
          isAlias: identity.isAlias
        });
      } else if (!existingFolder && resolvedName.length < domainBuckets.get(bucketKey).brandName.length) {
        domainBuckets.get(bucketKey).brandName = resolvedName;
      }

      const bucketObj = domainBuckets.get(bucketKey);
      bucketObj.items.push({ msg, localPart: identity.localPart });
      if (identity.isAlias) bucketObj.isAlias = true;

      if (!isPlatformRelay(parsed.fullDomain)) {
        bucketObj.nonRelayDomains.add(parsed.fullDomain);
      }
    }

    const filterCandidates = [];
    for (const bucket of domainBuckets.values()) {
      if (bucket.nonRelayDomains.size === 0) continue;
      filterCandidates.push({
        brand: bucket.brandName,
        domains: Array.from(bucket.nonRelayDomains).sort(),
        count: bucket.items.length,
        isAlias: bucket.isAlias,
        sampleSubjects: bucket.items.slice(0, 3).map((it) => it.msg.subject || "")
      });
    }

    const movePlan = new Map();
    const foldersForSubjectPass = new Map();
    foldersForSubjectPass.set(targetRootFolder.path, targetRootFolder);

    function queueMove(destFolder, msg) {
      if (msg.folder.path === destFolder.path || msg.folder.path.startsWith(destFolder.path + "/")) {
        return;
      }
      if (!movePlan.has(destFolder.path)) {
        movePlan.set(destFolder.path, { folder: destFolder, msgs: [] });
      }
      movePlan.get(destFolder.path).msgs.push(msg);
    }

    for (const bucket of domainBuckets.values()) {
      if (!bucket.existingFolder && bucket.items.length < RUNTIME.minDomainCount) {
        continue;
      }
      if (!bucket.existingFolder && RUNTIME.maxFolderDepth < 1) {
        continue;
      }

      const domainFolder = bucket.existingFolder
        || await getOrCreateChildFolder(targetRootFolder, bucket.brandName, isDryRun, createdPathsSet);

      const domainDepth = getRelativeDepth(targetRootFolder, domainFolder);
      foldersForSubjectPass.set(domainFolder.path, domainFolder);

      if (!RUNTIME.enableLocalPartSplit || domainDepth >= RUNTIME.maxFolderDepth) {
        for (const { msg } of bucket.items) queueMove(domainFolder, msg);
        continue;
      }

      const localGroups = new Map();
      const ungroupedMsgs = [];

      for (const { msg, localPart } of bucket.items) {
        if (!localPart) {
          ungroupedMsgs.push(msg);
          continue;
        }
        if (!localGroups.has(localPart)) localGroups.set(localPart, []);
        localGroups.get(localPart).push(msg);
      }

      const existingChildren = domainFolder.isDryRunPlaceholder
        ? []
        : await browser.folders.getSubFolders(domainFolder, false);
      const hasMultipleLocals = localGroups.size > 1;

      for (const [localName, localMsgs] of localGroups.entries()) {
        const existingLocalFolder = existingChildren.find(
          (f) => f.name.toLowerCase() === localName.toLowerCase()
        );

        if (existingLocalFolder || (hasMultipleLocals && localMsgs.length >= RUNTIME.minLocalPartCount)) {
          const localFolder = existingLocalFolder
            || await getOrCreateChildFolder(domainFolder, localName, isDryRun, createdPathsSet);

          foldersForSubjectPass.set(localFolder.path, localFolder);
          for (const msg of localMsgs) queueMove(localFolder, msg);
        } else {
          ungroupedMsgs.push(...localMsgs);
        }
      }

      for (const msg of ungroupedMsgs) queueMove(domainFolder, msg);
    }

    let totalMovedCount = 0;
    let totalFailedCount = 0;

    for (const { folder, msgs } of movePlan.values()) {
      if (msgs.length === 0) continue;

      if (isDryRun) {
        totalMovedCount += msgs.length;
        dryRunEntries.push({
          stage: "Pass 1 (Domain)",
          destPath: folder.path,
          isNewFolder: Boolean(folder.isDryRunPlaceholder),
          count: msgs.length,
          sampleSubjects: msgs.slice(0, 3).map((m) => m.subject || "(No Subject)")
        });
      } else if (!folder.isDryRunPlaceholder) {
        const res = await moveMessagesInChunks(msgs.map((m) => m.id), folder, "Sorting");
        totalMovedCount += res.movedCount;
        totalFailedCount += res.failedCount;
        for (const m of msgs) {
          undoMoves.push({ id: m.id, fromPath: m.folder.path });
        }
      }
    }

    if (RUNTIME.enableSubjectSplit) {
      for (const folder of foldersForSubjectPass.values()) {
        if (folder.isDryRunPlaceholder) continue;
        const currentDepth = getRelativeDepth(targetRootFolder, folder);
        if (currentDepth >= RUNTIME.maxFolderDepth) continue;

        const folderMessages = (await getAllMessagesInFolder(folder)).filter(passesActiveMailGuards);
        if (folderMessages.length < RUNTIME.minSubjectCount) continue;

        const topicMap = new Map();
        const msgById = new Map(folderMessages.map((m) => [m.id, m]));

        for (const msg of folderMessages) {
          const topics = extractCandidateTopics(msg.subject);
          for (const topic of topics) {
            if (topic.toLowerCase() === folder.name.toLowerCase()) continue;
            if (!topicMap.has(topic)) topicMap.set(topic, []);
            topicMap.get(topic).push(msg.id);
          }
        }

        const sortedTopics = Array.from(topicMap.entries())
          .filter(([, ids]) => ids.length >= RUNTIME.minSubjectCount)
          .sort((a, b) => b[1].length - a[1].length || b[0].length - a[0].length);

        const movedInPass2 = new Set();

        for (const [topic, msgIds] of sortedTopics) {
          const remainingIds = msgIds.filter((id) => !movedInPass2.has(id));
          if (remainingIds.length < RUNTIME.minSubjectCount) continue;

          const topicSubfolder = await getOrCreateChildFolder(folder, topic, isDryRun, createdPathsSet);
          foldersForSubjectPass.set(topicSubfolder.path, topicSubfolder);

          if (isDryRun) {
            totalMovedCount += remainingIds.length;
            dryRunEntries.push({
              stage: "Pass 2 (Subject)",
              destPath: topicSubfolder.path,
              isNewFolder: Boolean(topicSubfolder.isDryRunPlaceholder),
              count: remainingIds.length,
              sampleSubjects: remainingIds.slice(0, 3).map((id) => msgById.get(id)?.subject || "(No Subject)")
            });
          } else if (!topicSubfolder.isDryRunPlaceholder) {
            const res = await moveMessagesInChunks(remainingIds, topicSubfolder, "Sorting");
            totalMovedCount += res.movedCount;
            totalFailedCount += res.failedCount;
            for (const id of remainingIds) {
              const m = msgById.get(id);
              if (m) undoMoves.push({ id: m.id, fromPath: m.folder.path });
            }
          }
          remainingIds.forEach((id) => movedInPass2.add(id));
        }
      }
    }

    if (RUNTIME.yearSplitThreshold > 0) {
      for (const folder of foldersForSubjectPass.values()) {
        if (folder.isDryRunPlaceholder || folder.path === targetRootFolder.path) continue;
        const currentDepth = getRelativeDepth(targetRootFolder, folder);
        if (currentDepth >= RUNTIME.maxFolderDepth) continue;
        if (/^20\d{2}$/.test(folder.name)) continue;

        const folderMessages = (await getAllMessagesInFolder(folder)).filter(passesActiveMailGuards);
        if (folderMessages.length < RUNTIME.yearSplitThreshold) continue;

        const byYear = new Map();
        for (const m of folderMessages) {
          if (!m.date) continue;
          const yr = String(new Date(m.date).getFullYear());
          if (!byYear.has(yr)) byYear.set(yr, []);
          byYear.get(yr).push(m);
        }

        if (byYear.size > 1) {
          for (const [yr, yrMsgs] of byYear.entries()) {
            const yrFolder = await getOrCreateChildFolder(folder, yr, isDryRun, createdPathsSet);

            if (isDryRun) {
              totalMovedCount += yrMsgs.length;
              dryRunEntries.push({
                stage: "Pass 3 (Year)",
                destPath: yrFolder.path,
                isNewFolder: Boolean(yrFolder.isDryRunPlaceholder),
                count: yrMsgs.length,
                sampleSubjects: yrMsgs.slice(0, 3).map((m) => m.subject || "(No Subject)")
              });
            } else if (!yrFolder.isDryRunPlaceholder) {
              const res = await moveMessagesInChunks(yrMsgs.map((m) => m.id), yrFolder, "Year-splitting");
              totalMovedCount += res.movedCount;
              totalFailedCount += res.failedCount;
              for (const m of yrMsgs) {
                undoMoves.push({ id: m.id, fromPath: m.folder.path });
              }
            }
          }
        }
      }
    }

    await browser.storage.local.set({
      lastFilterCandidates: {
        timestamp: Date.now(),
        rootPath: targetRootFolder.path,
        items: filterCandidates
      }
    });

    if (isDryRun) {
      await browser.storage.local.set({
        lastDryRunPlan: {
          timestamp: Date.now(),
          rootPath: targetRootFolder.path,
          rootFolder: {
            accountId: targetRootFolder.accountId,
            path: targetRootFolder.path,
            name: targetRootFolder.name,
            type: targetRootFolder.type
          },
          scannedCount: rawMessages.length,
          skippedGuardCount,
          entries: dryRunEntries
        }
      });
      await appendActivityLog(
        "Dry-Run",
        targetRootFolder.path,
        `Staged ${totalMovedCount} planned moves across ${dryRunEntries.length} groups (${skippedGuardCount} skipped by guards)`
      );
      await openExtensionTab("dashboard.html");
    } else {
      if (undoMoves.length > 0) {
        await browser.storage.local.set({
          lastUndoJournal: {
            timestamp: Date.now(),
            accountId: targetRootFolder.accountId,
            rootPath: targetRootFolder.path,
            moves: undoMoves,
            createdPaths: Array.from(createdPathsSet)
          }
        });
      }
      await appendActivityLog(
        "Auto-Sort",
        targetRootFolder.path,
        `Sorted ${totalMovedCount} messages` +
        (totalFailedCount > 0 ? ` (${totalFailedCount} failed)` : "") +
        ` (${skippedGuardCount} skipped by guards)`
      );
    }
  } finally {
    setStatusBadge(false);
  }
}
