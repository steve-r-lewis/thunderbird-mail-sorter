// ============================================================================
// Auto Hierarchical Sorter & Fine-Grained Remediation Utility (v2.4.0)
// ============================================================================

const CONFIG = {
  MIN_DOMAIN_COUNT: 2,      // Minimum emails from a brand/entity before creating a new folder
  MIN_LOCAL_PART_COUNT: 2,  // Minimum emails for a local-part subfolder (e.g. "Me", "Admin")
  MIN_SUBJECT_COUNT: 3      // Minimum emails sharing a subject phrase to create a subfolder
};

const MULTI_PART_TLDS = new Set([
  "co.uk", "org.uk", "ac.uk", "gov.uk", "me.uk", "net.uk",
  "com.au", "net.au", "org.au", "co.nz", "co.za"
]);

// Known third-party platforms/relays whose domain should NOT become a standalone folder
// unless no parent organisation can be resolved
const PLATFORM_RELAY_DOMAINS = new Set([
  "zoom.us", "zohocalendar.com", "eventbrite.com", "eventbrite.co.uk",
  "calendly.com", "meetup.com", "webcollect.org.uk", "patreon.com",
  "substack.com", "beehiiv.com", "convertkit.com", "mailchi.mp",
  "luma-mail.com", "lu.ma"
]);

// Prevent common English words from ever becoming top-level brand folders (e.g. "Or", "Our")
const INVALID_BRAND_NAMES = new Set([
  "or", "our", "the", "and", "for", "with", "from", "mail", "email", "info",
  "admin", "support", "noreply", "no-reply", "news", "newsletter", "team", "user"
]);

const STRIP_DOMAIN_TOKENS = /(direct|online|group|mail|email|hq|app|uk|global|accounts|calendar)$/i;

const IGNORED_LOCAL_PARTS = new Set([
  "noreply", "no-reply", "donotreply", "do-not-reply",
  "bounce", "bounces", "mailer-daemon", "postmaster", "notification", "notifications"
]);

const STOP_WORDS = new Set([
  "the", "and", "for", "with", "your", "you", "from", "that", "this", "are",
  "have", "has", "was", "were", "will", "can", "new", "update", "alert",
  "notification", "email", "message", "fwd", "re", "into", "out", "about",
  "now", "here", "today", "week", "month", "year", "order", "account", "hour",
  "reminder", "confirmed", "seat", "one", "day", "away", "kicking", "off", "excited"
]);

// State for two-click fine-grained folder merge remediation
let markedSourceFolder = null;

// ============================================================================
// Context Menus (Sort, Fine-Grained Merge Remediation, and Testing Rollback)
// ============================================================================

browser.menus.create({
  id: "auto-sort-tree",
  title: "Auto-Sort Folder Tree (Domain → Sender → Subject)",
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
  title: "Remediation: Merge Marked Folder Here & Delete Empty",
  contexts: ["folder_pane"],
  enabled: false
});

browser.menus.create({
  id: "sep-2",
  type: "separator",
  contexts: ["folder_pane"]
});

browser.menus.create({
  id: "rollback-keep-folders",
  title: "Testing Rollback: Move All Subfolder Mail Here (Keep Empty Folders)",
  contexts: ["folder_pane"]
});

browser.menus.create({
  id: "rollback-delete-folders",
  title: "Testing Rollback: Move All Subfolder Mail Here & Delete Empty Subfolders",
  contexts: ["folder_pane"]
});

browser.menus.onClicked.addListener(async (info) => {
  if (!info.selectedFolder) return;
  const target = info.selectedFolder;

  if (info.menuItemId === "auto-sort-tree") {
    console.log(`[AutoSorter] Starting hierarchical sort on "${target.name}" (${target.path})...`);
    try {
      await runHierarchicalSort(target);
      console.log(`[AutoSorter] Completed sort on "${target.name}".`);
    } catch (err) {
      console.error("[AutoSorter] Error during sort:", err);
    }
  } else if (info.menuItemId === "merge-mark-source") {
    markedSourceFolder = target;
    await browser.menus.update("merge-into-target", {
      title: `Remediation: Merge "${target.name}" Here & Delete Empty`,
      enabled: true
    });
    console.log(`[AutoSorter] Marked "${target.path}" for merge. Right-click destination folder next.`);
  } else if (info.menuItemId === "merge-into-target" && markedSourceFolder) {
    if (markedSourceFolder.path === target.path) {
      console.warn("[AutoSorter] Source and destination folders are identical.");
      return;
    }
    try {
      await mergeFolderIntoTarget(markedSourceFolder, target);
      markedSourceFolder = null;
      await browser.menus.update("merge-into-target", {
        title: "Remediation: Merge Marked Folder Here & Delete Empty",
        enabled: false
      });
    } catch (err) {
      console.error("[AutoSorter] Merge remediation failed:", err);
    }
  } else if (info.menuItemId === "rollback-keep-folders") {
    await rollbackSubtreeToRoot(target, false);
  } else if (info.menuItemId === "rollback-delete-folders") {
    await rollbackSubtreeToRoot(target, true);
  }
});

// ============================================================================
// Fine-Grained Folder Merge Remediation (Preserves Subfolder Structure)
// ============================================================================

async function mergeFolderIntoTarget(sourceFolder, destParentFolder) {
  console.log(`[AutoSorter] Merging "${sourceFolder.path}" -> "${destParentFolder.path}"...`);

  // 1. Move any direct root messages from sourceFolder into destParentFolder
  const directMsgs = await getAllMessagesInFolder(sourceFolder);
  if (directMsgs.length > 0) {
    await browser.messages.move(directMsgs.map((m) => m.id), destParentFolder);
  }

  // 2. Recursively merge child subfolders (so e.g. Om-Asnani moves intact under Outskill)
  async function mergeChildren(srcParent, dstParent) {
    const children = await browser.folders.getSubFolders(srcParent, false);
    for (const child of children) {
      const dstChild = await getOrCreateChildFolder(dstParent, child.name);
      const childMsgs = await getAllMessagesInFolder(child);
      if (childMsgs.length > 0) {
        await browser.messages.move(childMsgs.map((m) => m.id), dstChild);
      }
      await mergeChildren(child, dstChild);

      // Delete child if now empty
      const remMsgs = await getAllMessagesInFolder(child);
      const remSubs = await browser.folders.getSubFolders(child, false);
      if (remMsgs.length === 0 && remSubs.length === 0) {
        await browser.folders.delete(child);
      }
    }
  }

  await mergeChildren(sourceFolder, destParentFolder);

  // 3. Delete sourceFolder if completely empty
  const finalMsgs = await getAllMessagesInFolder(sourceFolder);
  const finalSubs = await browser.folders.getSubFolders(sourceFolder, false);
  if (finalMsgs.length === 0 && finalSubs.length === 0) {
    await browser.folders.delete(sourceFolder);
    console.log(`[AutoSorter] Successfully merged and removed "${sourceFolder.name}".`);
  }
}

// ============================================================================
// Testing Rollback Utility
// ============================================================================

async function rollbackSubtreeToRoot(targetRootFolder, deleteEmptySubfolders) {
  const allFolders = await collectSubtree(targetRootFolder);
  const subFolders = allFolders
    .filter((f) => f.path !== targetRootFolder.path)
    .sort((a, b) => b.path.length - a.path.length);

  let totalMoved = 0;

  for (const sub of subFolders) {
    const msgs = await getAllMessagesInFolder(sub);
    if (msgs.length > 0) {
      const ids = msgs.map((m) => m.id);
      await browser.messages.move(ids, targetRootFolder);
      totalMoved += ids.length;
    }
  }

  console.log(`[AutoSorter] Rollback moved ${totalMoved} messages into "${targetRootFolder.name}".`);

  if (deleteEmptySubfolders) {
    for (const sub of subFolders) {
      try {
        const remainingMsgs = await getAllMessagesInFolder(sub);
        const remainingChildren = await browser.folders.getSubFolders(sub, false);
        if (remainingMsgs.length === 0 && remainingChildren.length === 0) {
          await browser.folders.delete(sub);
        }
      } catch (err) {
        console.warn(`[AutoSorter] Could not delete folder ${sub.path}:`, err);
      }
    }
  }
}

// ============================================================================
// Domain, Display Name & Sender Canonicalization Helpers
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

  // Support 4+ char root brands (e.g. "zoho" merging "zohoaccounts" / "zohocalendar",
  // "zoom" merging "zoomwebinarsandevents")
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
    .replace(/[<>:"/\|?*]+/g, "")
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
  if (PLATFORM_RELAY_DOMAINS.has(fullDomain)) return true;
  for (const relay of PLATFORM_RELAY_DOMAINS) {
    if (fullDomain.endsWith("." + relay)) return true;
  }
  return false;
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

  if (!rootName || rootName.length < 2 || INVALID_BRAND_NAMES.has(rootName.toLowerCase())) {
    return null;
  }

  const brand = formatTitleTokens(rootName);

  const cleanLocal = rawLocal
    .split("+")[0]
    .replace(/[._-]*\d+$/, "")
    .trim();

  const localPart = cleanLocal && !IGNORED_LOCAL_PARTS.has(cleanLocal)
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
    .filter((w) => w.length >= 3 && !STOP_WORDS.has(w.toLowerCase()));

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
  const displayToBrand = new Map();       // lowercase displayName -> canonical Brand
  const subjectPhraseToBrand = new Map(); // lowercase 2-word phrase -> canonical Brand

  // Step 1: Index direct (non-relay) senders & their distinctive 2-word subject phrases
  // e.g. @outskill.com sends "Generative Training" & "Generative Mastermind" -> maps those phrases to "Outskill"
  const phraseBrandCounts = new Map(); // phrase -> Map<brandName, count>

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

  // Only keep subject phrases uniquely owned by a single brand (avoids generic collisions)
  for (const [pKey, bMap] of phraseBrandCounts.entries()) {
    if (bMap.size === 1) {
      const [onlyBrand] = bMap.keys();
      subjectPhraseToBrand.set(pKey, onlyBrand);
    }
  }

  // Step 2: Link relay senders via To: recipients OR shared subject phrases
  // e.g. "Om Asnani <no-reply@zoom.us>" has subject "Generative AI Training" -> links "Om Asnani" to "Outskill"!
  for (const msg of allMessages) {
    const parsed = parseAuthorAddress(msg.author || "");
    if (!parsed || !isPlatformRelay(parsed.fullDomain) || !parsed.displayName) continue;

    const dispKey = parsed.displayName.toLowerCase();
    if (displayToBrand.has(dispKey)) continue;

    // 2a. Check To: recipient display names against existing folders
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

    // 2b. Check if this relay email's subject shares a 2-word phrase with a known brand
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
  const { displayToBrand, subjectPhraseToBrand } = identityGraph;

  if (!isPlatformRelay(parsed.fullDomain)) {
    return { brand: parsed.brand, localPart: parsed.localPart };
  }

  const fromDisp = parsed.displayName;
  const fromKey = fromDisp ? fromDisp.toLowerCase() : null;

  // 1. Learned Display Name -> Organisation link (e.g. "Om Asnani" -> "Outskill")
  if (fromKey && displayToBrand.has(fromKey)) {
    const orgName = displayToBrand.get(fromKey);
    const subSender = fromKey !== orgName.toLowerCase() ? formatTitleTokens(fromDisp) : null;
    return { brand: orgName, localPart: subSender };
  }

  // 2. Direct subject-phrase match to a known brand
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

  // 3. Check From & To display names against existing subtree folders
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

  // 4. Fallback for relay senders without an external org match:
  //    Use Display Name if meaningful, otherwise fall back to clean brand ("Zoho", "Zoom")
  if (fromDisp && !INVALID_BRAND_NAMES.has(fromKey)) {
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

async function collectSubtree(rootFolder) {
  const folders = [rootFolder];
  const children = await browser.folders.getSubFolders(rootFolder, true);

  function walk(list) {
    for (const f of list) {
      folders.push(f);
      if (f.subFolders && f.subFolders.length > 0) {
        walk(f.subFolders);
      }
    }
  }
  walk(children);
  return folders;
}

async function getOrCreateChildFolder(parentFolder, targetName) {
  const children = await browser.folders.getSubFolders(parentFolder, false);
  const existing = children.find(
    (f) => f.name.toLowerCase() === targetName.toLowerCase()
  );
  if (existing) return existing;
  return await browser.folders.create(parentFolder, targetName);
}

// ============================================================================
// Main Hierarchical Sort Pipeline
// ============================================================================

async function runHierarchicalSort(targetRootFolder) {
  const subtreeFolders = await collectSubtree(targetRootFolder);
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
  // PASS 1A: Canonical Domain & Subject-Bridged Relay Entity Grouping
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
          // Prefer the shorter canonical root name (e.g. "Zoho" over "Zohoaccounts", "Zoom" over "Zoom Webinars...")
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
    if (!bucket.existingFolder && bucket.items.length < CONFIG.MIN_DOMAIN_COUNT) {
      continue;
    }

    const domainFolder = bucket.existingFolder
      || await getOrCreateChildFolder(targetRootFolder, bucket.brandName);

    foldersForSubjectPass.set(domainFolder.path, domainFolder);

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

    const existingChildren = await browser.folders.getSubFolders(domainFolder, false);
    const hasMultipleLocals = localGroups.size > 1;

    for (const [localName, localMsgs] of localGroups.entries()) {
      const existingLocalFolder = existingChildren.find(
        (f) => f.name.toLowerCase() === localName.toLowerCase()
      );

      if (existingLocalFolder || (hasMultipleLocals && localMsgs.length >= CONFIG.MIN_LOCAL_PART_COUNT)) {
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
      console.log(`[AutoSorter] Pass 1: Moving ${ids.length} messages -> ${folder.path}`);
      await browser.messages.move(ids, folder);
    }
  }

  // ==========================================================================
  // PASS 2: Subject Phrase Sub-Clustering inside Active Leaf Folders
  // ==========================================================================
  for (const folder of foldersForSubjectPass.values()) {
    const folderMessages = await getAllMessagesInFolder(folder);
    if (folderMessages.length < CONFIG.MIN_SUBJECT_COUNT) continue;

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
      .filter(([, ids]) => ids.length >= CONFIG.MIN_SUBJECT_COUNT)
      .sort((a, b) => b[1].length - a[1].length || b[0].length - a[0].length);

    const movedInPass2 = new Set();

    for (const [topic, msgIds] of sortedTopics) {
      const remainingIds = msgIds.filter((id) => !movedInPass2.has(id));
      if (remainingIds.length < CONFIG.MIN_SUBJECT_COUNT) continue;

      const topicSubfolder = await getOrCreateChildFolder(folder, topic);
      console.log(`[AutoSorter] Pass 2: Moving ${remainingIds.length} messages -> ${topicSubfolder.path}`);
      await browser.messages.move(remainingIds, topicSubfolder);
      remainingIds.forEach((id) => movedInPass2.add(id));
    }
  }
}
