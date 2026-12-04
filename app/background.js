// ============================================================================
// Auto Hierarchical Sorter, Account Unsort, Options & Built-in Help (v2.8.0)
// ============================================================================

const DEFAULT_SETTINGS = {
  minDomainCount: 2,
  minLocalPartCount: 2,
  minSubjectCount: 3,
  maxFolderDepth: 3,
  enableLocalPartSplit: true,
  enableSubjectSplit: true,
  autoSortIncoming: false,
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
    "luma-mail.com", "lu.ma"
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
    "or", "our", "info", "admin", "support", "news", "newsletter", "team", "user"
  ].join(", ")
};

const BUILTIN_PROTECTED_TYPES = new Set([
  "drafts", "sent", "junk", "trash", "templates", "outbox", "archives"
]);

const BUILTIN_PROTECTED_NAMES = new Set([
  "drafts", "sent", "sent items", "sent mail", "spam", "junk", "junk e-mail",
  "deleted", "deleted items", "trash", "bin", "outbox", "templates", "archives"
]);

const MULTI_PART_TLDS = new Set([
  "co.uk", "org.uk", "ac.uk", "gov.uk", "me.uk", "net.uk",
  "com.au", "net.au", "org.au", "co.nz", "co.za"
]);

const STRIP_DOMAIN_TOKENS = /(direct|online|group|mail|email|hq|app|uk|global|accounts|calendar)$/i;

let RUNTIME = buildRuntimeConfig(DEFAULT_SETTINGS);
let markedSourceFolder = null;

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

  return {
    minDomainCount: Math.max(1, Number(s.minDomainCount) || 2),
    minLocalPartCount: Math.max(1, Number(s.minLocalPartCount) || 2),
    minSubjectCount: Math.max(2, Number(s.minSubjectCount) || 3),
    maxFolderDepth: Math.max(1, Number(s.maxFolderDepth) || 3),
    enableLocalPartSplit: Boolean(s.enableLocalPartSplit),
    enableSubjectSplit: Boolean(s.enableSubjectSplit),
    autoSortIncoming: Boolean(s.autoSortIncoming),
    dryRunMode: Boolean(s.dryRunMode),
    showDestructiveMenus: Boolean(s.showDestructiveMenus),
    aliasRules: parseAliasRules(s.customAliases),
    relayDomains: parseTokenList(s.relayDomains),
    protectedFolderNames: allProtectedNames,
    ignoredLocalParts: parseTokenList(s.ignoredLocalParts),
    stopWords: parseTokenList(s.stopWords)
  };
}

async function openHelpTab() {
  const url = browser.runtime.getURL("help.html");
  const existingTabs = await browser.tabs.query({ url });
  if (existingTabs && existingTabs.length > 0) {
    await browser.tabs.update(existingTabs[0].id, { active: true });
    return;
  }
  await browser.tabs.create({ url });
}

async function reloadSettingsAndMenus() {
  const stored = await browser.storage.local.get(DEFAULT_SETTINGS);
  RUNTIME = buildRuntimeConfig(stored);
  await rebuildContextMenus();
}

// ============================================================================
// Context Menus (Dynamically Reflects showDestructiveMenus Option + Help)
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

reloadSettingsAndMenus();

// Optional: Live incoming mail auto-sort when enabled in Options
browser.messages.onNewMailReceived.addListener(async (folder) => {
  if (!RUNTIME.autoSortIncoming) return;
  if (folder.type !== "inbox") return;
  console.log(`[AutoSorter] New mail received in "${folder.path}" — running incremental sort...`);
  try {
    await runHierarchicalSort(folder);
  } catch (err) {
    console.error("[AutoSorter] Incoming auto-sort failed:", err);
  }
});

browser.menus.onClicked.addListener(async (info) => {
  if (info.menuItemId === "open-options") {
    await browser.runtime.openOptionsPage();
    return;
  }

  if (info.menuItemId === "open-help") {
    await openHelpTab();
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

      if (!targetRoot || isProtectedSpecialFolder(targetRoot)) {
        console.warn("[AutoSorter] Cannot sort a protected special folder.");
        return;
      }

      console.log(`[AutoSorter] Starting hierarchical sort on "${targetRoot.name}" (${targetRoot.path})${RUNTIME.dryRunMode ? " [DRY RUN]" : ""}...`);
      await runHierarchicalSort(targetRoot);
      console.log(`[AutoSorter] Completed sort on "${targetRoot.name}".`);
    } catch (err) {
      console.error("[AutoSorter] Error during sort:", err);
    }
  } else if (info.menuItemId === "unsort-to-inbox") {
    try {
      if (selectedAccount) {
        console.log(`[AutoSorter] Starting account-wide unsort for "${selectedAccount.name}"${RUNTIME.dryRunMode ? " [DRY RUN]" : ""}...`);
        await unsortAccountToInbox(selectedAccount.id);
      } else if (selectedFolder) {
        console.log(`[AutoSorter] Starting folder unsort on "${selectedFolder.name}" (${selectedFolder.path})${RUNTIME.dryRunMode ? " [DRY RUN]" : ""}...`);
        await unsortSubtreeToInbox(selectedFolder);
      }
      console.log("[AutoSorter] Unsort complete.");
    } catch (err) {
      console.error("[AutoSorter] Error during unsort:", err);
    }
  } else if (info.menuItemId === "merge-mark-source" && selectedFolder) {
    if (isProtectedSpecialFolder(selectedFolder) || selectedFolder.type === "inbox") {
      console.warn("[AutoSorter] Cannot mark Inbox or a protected folder for merge.");
      return;
    }
    markedSourceFolder = selectedFolder;
    await browser.menus.update("merge-into-target", {
      title: `Remediation: Merge "${selectedFolder.name}" Here & Delete Empty`,
      enabled: true
    });
    console.log(`[AutoSorter] Marked "${selectedFolder.path}" for merge. Right-click destination folder next.`);
  } else if (info.menuItemId === "merge-into-target" && markedSourceFolder && selectedFolder) {
    if (markedSourceFolder.path === selectedFolder.path) {
      console.warn("[AutoSorter] Source and destination folders are identical.");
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
      console.error("[AutoSorter] Merge remediation failed:", err);
    }
  }
});

// ============================================================================
// Protection & Depth Helpers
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
      if (!isProtected) {
        safeFolders.push(f);
      }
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
      if (!isProtected) {
        folders.push(f);
      }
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
    console.error(`[AutoSorter] Could not locate Inbox for accountId "${accountId}".`);
    return;
  }
  const allSafeFolders = await collectSafeAccountFolders(accountId);
  await executeUnsortToInbox(allSafeFolders, inboxFolder);
}

async function unsortSubtreeToInbox(targetFolder) {
  if (isProtectedSpecialFolder(targetFolder)) {
    console.warn(`[AutoSorter] "${targetFolder.name}" is a protected folder and will not be touched.`);
    return;
  }
  const inboxFolder = await findAccountInbox(targetFolder.accountId);
  if (!inboxFolder) {
    console.error(`[AutoSorter] Could not locate Inbox for accountId "${targetFolder.accountId}".`);
    return;
  }
  const allSafeFolders = await collectSafeSubtree(targetFolder);
  await executeUnsortToInbox(allSafeFolders, inboxFolder);
}

async function executeUnsortToInbox(candidateFolders, inboxFolder) {
  const deepestFirst = candidateFolders
    .filter((f) => f.path !== inboxFolder.path && f.type !== "inbox" && !isProtectedSpecialFolder(f))
    .sort((a, b) => b.path.length - a.path.length);

  let totalMoved = 0;

  for (const folder of deepestFirst) {
    const msgs = await getAllMessagesInFolder(folder);
    if (msgs.length > 0) {
      const ids = msgs.map((m) => m.id);
      console.log(`[AutoSorter] ${RUNTIME.dryRunMode ? "[DRY RUN] Would move" : "Unsort: Moving"} ${ids.length} messages from ${folder.path} -> ${inboxFolder.path}`);
      if (!RUNTIME.dryRunMode) {
        await browser.messages.move(ids, inboxFolder);
      }
      totalMoved += ids.length;
    }
  }

  console.log(`[AutoSorter] Unsort ${RUNTIME.dryRunMode ? "would move" : "moved"} ${totalMoved} total messages into "${inboxFolder.path}".`);

  for (const folder of deepestFirst) {
    if (folder.path === inboxFolder.path || folder.type === "inbox" || isProtectedSpecialFolder(folder)) {
      continue;
    }
    if (RUNTIME.dryRunMode) {
      console.log(`[AutoSorter] [DRY RUN] Would delete empty folder ${folder.path}`);
      continue;
    }
    try {
      const remainingMsgs = await getAllMessagesInFolder(folder);
      const remainingSubs = await browser.folders.getSubFolders(folder, false);
      if (remainingMsgs.length === 0 && remainingSubs.length === 0) {
        console.log(`[AutoSorter] Unsort: Deleting empty folder ${folder.path}`);
        await browser.folders.delete(folder);
      }
    } catch (err) {
      console.warn(`[AutoSorter] Could not delete folder ${folder.path}:`, err);
    }
  }
}

// ============================================================================
// Fine-Grained Folder Merge Remediation
// ============================================================================

async function mergeFolderIntoTarget(sourceFolder, destParentFolder) {
  if (isProtectedSpecialFolder(sourceFolder) || sourceFolder.type === "inbox") {
    console.warn("[AutoSorter] Cannot merge Inbox or a protected special folder.");
    return;
  }

  console.log(`[AutoSorter] ${RUNTIME.dryRunMode ? "[DRY RUN] Would merge" : "Merging"} "${sourceFolder.path}" -> "${destParentFolder.path}"...`);

  const directMsgs = await getAllMessagesInFolder(sourceFolder);
  if (directMsgs.length > 0 && !RUNTIME.dryRunMode) {
    await browser.messages.move(directMsgs.map((m) => m.id), destParentFolder);
  }

  async function mergeChildren(srcParent, dstParent) {
    const children = await browser.folders.getSubFolders(srcParent, false);
    for (const child of children) {
      if (isProtectedSpecialFolder(child)) continue;
      if (RUNTIME.dryRunMode) {
        console.log(`[AutoSorter] [DRY RUN] Would merge subfolder "${child.path}" -> "${dstParent.path}/${child.name}"`);
        continue;
      }
      const dstChild = await getOrCreateChildFolder(dstParent, child.name);
      const childMsgs = await getAllMessagesInFolder(child);
      if (childMsgs.length > 0) {
        await browser.messages.move(childMsgs.map((m) => m.id), dstChild);
      }
      await mergeChildren(child, dstChild);

      const remMsgs = await getAllMessagesInFolder(child);
      const remSubs = await browser.folders.getSubFolders(child, false);
      if (remMsgs.length === 0 && remSubs.length === 0) {
        await browser.folders.delete(child);
      }
    }
  }

  await mergeChildren(sourceFolder, destParentFolder);

  if (!RUNTIME.dryRunMode) {
    const finalMsgs = await getAllMessagesInFolder(sourceFolder);
    const finalSubs = await browser.folders.getSubFolders(sourceFolder, false);
    if (finalMsgs.length === 0 && finalSubs.length === 0) {
      await browser.folders.delete(sourceFolder);
      console.log(`[AutoSorter] Successfully merged and removed "${sourceFolder.name}".`);
    }
  }
}

// ============================================================================
// Domain, Display Name & Alias Canonicalization Helpers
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

  const localPart = cleanLocal && !RUNTIME.ignoredLocalParts.has(cleanLocal)
    ? formatTitleTokens(cleanLocal)
    : null;

  return {
    brand,
    localPart,
    fullDomain,
    displayName: extractDisplayName(author)
  };
}

// ============================================================================
// Subject Topic Extraction
// ============================================================================

function extractCandidateTopics(subject) {
  if (!subject) return [];
  const cleaned = subject
    .replace(/^(re|fwd|fw):\s*/gi, "")
    .replace(/\[[^\]]+\]/g, " ")
    .replace(/[0-9#]+/g, " ")
    .replace(/[^\w\s-]/g, " ")
    .trim();

  const words = cleaned
    .split(/\s+/)
    .filter((w) => w.length >= 3 && !RUNTIME.stopWords.has(w.toLowerCase()));

  const candidates = new Set();

  for (const w of words) {
    candidates.add(w.charAt(0).toUpperCase() + w.slice(1).toLowerCase());
  }

  for (let i = 0; i < words.length - 1; i++) {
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

    if (parsed.displayName) {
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

    const dispKey = parsed.displayName.toLowerCase();
    if (displayToBrand.has(dispKey)) continue;

    const recipientNames = (msg.recipients || []).map(extractDisplayName).filter(Boolean);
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
    const subSender = fromDisp && fromDisp.toLowerCase() !== aliasTarget.toLowerCase()
      ? formatTitleTokens(fromDisp)
      : parsed.localPart;
    return { brand: aliasTarget, localPart: subSender };
  }

  const { displayToBrand, subjectPhraseToBrand } = identityGraph;

  if (!isPlatformRelay(parsed.fullDomain)) {
    return { brand: parsed.brand, localPart: parsed.localPart };
  }

  const fromDisp = parsed.displayName;
  const fromKey = fromDisp ? fromDisp.toLowerCase() : null;

  if (fromKey && displayToBrand.has(fromKey)) {
    const orgName = displayToBrand.get(fromKey);
    const subSender = fromKey !== orgName.toLowerCase() ? formatTitleTokens(fromDisp) : null;
    return { brand: orgName, localPart: subSender };
  }

  for (const phrase of extractTwoWordPhrases(msg.subject)) {
    const pKey = phrase.toLowerCase();
    if (subjectPhraseToBrand.has(pKey)) {
      const orgName = subjectPhraseToBrand.get(pKey);
      const subSender = fromKey && fromKey !== orgName.toLowerCase()
        ? formatTitleTokens(fromDisp)
        : null;
      return { brand: orgName, localPart: subSender };
    }
  }

  const candidateNames = [
    fromDisp,
    ...(msg.recipients || []).map(extractDisplayName)
  ].filter(Boolean);

  for (const cand of candidateNames) {
    const candSkel = getDomainSkeleton(cand);
    for (const [exSkel, folderObj] of existingFolderBySkel.entries()) {
      if (areRelatedBrands(candSkel, exSkel)) {
        const subSender = fromKey && fromKey !== folderObj.name.toLowerCase()
          ? formatTitleTokens(fromDisp)
          : null;
        return { brand: folderObj.name, localPart: subSender };
      }
    }
  }

  if (fromDisp && !RUNTIME.stopWords.has(fromKey)) {
    return { brand: fromDisp, localPart: null };
  }

  return { brand: parsed.brand, localPart: parsed.localPart };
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

async function getOrCreateChildFolder(parentFolder, targetName) {
  const children = await browser.folders.getSubFolders(parentFolder, false);
  const existing = children.find(
    (f) => f.name.toLowerCase() === targetName.toLowerCase()
  );
  if (existing) return existing;
  if (RUNTIME.dryRunMode) {
    console.log(`[AutoSorter] [DRY RUN] Would create folder "${parentFolder.path}/${targetName}"`);
    return {
      name: targetName,
      path: `${parentFolder.path}/${targetName}`,
      accountId: parentFolder.accountId,
      isDryRunPlaceholder: true
    };
  }
  return await browser.folders.create(parentFolder, targetName);
}

// ============================================================================
// Main Hierarchical Sort Pipeline
// ============================================================================

async function runHierarchicalSort(targetRootFolder) {
  const subtreeFolders = await collectSafeSubtree(targetRootFolder);
  const existingFolderBySkel = new Map();

  for (const f of subtreeFolders) {
    if (f.path === targetRootFolder.path) continue;
    const skel = getDomainSkeleton(f.name);
    if (skel && !existingFolderBySkel.has(skel)) {
      existingFolderBySkel.set(skel, f);
    }
  }

  const allMessages = [];
  for (const folder of subtreeFolders) {
    const msgs = await getAllMessagesInFolder(folder);
    allMessages.push(...msgs);
  }

  const identityGraph = buildIdentityGraph(allMessages, existingFolderBySkel);

  console.log(
    `[AutoSorter] Indexed ${subtreeFolders.length} folders, ${allMessages.length} messages, ` +
    `${identityGraph.displayToBrand.size} sender links, and ${identityGraph.subjectPhraseToBrand.size} subject-brand bridges.`
  );

  // ==========================================================================
  // PASS 1A: Canonical Domain, Custom Alias & Relay Entity Grouping
  // ==========================================================================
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
      domainBuckets.set(bucketKey, { existingFolder, brandName: resolvedName, items: [] });
    } else if (!existingFolder && resolvedName.length < domainBuckets.get(bucketKey).brandName.length) {
      domainBuckets.get(bucketKey).brandName = resolvedName;
    }
    domainBuckets.get(bucketKey).items.push({ msg, localPart: identity.localPart });
  }

  // ==========================================================================
  // PASS 1B: Local-Part / Relay Sender Sub-Clustering & Batched Move Execution
  // ==========================================================================
  const movePlan = new Map();
  const foldersForSubjectPass = new Map();
  foldersForSubjectPass.set(targetRootFolder.path, targetRootFolder);

  function queueMove(destFolder, msg) {
    if (msg.folder.path === destFolder.path || msg.folder.path.startsWith(destFolder.path + "/")) {
      return;
    }
    if (!movePlan.has(destFolder.path)) {
      movePlan.set(destFolder.path, { folder: destFolder, ids: [] });
    }
    movePlan.get(destFolder.path).ids.push(msg.id);
  }

  for (const bucket of domainBuckets.values()) {
    if (!bucket.existingFolder && bucket.items.length < RUNTIME.minDomainCount) {
      continue;
    }

    if (!bucket.existingFolder && RUNTIME.maxFolderDepth < 1) {
      continue;
    }

    const domainFolder = bucket.existingFolder
      || await getOrCreateChildFolder(targetRootFolder, bucket.brandName);

    const domainDepth = getRelativeDepth(targetRootFolder, domainFolder);
    foldersForSubjectPass.set(domainFolder.path, domainFolder);

    if (!RUNTIME.enableLocalPartSplit || domainDepth >= RUNTIME.maxFolderDepth) {
      for (const { msg } of bucket.items) {
        queueMove(domainFolder, msg);
      }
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
          || await getOrCreateChildFolder(domainFolder, localName);

        foldersForSubjectPass.set(localFolder.path, localFolder);
        for (const msg of localMsgs) {
          queueMove(localFolder, msg);
        }
      } else {
        ungroupedMsgs.push(...localMsgs);
      }
    }

    for (const msg of ungroupedMsgs) {
      queueMove(domainFolder, msg);
    }
  }

  for (const { folder, ids } of movePlan.values()) {
    if (ids.length > 0) {
      console.log(`[AutoSorter] ${RUNTIME.dryRunMode ? "[DRY RUN] Pass 1: Would move" : "Pass 1: Moving"} ${ids.length} messages -> ${folder.path}`);
      if (!RUNTIME.dryRunMode && !folder.isDryRunPlaceholder) {
        await browser.messages.move(ids, folder);
      }
    }
  }

  // ==========================================================================
  // PASS 2: Subject Phrase Sub-Clustering inside Active Leaf Folders
  // ==========================================================================
  if (!RUNTIME.enableSubjectSplit) return;

  for (const folder of foldersForSubjectPass.values()) {
    if (folder.isDryRunPlaceholder) continue;
    const currentDepth = getRelativeDepth(targetRootFolder, folder);
    if (currentDepth >= RUNTIME.maxFolderDepth) continue;

    const folderMessages = await getAllMessagesInFolder(folder);
    if (folderMessages.length < RUNTIME.minSubjectCount) continue;

    const topicMap = new Map();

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

      const topicSubfolder = await getOrCreateChildFolder(folder, topic);
      console.log(`[AutoSorter] ${RUNTIME.dryRunMode ? "[DRY RUN] Pass 2: Would move" : "Pass 2: Moving"} ${remainingIds.length} messages -> ${topicSubfolder.path}`);
      if (!RUNTIME.dryRunMode && !topicSubfolder.isDryRunPlaceholder) {
        await browser.messages.move(remainingIds, topicSubfolder);
      }
      remainingIds.forEach((id) => movedInPass2.add(id));
    }
  }
}
