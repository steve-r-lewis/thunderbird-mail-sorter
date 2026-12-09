/**
 * @fileoverview Background service script for Auto Hierarchical Sorter (v3.6.22).
 *
 * ============================================================================
 * ARCHITECTURE & STORAGE SCHEMA OVERVIEW (FOR HUMAN & MACHINE DEVELOPERS)
 * ============================================================================
 *
 * 1. Canonical Ownership Policy:
 *    This add-on is the sole owner of folder creation and folder-to-folder message
 *    moves. Complementary Thunderbird Message Filters exported via `dashboard.js`
 *    are strictly non-move (`AddTag` / `Mark flagged`) so no competing rules fight
 *    the multi-pass folder hierarchy.
 *
 * 2. Multi-Pass Sorting Pipeline (`runHierarchicalSort`):
 *    - Step 0 (Taxonomy Indexing): Walks all non-protected folders beneath
 *      `targetRootFolder` so pre-existing curated subfolders (e.g. `Screwfix/Electricfix`)
 *      attract matching emails automatically.
 *    - Step 1 (Identity Graph): Builds `displayToBrand` and `subjectPhraseToBrand`
 *      from non-relay senders so third-party platform relays (`zoom.us`, `zohocalendar.com`)
 *      resolve back to the true host organisation (e.g. `Om Asnani` -> `Outskill`).
 *    - Pass 1A (Brand Grouping): Groups messages by Custom Brand Alias -> Identity Graph ->
 *      fuzzy-matched domain skeleton (`areRelatedBrands`).
 *    - Pass 1B (Sender / Local-Part Sub-Clustering): Splits multi-mailbox domains
 *      (e.g. `me@` and `admin@`) into subfolders unless local-part is ignored or
 *      machine-generated (`isMachineGeneratedLocalPart`).
 *    - Pass 2 (Subject Topic Clustering): Extracts clean 1- and 2-word topic phrases
 *      (`extractCandidateTopics`) inside leaf folders and groups recurring topics.
 *    - Pass 3 (Optional Year Splitting): Subdivides leaf folders exceeding
 *      `yearSplitThreshold` into `YYYY` subfolders.
 *
 * 3. `browser.storage.local` Persisted Keys:
 *    - User settings keys: All keys defined in `DEFAULT_SETTINGS`.
 *    - `activityLog`: `Array<{ timestamp: number, action: string, target: string, summary: string }>`
 *      (capped at 75 most recent entries).
 *    - `lastIssue`: `{ timestamp: number, level: "Error"|"Warning", target: string, summary: string } | null`
 *    - `lastDryRunPlan`: the latest Dry-Run, shown in the Preview panel and applied by
 *      `APPLY_STAGED_PREVIEW`. `kind` is "sort" (below), "unsort", "prune" or "merge"
 *      (see `stageDryRunPlan`). A sort plan is `{
 *        kind: "sort",
 *        timestamp: number,
 *        rootPath: string,
 *        rootFolder: { accountId: string, path: string, name: string, type?: string },
 *        scannedCount: number,
 *        skippedGuardCount: number,
 *        entries: Array<{ stage: string, destPath: string, isNewFolder: boolean, count: number, sampleSubjects: string[] }>
 *      } | null`
 *    - `lastFilterCandidates`: `{
 *        timestamp: number,
 *        rootPath: string,
 *        items: Array<{ brand: string, domains: string[], count: number, isAlias: boolean, sampleSubjects: string[] }>
 *      } | null`
 *    - `lastUndoJournal`: `{
 *        timestamp: number,
 *        accountId: string,
 *        rootPath: string,
 *        moves: Array<{ id: number, fromPath: string }>,
 *        createdPaths: string[]
 *      } | null`
 *
 * 4. Runtime Message Bus (`browser.runtime.onMessage` from `popup.js` / `dashboard.js`):
 *    - `GET_STATUS`           -> Returns live runner, queue, quiet-hours, undo, and issue state.
 *    - `CLEAR_LAST_ISSUE`     -> Clears `lastIssue` alert banner.
 *    - `FLUSH_PENDING_NOW`    -> Immediately processes `pendingInboxFolders`, bypassing quiet hours.
 *    - `OPEN_DASHBOARD`       -> Focuses or opens `dashboard.html`.
 *    - `OPEN_HELP`            -> Focuses or opens `help.html`.
 *    - `UNDO_LAST_SORT`       -> Executes `executeUndoLastSort()`.
 *    - `APPLY_STAGED_PREVIEW` -> Runs the staged Dry-Run live (`applyStagedDryRunPlan`).
 */

/**
 * Most new folders created in one Thunderbird session (and so the highest "Max New Folders
 * Per Run"). Thunderbird stopped creating folders after 503 in one session; 400 leaves headroom.
 */
const MAX_NEW_FOLDERS_CEILING = 400;

/**
 * New folders created so far in this Thunderbird session. Saved as `sessionFolderCount`
 * so that updating or reloading the add-on (which restarts this script but not
 * Thunderbird) does not hand out a fresh allowance; only a real Thunderbird start
 * (`runtime.onStartup`) or the user's "reset" button sets it back to 0.
 */
let sessionFoldersCreated = 0;
let thunderbirdStartSeen = false;

/** Loads the saved count (unless Thunderbird has just started, which resets it). */
async function loadSessionFolderCount() {
  if (thunderbirdStartSeen) return;
  const data = await browser.storage.local.get({ sessionFolderCount: 0 });
  const saved = Number(data.sessionFolderCount) || 0;
  if (!thunderbirdStartSeen) sessionFoldersCreated = Math.max(sessionFoldersCreated, saved);
}

async function saveSessionFolderCount() {
  try {
    await browser.storage.local.set({ sessionFolderCount: sessionFoldersCreated });
  } catch (_) {
    // the in-memory count still applies for this run
  }
}

async function resetSessionFolderCount() {
  sessionFoldersCreated = 0;
  await saveSessionFolderCount();
}


/** @type {Object} Default user settings persisted in `browser.storage.local`. */
const DEFAULT_SETTINGS = {
  minDomainCount: 2,
  minLocalPartCount: 2,
  minNewFolderCount: 3,
  minSubjectCount: 3,
  maxFolderDepth: 3,
  yearSplitThreshold: 0,
  moveBatchSize: 250,
  maxMessagesPerRun: 0,
  maxNewFoldersPerRun: 250,
  autoContinueRuns: true,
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
  showDestructiveMenus: true,
  customAliases: [
    "om asnani = Outskill",
    "zohocalendar = Zoho",
    "zohoaccounts = Zoho",
    "rol klingberg = Rol Klingberg",
    "hang gliderdev = Rol Klingberg"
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

/** Thunderbird `MailFolder.type` values that must never be sorted, unsorted, or deleted. */
const BUILTIN_PROTECTED_TYPES = new Set([
  "drafts", "sent", "junk", "trash", "templates", "outbox", "archives"
]);

/** Case-insensitive folder name fallback for POP3/IMAP providers lacking `folder.type`. */
const BUILTIN_PROTECTED_NAMES = new Set([
  "drafts", "sent", "sent items", "sent mail", "spam", "junk", "junk e-mail",
  "deleted", "deleted items", "trash", "bin", "outbox", "templates", "archives"
]);

/**
 * Generic display names emitted by third-party relay services.
 * Ignored during identity linking so a relay platform name is never mistaken
 * for a human host or parent organisation.
 */
const GENERIC_RELAY_DISPLAY_NAMES = new Set([
  "zoom", "zoom video communications", "zoom webinars", "zoho calendar", "zohocalendar",
  "eventbrite", "calendly", "meetup", "patreon", "substack", "beehiiv", "mailchimp",
  "luma", "webcollect", "no reply", "noreply", "do not reply", "donotreply", "notifications"
]);

/**
 * Newsletter / mailing platforms that send on behalf of many different authors.
 * Always treated as relays, on top of the user's own list (a saved list would
 * otherwise replace the defaults, so newer platforms would never be recognised).
 */
const BUILTIN_RELAY_DOMAINS = [
  "substack.com", "beehiiv.com", "convertkit.com", "ck.page", "ghost.io",
  "mailerlite.com", "mlsend.com", "mailchi.mp", "mcsv.net", "mcdlv.net",
  "kajabimail.com", "kajabimail.net", "circle.so", "discoursemail.com",
  "shopifyemail.com", "lemonsqueezy-mail.com", "patreon.com", "amazonses.com",
  "sendgrid.net", "mailgun.org", "sparkpostmail.com", "hubspotemail.net"
];

/**
 * Second-level labels used under two-letter country codes ("ebay.com.hk", "restec.or.jp"):
 * with one of these, the brand sits at `parts[length - 3]` too. Not "nhs": "login.nhs.uk"
 * is NHS, the same as "nhs.net".
 */
const COUNTRY_SECOND_LEVEL_LABELS = new Set([
  "co", "com", "net", "org", "ac", "gov", "edu", "or", "ne", "go", "ltd", "plc", "sch", "gob", "nic", "mil"
]);

/** Domain names too vague alone: they keep their ending ("notifications.gov.scot" -> "Gov.scot"). */
const VAGUE_ROOT_LABELS = new Set(["gov", "com", "net", "org", "edu"]);

/** Two-level country/entity TLDs where the registrable brand sits at `parts[length - 3]`. */
const MULTI_PART_TLDS = new Set([
  "co.uk", "org.uk", "ac.uk", "gov.uk", "me.uk", "net.uk",
  "com.au", "net.au", "org.au", "co.nz", "co.za"
]);

/**
 * Personal mailbox providers. Mail from these addresses is filed under the person
 * (display name, else the address's local part), never under "Gmail" / "Hotmail".
 */
const FREEMAIL_DOMAINS = new Set([
  "gmail.com", "googlemail.com", "hotmail.com", "hotmail.co.uk", "outlook.com", "outlook.co.uk",
  "live.com", "live.co.uk", "msn.com", "yahoo.com", "yahoo.co.uk", "ymail.com", "icloud.com",
  "me.com", "mac.com", "aol.com", "aol.co.uk", "btinternet.com", "btopenworld.com", "sky.com",
  "virginmedia.com", "blueyonder.co.uk", "ntlworld.com", "talktalk.net", "tiscali.co.uk",
  "protonmail.com", "proton.me", "pm.me", "gmx.com", "gmx.co.uk", "gmx.de", "yandex.com",
  "mail.com", "fastmail.com", "zohomail.com", "orange.fr", "wanadoo.fr"
]);

/** Greeting addresses (hi@, hello@) say nothing about who wrote: their mail stays in the brand folder. */
const GREETING_LOCAL_PARTS = new Set(["hi", "hey", "hello", "howdy", "hiya", "yo"]);

/**
 * Domain names that are ordinary words, too short or too vague to recognise as a folder
 * ("Service" for service.gov.uk, "Judge" for judge.me). These keep their ending: "Judge.me".
 */
const GENERIC_DOMAIN_WORDS = new Set((
  "service services only reviews review judge publishing acquisition certificates certificate " +
  "locals local tiny lore europa police confused iconic notify notification notifications mail " +
  "email emails info news shop store online web app apps my hello team support account accounts " +
  "secure login portal members member community connect hub link links click send post message " +
  "messages alerts alert update updates offers deals delivery parcel order orders track tracking " +
  "pay payment payments billing invoice invoices receipt receipts official customer customers " +
  "events event home live media digital"
).split(" "));

/** Marketing prefixes on domains ("getpostman.com" is Postman, "trygranola.com" is Granola). */
const BRAND_PREFIX_RE = /^(get|try|join)(?=[a-z0-9]{5,}$)/;

/** Mail-sending domains named after the brand plus "mail" ("facebookmail.com" is Facebook, when it signs as Facebook). */
const BRAND_MAIL_SUFFIX_RE = /^([a-z0-9-]{4,}?)-?e?mails?$/;

/** Address words that only say "don't reply", dropped from sender folder names. */
const NO_REPLY_TOKENS = new Set(["noreply", "donotreply", "dontreply", "mailer", "daemon"]);

/** Corporate/service suffixes stripped when computing a canonical comparison skeleton. */
const STRIP_DOMAIN_TOKENS = /(direct|online|group|mail|email|hq|app|uk|global|accounts|calendar)$/i;

/**
 * Always-on stop words for subject topics, applied on top of the user's own list
 * (a saved user list would otherwise replace the defaults entirely). Common function
 * words and generic newsletter verbs produced junk folders like "Been", "Its", "Over".
 */
const BUILTIN_TOPIC_STOP_WORDS = new Set((
  "a about above after again against all also am an any are aren as at be because been before being " +
  "below between both but by can cannot could did didn do does doesn doing don done down during each " +
  "even ever every few first for from further get gets getting got had has have having he her here " +
  "hers him his how i if in inside into is isn it its itself just last latest let lets like look " +
  "looking made make makes many may me might more most much must my next no nor not now of off on " +
  "once only or other our ours out over own per really same see seen she should since so some soon " +
  "still such than that the their them then there these they thing things this those through to too " +
  "under until up upon us very via want was wasn way we well were weren what when where which while " +
  "who whom whose why will with within without won would yet you your yours big best great good top " +
  "free live watch join coming behind beyond ready available please thanks thank click view inside " +
  "need needs know new news day days week weeks month months year years time times ago today tomorrow " +
  "issue issues edition digest volume vol weekly daily roundup recap " +
  // filler words that made folders like "Hours", "Chance", "Going", "Data Start", "Sent Important"
  "hi hey hour hours minute minutes left last final chance check checking going goes start starts " +
  "started starting matters matter read reads reading posted post posts shared share added explore " +
  "discover meet introducing introduce announcing offer fast quick easy back near sent important " +
  "information confirm moment relive missed miss ends ending ended open opens opened wrap try " +
  "trying help helps love loves still " +
  // 3.6.7: more words that named folders without saying what was in them
  "number numbers item items plus improve bring colleagues doors book plan save saving exclusive " +
  "register registered special requested supports feature features learn build happening receive joining " +
  "com org net www " +
  // 3.6.9: contractions lose their apostrophe before this check ("You're" -> "youre")
  "youre youve youll youd weve theyre theyve theyll ive ill dont doesnt didnt cant wont isnt " +
  "arent wasnt werent shouldnt wouldnt couldnt hasnt havent hadnt heres whats thats theres whos " +
  "wheres hows shes something anything everything nothing " +
  // 3.6.10: "…posted something new, and it's getting attention"
  "attention"
).split(" "));

/** A brand folder needs this many emails before it is split into sender sub-folders. */
const MIN_SENDER_SPLIT_TOTAL = 10;

/** Thresholds that keep Pass 2 subject sub-folders meaningful. */
const SUBJECT_SPLIT_RULES = {
  /** A folder needs at least minSubjectCount x this many messages before it is split by subject. */
  minFolderSizeFactor: 4,
  /** A topic must cover at least this share of the folder (and at least minSubjectCount messages). */
  minCoverage: 0.05,
  /** A topic covering more than this share does not discriminate (e.g. "Weekly Progress" in Fitbit). */
  maxCoverage: 0.6,
  /** At most this many topic sub-folders are created per folder in one run. */
  maxTopicsPerFolder: 6,
  /** Single-word topics shorter than this are ignored ("Its", "Due", "Big"). */
  minSingleWordLength: 4,
  /** A word is dropped in favour of a phrase containing it that covers this share of the word's messages. */
  phrasePreference: 0.8,
  /** A folder is split by "Channel: title" names when at least this share of its subjects have one. */
  channelShare: 0.5,
  /** At most this many channel sub-folders per folder in one run. */
  maxChannelsPerFolder: 15
};

/** Folder-creation resilience: retry delays, and the circuit breaker that pauses creation. */
const FOLDER_CREATE_RETRY_DELAYS_MS = [300, 1500];
const FOLDER_CREATE_FAILURE_LIMIT = 5;
const FOLDER_CREATE_COOLDOWN_MS = 10000;
const FOLDER_CREATE_MAX_TRIPS = 3;

/** @type {ReturnType<typeof buildRuntimeConfig>} Active normalized runtime settings. */
let RUNTIME = buildRuntimeConfig(DEFAULT_SETTINGS);
/** @type {Object|null} Source folder marked for two-click remediation merge. */
let markedSourceFolder = null;
/** @type {boolean} Re-entrancy guard preventing concurrent sort/unsort/undo passes. */
let isRunning = false;
/** @type {string} Human-readable progress string displayed in `popup.html`. */
let progressText = "";
/** @type {boolean} Ensures `queueStartupCatchUpSort` executes at most once per session. */
let startupCatchUpTriggered = false;

/** @type {Map<string, Object>} Deduplicated map of `folder.path -> MailFolder` waiting to sort. */
const pendingInboxFolders = new Map();
/** @type {number|null} Active `setTimeout` ID for debounced settle / quiet-hours flush. */
let settleTimerId = null;
/** @type {number|null} Epoch ms timestamp when the queued flush is scheduled to run. */
let nextRunAt = null;
/** @type {string} Reason label shown in popup ("Settling (20s)", "Quiet hours (...)", etc.). */
let pendingReason = "";

/**
 * Updates the toolbar `browserAction` badge to reflect active execution (`...`),
 * queued Inboxes (`1`, `2`, ...), or idle state (`""`).
 */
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

/**
 * Sets the active execution flag and updates the toolbar badge & progress text.
 * @param {boolean} running
 * @param {string} [text=""]
 */
function setStatusBadge(running, text = "") {
  isRunning = running;
  progressText = text;
  updateBadgeState();
}

/**
 * Prepends an entry to `activityLog` in `browser.storage.local` (retaining latest 75 entries).
 * @param {string} action Category label (e.g. `"Auto-Sort"`, `"Dry-Run"`, `"Error"`, `"Warning"`).
 * @param {string} target Folder path or account identifier.
 * @param {string} summary Human-readable outcome summary.
 * @returns {Promise<void>}
 */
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

/**
 * Centralised error & warning reporter.
 * Writes to console, appends to `activityLog`, and sets `lastIssue` so `popup.html`
 * and `dashboard.html` surface visible alert banners to the user.
 *
 * @param {"Error"|"Warning"} level
 * @param {string} target
 * @param {string} detail
 * @param {unknown} [err=null]
 * @returns {Promise<void>}
 */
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

// ============================================================================
// Settle Delay, Quiet Hours & Startup Catch-Up Scheduler
// ============================================================================

/**
 * Parses an `"HH:MM"` 24-hour time string into minutes since midnight.
 * @param {string} hhmm
 * @param {number} fallbackMinutes
 * @returns {number}
 */
function parseTimeToMinutes(hhmm, fallbackMinutes) {
  if (!hhmm || typeof hhmm !== "string") return fallbackMinutes;
  const parts = hhmm.split(":");
  if (parts.length !== 2) return fallbackMinutes;
  const h = parseInt(parts[0], 10);
  const m = parseInt(parts[1], 10);
  if (Number.isNaN(h) || Number.isNaN(m)) return fallbackMinutes;
  return h * 60 + m;
}

/**
 * Determines whether `now` falls inside the configured quiet-hours window.
 * Supports both same-day windows (`startMin < endMin`, e.g. `09:00`–`17:30`)
 * and overnight wrap-around windows (`startMin > endMin`, e.g. `22:00`–`07:00`).
 *
 * @param {Date} [now=new Date()]
 * @returns {boolean}
 */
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

/**
 * Calculates milliseconds remaining until the end of the active quiet-hours window
 * (plus a 5-second buffer past the boundary minute).
 *
 * @param {Date} [now=new Date()]
 * @returns {number}
 */
function msUntilQuietHoursEnd(now = new Date()) {
  const endMin = parseTimeToMinutes(RUNTIME.quietHoursEnd, 17 * 60 + 30);
  const endTarget = new Date(now.getTime());
  endTarget.setHours(Math.floor(endMin / 60), endMin % 60, 5, 0);
  if (endTarget.getTime() <= now.getTime()) {
    endTarget.setDate(endTarget.getDate() + 1);
  }
  return Math.max(5000, endTarget.getTime() - now.getTime());
}

/**
 * Cancels any pending settle timer and resets schedule metadata.
 */
function clearSettleTimer() {
  if (settleTimerId !== null) {
    clearTimeout(settleTimerId);
    settleTimerId = null;
  }
  nextRunAt = null;
  pendingReason = "";
}

/**
 * Schedules (or resets) the debounce timer for `pendingInboxFolders`.
 * If currently inside quiet hours, extends the delay until quiet hours expire.
 *
 * @param {string|null} [customReasonPrefix=null]
 */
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

/**
 * Drains `pendingInboxFolders` sequentially and runs `runHierarchicalSort` on each.
 * @param {boolean} [ignoreQuietHours=false] True when triggered manually via popup button.
 * @returns {Promise<void>}
 */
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

/**
 * Queues the Inbox of eligible accounts once on Thunderbird launch when
 * `startupCatchUpSort` is enabled. Shares `pendingInboxFolders` with
 * `onNewMailReceived` so launch mail fetches coalesce into one pass.
 * @returns {Promise<void>}
 */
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

// ============================================================================
// Chunked POP3 / IMAP Move Execution
// ============================================================================

/**
 * Yields briefly (15 ms) between large `messages.move` chunks so Thunderbird's UI
 * thread can repaint and process user input during multi-thousand-message POP3 moves.
 * @returns {Promise<void>}
 */
function yieldToEventLoop() {
  return new Promise((resolve) => setTimeout(resolve, 15));
}

/**
 * Moves message IDs in bounded chunks of `RUNTIME.moveBatchSize` (default 250).
 * Tracks exact succeeded vs. failed counts so partial batch failures are reported.
 *
 * @param {number[]} ids
 * @param {Object} destFolder Target `MailFolder`.
 * @param {string} [labelPrefix="Moving"]
 * @returns {Promise<{ movedCount: number, failedCount: number }>}
 */
async function moveMessagesInChunks(ids, destFolder, labelPrefix = "Moving") {
  if (!ids || ids.length === 0) return { movedCount: 0, failedCount: 0, failedIds: new Set() };
  const failedIds = new Set();
  let firstFailure = null;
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
      await browser.messages.move(chunk, folderId(destFolder));
      movedCount += chunk.length;
    } catch (err) {
      console.warn(`[AutoSorter][DEBUG] Batch move of ${chunk.length} msgs to ${destFolder.path} failed; retrying one-by-one`, err);
      // If a batch fails (e.g. one stale MessageHeader.id in the chunk), retry valid IDs one-by-one
      for (const singleId of chunk) {
        try {
          await browser.messages.move([singleId], folderId(destFolder));
          movedCount += 1;
        } catch (singleErr) {
          failedCount += 1;
          failedIds.add(singleId);
          if (!firstFailure) firstFailure = singleErr;
          console.warn(`[AutoSorter][DEBUG] Could not move message id ${singleId} to ${destFolder.path}`, singleErr);
        }
      }
    }
    if (offset + chunkSize < total) {
      await yieldToEventLoop();
    }
  }

  if (failedCount > 0) {
    // One summary per destination instead of one storage write per message.
    await reportIssue(
      "Warning",
      destFolder.path,
      `Skipped ${failedCount} of ${total} messages that could not be moved here (they stay in their original folder)`,
      firstFailure
    );
  }

  return { movedCount, failedCount, failedIds };
}

// ============================================================================
// Configuration Parsing & Lifecycle Initialization
// ============================================================================

/**
 * Splits a comma- or newline-delimited string into a lowercase `Set`.
 * @param {string} raw
 * @returns {Set<string>}
 */
function parseTokenList(raw) {
  return new Set(
    (raw || "")
      .split(/[,\n]+/)
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean)
  );
}

/**
 * Parses `pattern = Target Folder` alias lines into structured rules.
 * @param {string} raw
 * @returns {Array<{ pattern: string, target: string }>}
 */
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

/** "Max New Folders Per Run" as stored -> 1..400 (missing = 250; the old "0 = unlimited" = 400). */
function clampFolderLimit(raw) {
  if (raw === undefined || raw === null || raw === "") return 250;
  const n = Math.floor(Number(raw));
  if (Number.isNaN(n)) return 250;
  if (n <= 0 || n > MAX_NEW_FOLDERS_CEILING) return MAX_NEW_FOLDERS_CEILING;
  return n;
}

/**
 * Normalizes raw stored settings into typed runtime structures (`Set`, `Array`, clamped numbers).
 * @param {Object} rawSettings
 * @returns {Object}
 */
function buildRuntimeConfig(rawSettings) {
  const s = { ...DEFAULT_SETTINGS, ...rawSettings };
  const customProtected = parseTokenList(s.protectedFolders);
  const allProtectedNames = new Set([...BUILTIN_PROTECTED_NAMES, ...customProtected]);
  const rawDelay = Number(s.settleDelaySeconds);

  return {
    minDomainCount: Math.max(1, Number(s.minDomainCount) || 2),
    minLocalPartCount: Math.max(1, Number(s.minLocalPartCount) || 2),
    minNewFolderCount: Math.max(1, Number(s.minNewFolderCount) || 3),
    minSubjectCount: Math.max(2, Number(s.minSubjectCount) || 3),
    maxFolderDepth: Math.max(1, Number(s.maxFolderDepth) || 3),
    yearSplitThreshold: Math.max(0, Number(s.yearSplitThreshold) || 0),
    moveBatchSize: Math.max(25, Number(s.moveBatchSize) || 250),
    maxMessagesPerRun: Math.max(0, Number(s.maxMessagesPerRun) || 0),
    maxNewFoldersPerRun: clampFolderLimit(s.maxNewFoldersPerRun),
    autoContinueRuns: s.autoContinueRuns === undefined ? true : Boolean(s.autoContinueRuns),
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
    showDestructiveMenus: Boolean(s.showDestructiveMenus),
    aliasRules: parseAliasRules(s.customAliases),
    relayDomains: new Set([...BUILTIN_RELAY_DOMAINS, ...parseTokenList(s.relayDomains)]),
    protectedFolderNames: allProtectedNames,
    ignoredLocalParts: parseTokenList(s.ignoredLocalParts),
    stopWords: parseTokenList(s.stopWords)
  };
}

/**
 * Focuses an existing extension tab (`dashboard.html` or `help.html`) or opens a new one.
 * @param {string} pageName
 * @returns {Promise<void>}
 */
async function openExtensionTab(pageName) {
  const url = browser.runtime.getURL(pageName);
  const existing = await browser.tabs.query({ url });
  if (existing && existing.length > 0) {
    await browser.tabs.update(existing[0].id, { active: true });
    return;
  }
  await browser.tabs.create({ url });
}

/** Alias lines added once to settings already saved by an older version. */
const ONE_TIME_ALIASES = [
  // 3.6.13: Rol Klingberg's Patreon mail (bingo@patreon.com) joins his own folder.
  { id: "3.6.13-rol-klingberg", line: "rol klingberg = Rol Klingberg" },
  // 3.6.13: his "Hang gliderDEV (via Patreon)" mail too.
  { id: "3.6.13-hang-gliderdev", line: "hang gliderdev = Rol Klingberg" }
];

/**
 * Appends each `ONE_TIME_ALIASES` line to the saved Custom Aliases unless it was added
 * before (so deleting it in Settings sticks) or the pattern is already there.
 * @returns {Promise<void>}
 */
async function applyOneTimeAliases() {
  try {
    const data = await browser.storage.local.get({ appliedAliasIds: [], customAliases: null });
    const applied = new Set(Array.isArray(data.appliedAliasIds) ? data.appliedAliasIds : []);
    let aliases = data.customAliases;
    let changed = false;
    for (const { id, line } of ONE_TIME_ALIASES) {
      if (applied.has(id)) continue;
      applied.add(id);
      if (typeof aliases !== "string") continue; // never saved: the defaults already include it
      const pattern = line.split("=")[0].trim().toLowerCase();
      if (parseAliasRules(aliases).some((r) => r.pattern === pattern)) continue;
      aliases = `${aliases.trim()}\n${line}`.trim();
      changed = true;
    }
    const update = { appliedAliasIds: Array.from(applied) };
    if (changed) update.customAliases = aliases;
    await browser.storage.local.set(update);
  } catch (err) {
    console.warn("[AutoSorter][DEBUG] Could not add new default aliases", err);
  }
}

/**
 * Cold-start initializer: loads settings, registers context menus, and triggers
 * startup catch-up if enabled.
 * @returns {Promise<void>}
 */
async function initExtension() {
  await loadSessionFolderCount();
  await applyOneTimeAliases();
  const stored = await browser.storage.local.get(DEFAULT_SETTINGS);
  RUNTIME = buildRuntimeConfig(stored);
  await rebuildContextMenus();
  await queueStartupCatchUpSort();
}

/**
 * Hot-reloads settings when `browser.storage.local` changes and updates context menus.
 * @returns {Promise<void>}
 */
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

/**
 * Rebuilds the `folder_pane` context menu items according to `showDestructiveMenus`. Works on both account headers (`selectedAccount`) and
 * folder rows (`selectedFolder`).
 * @returns {Promise<void>}
 */
let menuRebuildQueue = Promise.resolve();

function rebuildContextMenus() {
  menuRebuildQueue = menuRebuildQueue
    .then(() => executeRebuildContextMenus())
    .catch((err) => {
      console.error("[AutoSorter] Failed to rebuild context menus:", err);
    });
  return menuRebuildQueue;
}

/** Title of the "merge here" menu item for the currently marked folder. */
function mergeTargetMenuTitle() {
  return markedSourceFolder
    ? `Remediation: Merge "${markedSourceFolder.name}" Here & Delete Empty`
    : "Remediation: Merge Marked Folder Here & Delete Empty";
}

/** The actions that each get a "Preview (Dry-Run)…" and a "Run Now" sub-item. */
const MENU_ACTIONS = ["auto-sort-tree", "unsort-to-inbox", "prune-empty-folders", "merge-into-target"];

/**
 * Creates `id` as a parent item with two children: `${id}:preview` (Dry-Run, shown in
 * the Preview tab with an Apply button) and `${id}:run` (live). One right-click and one
 * click reach either, and there is no mode to remember.
 */
function createActionMenu(id, title, extra = {}) {
  browser.menus.create({ id, title, contexts: ["folder_pane"], ...extra });
  browser.menus.create({
    id: `${id}:preview`,
    parentId: id,
    title: "Preview (Dry-Run, Changes Nothing)…",
    contexts: ["folder_pane"]
  });
  browser.menus.create({
    id: `${id}:run`,
    parentId: id,
    title: "Run Now",
    contexts: ["folder_pane"]
  });
}

/** Splits "auto-sort-tree:preview" into `{ action: "auto-sort-tree", dryRun: true }`. */
function parseActionMenuId(menuItemId) {
  const [action, mode] = String(menuItemId).split(":");
  if (!MENU_ACTIONS.includes(action) || (mode !== "preview" && mode !== "run")) return null;
  return { action, dryRun: mode === "preview" };
}

async function executeRebuildContextMenus() {
  await browser.menus.removeAll();

  createActionMenu("auto-sort-tree", "Auto-Sort Folder Tree (Domain → Sender → Subject)");

  if (RUNTIME.showDestructiveMenus) {
    createActionMenu("unsort-to-inbox", "Unsort All Subfolders → Move Mail to Inbox");
    createActionMenu("prune-empty-folders", "Prune Empty Folders (Leaf-to-Root)");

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

    createActionMenu("merge-into-target", mergeTargetMenuTitle(), { enabled: Boolean(markedSourceFolder) });
  }

  browser.menus.create({
    id: "repair-branch-indexes",
    title: "Repair All Folders in this Branch",
    contexts: ["folder_pane"]
  });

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

browser.runtime.onInstalled.addListener(() => {
  initExtension();
});

browser.runtime.onStartup.addListener(async () => {
  // Thunderbird itself has just started: it can create folders again.
  thunderbirdStartSeen = true;
  await resetSessionFolderCount();
  initExtension();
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
  if (msg.type === "RESET_SESSION_FOLDER_COUNT") {
    // For when Thunderbird was restarted but the add-on could not tell (a temporary add-on).
    await resetSessionFolderCount();
    await appendActivityLog("Auto-Sort", "Session", "New-folder count reset to 0 (Thunderbird restarted).");
    return { ok: true };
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
    await applyStagedDryRunPlan();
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

  // "<action>:preview" runs the action as a Dry-Run; "<action>:run" runs it live.
  const picked = parseActionMenuId(info.menuItemId);
  const action = picked ? picked.action : info.menuItemId;
  const dryRun = picked ? picked.dryRun : false;
  if (MENU_ACTIONS.includes(action) && !picked) return;

  if (action === "auto-sort-tree") {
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
      await runHierarchicalSort(targetRoot, { dryRun });
    } catch (err) {
      await reportIssue("Error", selectedFolder?.path || selectedAccount?.name || "Sort", "Hierarchical sort failed", err);
      setStatusBadge(false);
    }
  } else if (action === "unsort-to-inbox") {
    try {
      const unsortOptions = { dryRun };
      if (selectedAccount) {
        await unsortAccountToInbox(selectedAccount.id, { ...unsortOptions, accountName: selectedAccount.name });
      } else if (selectedFolder) {
        await unsortSubtreeToInbox(selectedFolder, unsortOptions);
      }
    } catch (err) {
      await reportIssue("Error", selectedFolder?.path || selectedAccount?.name || "Unsort", "Unsort to Inbox failed", err);
      setStatusBadge(false);
    }
  } else if (action === "repair-branch-indexes") {
    try {
      await repairBranchFolders(selectedAccount, selectedFolder);
    } catch (err) {
      await reportIssue("Error", selectedFolder?.path || selectedAccount?.name || "Repair", "Repair All Folders failed", err);
      setStatusBadge(false);
    }
  } else if (action === "prune-empty-folders") {
    try {
      await runStandalonePruneEmptyBranches(selectedAccount, selectedFolder, { dryRun });
    } catch (err) {
      await reportIssue("Error", selectedFolder?.path || selectedAccount?.name || "Prune", "Prune Empty Folders failed", err);
      setStatusBadge(false);
    }
  } else if (action === "merge-mark-source" && selectedFolder) {
    if (isProtectedSpecialFolder(selectedFolder) || selectedFolder.type === "inbox") {
      await reportIssue("Warning", selectedFolder.path, "Cannot mark Inbox or a protected folder for merge");
      return;
    }
    markedSourceFolder = selectedFolder;
    await browser.menus.update("merge-into-target", {
      title: mergeTargetMenuTitle(),
      enabled: true
    });
  } else if (action === "merge-into-target" && markedSourceFolder && selectedFolder) {
    if (markedSourceFolder.path === selectedFolder.path) {
      await reportIssue("Warning", selectedFolder.path, "Source and destination folders are identical");
      return;
    }
    try {
      await mergeFolderIntoTarget(markedSourceFolder, selectedFolder, { dryRun });
      // A preview keeps the folder marked, so "Run Now" (or Apply) can follow straight away.
      if (!dryRun) {
        markedSourceFolder = null;
        await browser.menus.update("merge-into-target", {
          title: mergeTargetMenuTitle(),
          enabled: false
        });
      }
    } catch (err) {
      await reportIssue("Error", `${markedSourceFolder.name} → ${selectedFolder.name}`, "Folder merge failed", err);
      setStatusBadge(false);
    }
  }
});

// ============================================================================
// Dry-Run Staging & Apply (sort, unsort, prune, merge)
// ============================================================================

/** The parts of a folder that identify it again later (`findFolderByPath`). */
function storedFolderRef(folder) {
  if (!folder) return null;
  return { accountId: folder.accountId, path: folder.path, name: folder.name, type: folder.type };
}

/**
 * Saves a non-sort Dry-Run as `lastDryRunPlan` so the Preview panel shows it with
 * "Apply These Changes Now", then opens the Preview tab.
 * @param {Object} plan `{ kind: "unsort"|"prune"|"merge", ... }`
 */
async function stageDryRunPlan(plan) {
  await browser.storage.local.set({ lastDryRunPlan: { timestamp: Date.now(), ...plan } });
  await openExtensionTab("dashboard.html");
}

/** Finds a stored folder again in the live tree; reports and returns null when it has gone. */
async function resolveStoredFolder(ref, what) {
  if (!ref?.accountId || !ref.path) return null;
  const folder = await findFolderByPath(ref.accountId, ref.path);
  if (!folder) {
    await reportIssue("Warning", ref.path, `Cannot apply the Dry-Run: the ${what} folder no longer exists`);
  }
  return folder;
}

/**
 * Runs the staged Dry-Run for real ("Apply These Changes Now"). The live action
 * re-reads the mailbox, so it does what is right now, which is normally what was previewed.
 * @returns {Promise<void>}
 */
async function applyStagedDryRunPlan() {
  const data = await browser.storage.local.get({ lastDryRunPlan: null });
  const plan = data.lastDryRunPlan;
  if (!plan) return;
  const kind = plan.kind || "sort";

  try {
    if (kind === "sort") {
      const root = await resolveStoredFolder(plan.rootFolder, "sorted");
      if (root) await runHierarchicalSort(root);
    } else if (kind === "unsort") {
      if (plan.scope === "account") {
        await unsortAccountToInbox(plan.accountId, { dryRun: false, accountName: plan.targetName });
      } else {
        const folder = await resolveStoredFolder(plan.targetFolder, "unsorted");
        if (folder) await unsortSubtreeToInbox(folder, { dryRun: false });
      }
    } else if (kind === "prune") {
      if (plan.scope === "account") {
        await runStandalonePruneEmptyBranches({ id: plan.accountId, name: plan.targetName }, null, { dryRun: false });
      } else {
        const folder = await resolveStoredFolder(plan.targetFolder, "pruned");
        if (folder) await runStandalonePruneEmptyBranches(null, folder, { dryRun: false });
      }
    } else if (kind === "merge") {
      const source = await resolveStoredFolder(plan.sourceFolder, "source");
      const dest = source ? await resolveStoredFolder(plan.destFolder, "destination") : null;
      if (source && dest) await mergeFolderIntoTarget(source, dest, { dryRun: false });
    }
  } catch (err) {
    await reportIssue("Error", plan.rootPath || plan.targetName || "Apply", `Applying the ${kind} Dry-Run failed`, err);
    setStatusBadge(false);
  } finally {
    // A sort that continues automatically keeps running; the plan itself is spent.
    await browser.storage.local.set({ lastDryRunPlan: null });
  }
}

// ============================================================================
// Surgical Undo Last Sort
// ============================================================================

/**
 * Deletes `folder` only when Thunderbird confirms, in every way it can, that nothing is
 * inside it. Thunderbird's folder delete removes the folder's whole sub-tree and its mail
 * file, so a folder that merely *looks* empty (an out-of-date index, a sub-folder deep
 * down) must never be deleted. All of these must hold, on a fresh lookup of the folder:
 *   - it is not the Inbox or a protected folder;
 *   - it has no sub-folders at any depth;
 *   - the message list is empty;
 *   - Thunderbird's own folder count (`getFolderInfo().totalMessageCount`) is 0;
 *   - if its mail file still holds data, a rebuilt index still shows no emails
 *     (`checkForHiddenMail`, needs the `folderRepair` Experiment API).
 * Any error while checking counts as "not empty".
 *
 * @param {string} accountId
 * @param {Object} folder
 * @param {{ repairedPaths?: Set<string> }} [options] Folders already repaired in this run.
 * @returns {Promise<{ removed: boolean, reason: string, hiddenMail?: number, notable?: boolean }>}
 *   `notable`: kept for a reason worth reporting (hidden mail, could not check).
 */
async function removeFolderIfReallyEmpty(accountId, folder, options = {}) {
  if (!folder || folder.type === "inbox" || isProtectedSpecialFolder(folder)) {
    return { removed: false, reason: "protected" };
  }
  let live;
  try {
    live = await findFolderByPath(accountId, folder.path);
  } catch (_) {
    live = null;
  }
  if (!live) return { removed: false, reason: "not found" };
  if (live.type === "inbox" || isProtectedSpecialFolder(live)) return { removed: false, reason: "protected" };
  const ref = folderId(live);
  try {
    const subs = await browser.folders.getSubFolders(ref, true);
    if (subs && subs.length > 0) return { removed: false, reason: "has sub-folders" };
    const msgs = await getAllMessagesInFolder(live);
    if (msgs.length > 0) return { removed: false, reason: `${msgs.length} message(s) inside` };
    if (browser.folders.getFolderInfo) {
      const info = await browser.folders.getFolderInfo(ref);
      if (!info || info.totalMessageCount !== 0) {
        return { removed: false, reason: `Thunderbird counts ${info ? info.totalMessageCount : "unknown"} message(s) inside` };
      }
    }
  } catch (checkErr) {
    console.warn(`[AutoSorter][DEBUG] Could not confirm ${folder.path} is empty; keeping it`, checkErr);
    return { removed: false, reason: "could not confirm it is empty" };
  }
  // The checks above all read Thunderbird's index, which can be out of date while the
  // mail file still holds emails: rebuild the index and look again before deleting.
  const hidden = await checkForHiddenMail(live, options);
  if (hidden) return { removed: false, reason: hidden.reason, hiddenMail: hidden.hiddenMail, notable: true };
  await browser.folders.delete(ref);
  return { removed: true, reason: "" };
}

/**
 * Resolves a folder object by exact `path` within a given account.
 * @param {string} accountId
 * @param {string} targetPath
 * @returns {Promise<Object|null>}
 */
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

/**
 * Reverts the most recent live sort using `lastUndoJournal`: moves every message
 * back to its `fromPath` and deletes any newly created folders that are now empty.
 * @returns {Promise<void>}
 */
async function executeUndoLastSort() {
  const data = await browser.storage.local.get({ lastUndoJournal: null });
  const journal = data.lastUndoJournal;
  if (!journal || !Array.isArray(journal.moves) || journal.moves.length === 0) {
    return;
  }

  setStatusBadge(true, "Undoing last sort...");
  try {
    // Cache destination folder message lists so stale MessageHeader IDs
    // (which Thunderbird can reassign after a move) can be matched by header metadata.
    const destFolderCache = new Map();
    async function resolveCurrentMessageId(item) {
      try {
        await browser.messages.get(item.id);
        return item.id;
      } catch (_notFound) {
        if (!item.toPath) return null;
        if (!destFolderCache.has(item.toPath)) {
          const dstFolder = await findFolderByPath(journal.accountId, item.toPath);
          const msgs = dstFolder ? await getAllMessagesInFolder(dstFolder) : [];
          destFolderCache.set(item.toPath, msgs);
        }
        const candidates = destFolderCache.get(item.toPath) || [];
        const targetTime = item.date || 0;
        const match = candidates.find((m) => {
          const mTime = m.date ? new Date(m.date).getTime() : 0;
          return (m.subject || "") === (item.subject || "") &&
            Math.abs(mTime - targetTime) <= 2000;
        });
        return match ? match.id : null;
      }
    }

    const byOrigin = new Map();
    let unresolvedCount = 0;
    for (const item of journal.moves) {
      const liveId = await resolveCurrentMessageId(item);
      if (!liveId) {
        unresolvedCount += 1;
        continue;
      }
      if (!byOrigin.has(item.fromPath)) byOrigin.set(item.fromPath, []);
      byOrigin.get(item.fromPath).push(liveId);
    }

    let restoredCount = 0;
    let failedCount = unresolvedCount;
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

    // Delete deepest newly-created folders first so parent folders become empty in turn
    const createdPaths = (journal.createdPaths || []).sort((a, b) => b.length - a.length);
    for (const p of createdPaths) {
      const folderObj = await findFolderByPath(journal.accountId, p);
      if (!folderObj || isProtectedSpecialFolder(folderObj) || folderObj.type === "inbox") continue;
      try {
        await removeFolderIfReallyEmpty(journal.accountId, folderObj);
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

/**
 * Returns true if `folder` is a special system folder (`Drafts`, `Sent`, `Spam`,
 * `Deleted`, etc.) or matches a user-configured protected folder name.
 * @param {Object} folder
 * @returns {boolean}
 */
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

/**
 * Computes nesting depth of `folder` relative to `rootFolder` (`0` = `rootFolder` itself).
 * @param {Object} rootFolder
 * @param {Object} folder
 * @returns {number}
 */
function getRelativeDepth(rootFolder, folder) {
  if (!rootFolder || !folder || folder.path === rootFolder.path) return 0;
  if (!folder.path.startsWith(rootFolder.path + "/")) return 0;
  const rel = folder.path.slice(rootFolder.path.length + 1);
  return rel.split("/").filter(Boolean).length;
}

/**
 * Evaluates Active Mail Guards (`skipUnread`, `skipStarred`, `minAgeDays`).
 * Messages returning `false` remain untouched in their current folder.
 * @param {Object} msg Thunderbird `MessageHeader`.
 * @returns {boolean}
 */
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

/**
 * Finds the `type === "inbox"` folder for a given Thunderbird `accountId`.
 * @param {string} accountId
 * @returns {Promise<Object|null>}
 */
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

/**
 * Collects all non-protected folders across an entire account (skipping `Drafts`,
 * `Sent`, `Spam`, `Deleted`, etc. and all of their descendants).
 * @param {string} accountId
 * @returns {Promise<Object[]>}
 */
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

/**
 * Collects `rootFolder` and all non-protected descendant folders.
 * @param {Object} rootFolder
 * @returns {Promise<Object[]>}
 */
async function collectSafeSubtree(rootFolder) {
  if (isProtectedSpecialFolder(rootFolder)) return [];

  const folders = [rootFolder];
  const children = await browser.folders.getSubFolders(folderId(rootFolder), true);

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

/**
 * Unsort all non-protected folders across an entire account back into its Inbox.
 * @param {string} accountId
 * @returns {Promise<void>}
 */
async function unsortAccountToInbox(accountId, options = {}) {
  const inboxFolder = await findAccountInbox(accountId);
  if (!inboxFolder) {
    await reportIssue("Error", accountId, "Could not locate account Inbox for unsort");
    return;
  }
  const allSafeFolders = await collectSafeAccountFolders(accountId);
  await executeUnsortToInbox(allSafeFolders, inboxFolder, null, {
    dryRun: Boolean(options.dryRun),
    stage: { scope: "account", accountId, targetName: options.accountName || accountId }
  });
}

/**
 * Unsort a specific folder subtree back into its owning account's Inbox.
 * @param {Object} targetFolder
 * @returns {Promise<void>}
 */
async function unsortSubtreeToInbox(targetFolder, options = {}) {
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
  await executeUnsortToInbox(allSafeFolders, inboxFolder, targetFolder, {
    dryRun: Boolean(options.dryRun),
    stage: {
      scope: "folder",
      accountId: targetFolder.accountId,
      targetName: targetFolder.name,
      targetFolder: storedFolderRef(targetFolder)
    }
  });
}

/**
 * Moves all messages from `candidateFolders` (deepest-first) into `inboxFolder`.
 * Unsort never deletes a folder: the folders it empties stay until Prune Empty Folders
 * removes them. A folder Thunderbird cannot read is repaired automatically and read
 * again; a live unsort then checks every folder it touched and reports any mail left.
 * The result is saved as `lastRunReport` (`kind: "unsort"`).
 * @param {Object[]} candidateFolders
 * @param {Object} inboxFolder
 * @param {Object|null} [scopeRootFolder=null]
 * @param {{ dryRun?: boolean, stage?: Object }} [options]
 * @returns {Promise<void>}
 */
async function executeUnsortToInbox(candidateFolders, inboxFolder, scopeRootFolder = null, options = {}) {
  const isDryRun = Boolean(options.dryRun);
  setStatusBadge(true, isDryRun ? "Previewing unsort..." : "Unsorting to Inbox...");
  const report = {
    kind: "unsort",
    timestamp: Date.now(),
    rootPath: scopeRootFolder ? scopeRootFolder.path : inboxFolder.path,
    inboxPath: inboxFolder.path,
    mode: isDryRun ? "dry-run" : "live",
    status: "running",
    stage: "",
    error: null,
    autoRepair: canRepairFolders(),
    counts: { foldersScanned: 0, foldersWithMail: 0, messagesFound: 0, moved: 0, moveFailed: 0, emptyFolders: 0, leftBehind: 0, repaired: 0, outOfDateFolders: 0 },
    repairedFolders: [],
    unreadableFolders: [],
    outOfDateFolders: [],
    leftBehind: []
  };
  try {
    const deepestFirst = candidateFolders
      .filter((f) => f.path !== inboxFolder.path && f.type !== "inbox" && !isProtectedSpecialFolder(f))
      .sort((a, b) => b.path.length - a.path.length);
    report.counts.foldersScanned = deepestFirst.length;

    const moveEntries = [];
    const failedByPath = new Map();

    // Every folder is read (and repaired where needed) before anything moves, so that when
    // many folders are out of date at once the unsort stops without changing anything.
    // One unreadable folder does not stop the rest of the unsort.
    report.stage = "Reading the folders";
    const scan = await readFoldersWithRepair(deepestFirst, {
      mismatchIsStale: true,
      checkStore: true,
      onProgress(i, total, phase) {
        if (i % 10 !== 0) return;
        setStatusBadge(true, phase === "read"
          ? `${isDryRun ? "Previewing unsort" : "Unsorting"}: reading folder ${i + 1}/${total}...`
          : `Repairing folder index ${i + 1}/${total}...`);
      }
    });
    report.outOfDateFolders = scan.outOfDatePaths;
    report.counts.outOfDateFolders = scan.outOfDatePaths.length;
    if (scan.tooManyOutOfDate) {
      const advice = massStaleAdvice(scan.tooManyOutOfDate.length);
      report.status = "aborted";
      report.error = advice;
      report.massOutOfDate = true;
      await saveRunReport(report);
      await reportIssue("Error", report.rootPath, `${isDryRun ? "Unsort preview" : "Unsort"} stopped before moving anything: ${advice}`);
      if (isDryRun) await openExtensionTab("dashboard.html");
      return;
    }
    report.repairedFolders.push(...scan.repairedFolders);
    report.unreadableFolders.push(...scan.unreadableFolders);

    for (let i = 0; i < scan.results.length; i++) {
      const { folder, messages: msgs } = scan.results[i];
      if (msgs.length === 0) continue;
      if (!isDryRun) {
        setStatusBadge(true, `Unsorting: folder ${i + 1}/${scan.results.length}...`);
      }

      report.counts.foldersWithMail++;
      report.counts.messagesFound += msgs.length;
      const ids = msgs.map((m) => m.id);
      if (isDryRun) {
        report.counts.moved += ids.length;
        moveEntries.push({
          fromPath: folder.path,
          count: ids.length,
          sampleSubjects: msgs.slice(0, 3).map((m) => m.subject || "(No Subject)")
        });
      } else {
        report.stage = `Moving mail from ${folder.path} to the Inbox`;
        const res = await moveMessagesInChunks(ids, inboxFolder, "Unsorting");
        report.counts.moved += res.movedCount;
        report.counts.moveFailed += res.failedCount;
        if (res.failedCount > 0) failedByPath.set(folder.path, res.failedCount);
      }
    }
    report.counts.repaired = report.repairedFolders.filter((r) => r.ok).length;

    if (isDryRun) {
      // Every folder with mail would be emptied; the ones Thunderbird cannot read would not.
      const unreadable = new Set(report.unreadableFolders.map((u) => u.path));
      report.counts.emptyFolders = deepestFirst.filter((f) => !unreadable.has(f.path)).length;
    } else {
      // Check every folder again: anything still inside is reported, never deleted.
      report.stage = "Checking the unsorted folders are empty";
      setStatusBadge(true, "Checking the unsorted folders...");
      for (const folder of deepestFirst) {
        let after = await readFolderOnce(folder);
        if (!after.error && after.messages.length === 0 && after.held > 0) {
          // Thunderbird's count can lag just behind a move.
          await new Promise((resolve) => setTimeout(resolve, 1000));
          after = await readFolderOnce(folder);
        }
        const remaining = Math.max(after.messages.length, after.held);
        if (remaining === 0 && !after.error) {
          report.counts.emptyFolders++;
          continue;
        }
        let reason;
        if (after.error) reason = `Thunderbird could not read it (${after.error})`;
        else if (failedByPath.has(folder.path)) reason = `${failedByPath.get(folder.path)} email(s) could not be moved`;
        else if (after.held > after.messages.length) reason = "its index is out of date (Thunderbird counts emails it will not list)";
        else reason = "emails arrived or could not be moved";
        report.leftBehind.push({ path: folder.path, count: remaining || null, reason });
      }
      report.counts.leftBehind = report.leftBehind.length;
    }

    const problems = report.unreadableFolders.length > 0 || report.leftBehind.length > 0 || report.counts.moveFailed > 0;
    report.status = problems ? "completed-with-problems" : "completed";
    report.stage = "";
    await saveRunReport(report);

    const c = report.counts;
    await appendActivityLog(
      isDryRun ? "Dry-Run Unsort" : "Unsort",
      report.rootPath,
      `${isDryRun ? "Would move" : "Moved"} ${c.moved} messages to Inbox` +
      (c.moveFailed > 0 ? ` (${c.moveFailed} failed)` : "") +
      `; ${c.emptyFolders} folder(s) ${isDryRun ? "would be" : "are now"} empty (Unsort never deletes folders: use Prune Empty Folders to remove them)` +
      (c.repaired > 0 ? `; repaired ${c.repaired} folder index(es) automatically` : "") +
      (report.unreadableFolders.length > 0 ? `; ${report.unreadableFolders.length} folder(s) could not be read` : "") +
      (report.leftBehind.length > 0 ? `; mail left in ${report.leftBehind.length} folder(s), see Run Report` : "")
    );

    if (isDryRun) {
      await stageDryRunPlan({
        kind: "unsort",
        ...(options.stage || { scope: "account", accountId: inboxFolder.accountId, targetName: inboxFolder.accountId }),
        rootPath: report.rootPath,
        inboxPath: inboxFolder.path,
        moveCount: c.moved,
        moves: moveEntries,
        emptyAfterCount: c.emptyFolders,
        autoRepair: report.autoRepair,
        repairedFolders: report.repairedFolders,
        unreadableFolders: report.unreadableFolders
      });
    }
  } catch (err) {
    report.status = "failed";
    report.error = err && err.message ? err.message : String(err);
    await saveRunReport(report);
    throw err;
  } finally {
    setStatusBadge(false);
  }
}

/**
 * Collects all non-protected folders (never `inbox`, `Drafts`, `Sent`, `Spam`, `Deleted`, etc.)
 * within an account or beneath an optional `scopeRootFolder`, ordered strictly leaf-to-root
 * (highest path segment depth first, then longest path string).
 *
 * @param {string} accountId
 * @param {Object|null} [scopeRootFolder=null] Optional subtree root; null scans the entire account.
 * @returns {Promise<Object[]>}
 */
async function collectPrunableFoldersLeafFirst(accountId, scopeRootFolder = null) {
  const account = await browser.accounts.get(accountId, true);
  if (!account || !account.folders) return [];

  const scopePath = scopeRootFolder ? scopeRootFolder.path : null;
  const collected = [];

  function walk(list, parentProtected) {
    for (const f of list) {
      const isProtected = parentProtected || isProtectedSpecialFolder(f);
      const inScope = !scopePath || f.path === scopePath || f.path.startsWith(scopePath + "/");

      if (!isProtected && inScope && f.type !== "inbox") {
        collected.push(f);
      }
      if (f.subFolders && f.subFolders.length > 0) {
        walk(f.subFolders, isProtected);
      }
    }
  }

  walk(account.folders, false);

  return collected.sort((a, b) => {
    const depthA = String(a.path || "").split("/").filter(Boolean).length;
    const depthB = String(b.path || "").split("/").filter(Boolean).length;
    if (depthB !== depthA) return depthB - depthA;
    return String(b.path || "").length - String(a.path || "").length;
  });
}

/** Flattens a `getSubFolders(folder, true)` result into a list of every folder at every depth. */
function flattenFolderTree(list) {
  const out = [];
  const walk = (items) => {
    for (const f of items || []) {
      out.push(f);
      if (f.subFolders && f.subFolders.length > 0) walk(f.subFolders);
    }
  };
  walk(list);
  return out;
}

/**
 * Reusable leaf-to-root empty branch pruner.
 * Walks from the deepest tip of every branch inward toward the root, deleting each
 * folder only when `removeFolderIfReallyEmpty` confirms it holds no messages and no
 * sub-folders at any depth.
 * In `dryRun` mode, simulates branch collapse bottom-up without deleting anything.
 *
 * @param {string} accountId
 * @param {Object|null} [scopeRootFolder=null] Optional subtree root; null prunes the full account.
 * @param {{ dryRun?: boolean, assumeEmptyPaths?: Set<string>|null }} [options={}]
 *   `assumeEmptyPaths` (Dry-Run only): folders whose mail the previewed action would move out.
 * @returns {Promise<{ deletedCount: number, prunedPaths: string[], keptFolders: Object[], repairedCount: number,
 *   outOfDatePaths: string[], tooManyOutOfDate: string[]|null }>}
 *   `keptFolders`: `{ path, reason, hiddenMail }` for folders that looked empty but were kept.
 *   `tooManyOutOfDate`: set (and nothing pruned) when more than MASS_STALE_LIMIT folders
 *   have an out-of-date index.
 */
async function pruneEmptyBranches(accountId, scopeRootFolder = null, options = {}) {
  const isDryRun = Boolean(options.dryRun);
  const assumeEmpty = options.assumeEmptyPaths || null;
  const prunedPaths = [];
  const virtualDeleted = new Set();
  // Live only: folders kept because they hold mail are not checked again in later passes.
  const settled = new Set();
  const keptFolders = [];
  const repairedPaths = new Set();

  // Before anything is deleted: how many folders does Thunderbird report as out of date?
  // Many at once means Thunderbird is busy or the mail files were changed from outside.
  const outOfDate = new Map(); // path -> inspect result
  if (canRepairFolders()) {
    const all = await collectPrunableFoldersLeafFirst(accountId, scopeRootFolder);
    for (let i = 0; i < all.length; i++) {
      if (i % 20 === 0) setStatusBadge(true, `Checking folder indexes ${i + 1}/${all.length}...`);
      const store = await inspectFolderStore(all[i]);
      if (indexIsOutOfDate(store)) outOfDate.set(all[i].path, store);
    }
    if (outOfDate.size > MASS_STALE_LIMIT) {
      const paths = [...outOfDate.keys()];
      return { deletedCount: 0, prunedPaths: [], keptFolders: [], repairedCount: 0, outOfDatePaths: paths, tooManyOutOfDate: paths };
    }
  }

  // Up to 6 passes ensure deep chains (e.g. Root -> A -> B -> C -> D) collapse completely
  // from leaf D inward to A even when Thunderbird caches intermediate child counts.
  for (let pass = 0; pass < 12; pass++) {
    let passDeleted = 0;
    const candidates = await collectPrunableFoldersLeafFirst(accountId, scopeRootFolder);
    if (candidates.length === 0) break;

    for (const folder of candidates) {
      if (virtualDeleted.has(folder.path) || settled.has(folder.path)) continue;

      try {
        if (isDryRun) {
          // Simulate the collapse: a folder counts as empty once everything below it would go.
          const folderRef = folderId(folder);
          if (!assumeEmpty || !assumeEmpty.has(folder.path)) {
            const remainingMsgs = await getAllMessagesInFolder(folderRef);
            if (remainingMsgs.length > 0) continue;
            const stale = outOfDate.get(folder.path);
            if (stale && stale.hasData !== false) {
              // A live prune repairs the index and looks again before deleting; the preview cannot.
              keptFolders.push({ path: folder.path, reason: "its index is out of date, so a live prune repairs it and checks again before deleting", hiddenMail: 0 });
              continue;
            }
          }
          const allSubs = flattenFolderTree(await browser.folders.getSubFolders(folderRef, true));
          if (allSubs.some((sub) => !virtualDeleted.has(sub.path))) continue;
        } else {
          const result = await removeFolderIfReallyEmpty(accountId, folder, { repairedPaths });
          if (!result.removed) {
            // A parent with sub-folders may empty out in a later pass; anything else stays kept.
            if (result.reason !== "has sub-folders") settled.add(folder.path);
            if (result.notable) keptFolders.push({ path: folder.path, reason: result.reason, hiddenMail: result.hiddenMail || 0 });
            continue;
          }
        }
        virtualDeleted.add(folder.path);
        prunedPaths.push(folder.path);
        passDeleted += 1;
      } catch (err) {
        await reportIssue(
          "Warning",
          folder.path,
          `Could not prune empty folder (id=${folder.id || "none"}, type=${folder.type || "none"})`,
          err
        );
      }
    }

    if (passDeleted === 0) break;
    if (!isDryRun) {
      await yieldToEventLoop();
    }
  }

  return {
    deletedCount: prunedPaths.length, prunedPaths, keptFolders, repairedCount: repairedPaths.size,
    outOfDatePaths: [...outOfDate.keys()], tooManyOutOfDate: null
  };
}

/**
 * Standalone context menu action handler for "Prune Empty Folders (Leaf-to-Root)".
 * Removes empty nested folder branches without moving any messages.
 *
 * @param {Object|null} selectedAccount
 * @param {Object|null} selectedFolder
 * @returns {Promise<void>}
 */
async function runStandalonePruneEmptyBranches(selectedAccount, selectedFolder, options = {}) {
  const isDryRun = Boolean(options.dryRun);
  if (selectedFolder && isProtectedSpecialFolder(selectedFolder)) {
    await reportIssue("Warning", selectedFolder.path, "Cannot prune a protected special folder");
    return;
  }

  const accountId = selectedFolder ? selectedFolder.accountId : selectedAccount?.id;
  if (!accountId) return;

  const targetLabel = selectedFolder ? selectedFolder.path : (selectedAccount?.name || accountId);
  setStatusBadge(true, `Pruning empty folders in ${selectedFolder ? selectedFolder.name : targetLabel}...`);

  try {
    const startedAt = Date.now();
    const result = await pruneEmptyBranches(accountId, selectedFolder || null, {
      dryRun: isDryRun
    });

    if (result.tooManyOutOfDate) {
      const advice = massStaleAdvice(result.tooManyOutOfDate.length);
      await saveRunReport({
        kind: "prune",
        timestamp: startedAt,
        rootPath: targetLabel,
        mode: isDryRun ? "dry-run" : "live",
        status: "aborted",
        error: advice,
        massOutOfDate: true,
        autoRepair: canRepairFolders(),
        counts: { deleted: 0, kept: 0, hiddenMail: 0, repaired: 0, outOfDateFolders: result.tooManyOutOfDate.length },
        prunedPaths: [],
        keptFolders: [],
        outOfDateFolders: result.tooManyOutOfDate
      });
      await reportIssue("Error", targetLabel, `${isDryRun ? "Prune preview" : "Prune"} stopped before deleting anything: ${advice}`);
      if (isDryRun) await openExtensionTab("dashboard.html");
      return;
    }

    const kept = result.keptFolders || [];
    await saveRunReport({
      kind: "prune",
      timestamp: startedAt,
      rootPath: targetLabel,
      mode: isDryRun ? "dry-run" : "live",
      status: kept.length > 0 ? "completed-with-problems" : "completed",
      autoRepair: canRepairFolders(),
      counts: {
        deleted: result.deletedCount,
        kept: kept.length,
        hiddenMail: kept.reduce((n, k) => n + (k.hiddenMail || 0), 0),
        repaired: result.repairedCount || 0,
        outOfDateFolders: (result.outOfDatePaths || []).length
      },
      prunedPaths: result.prunedPaths,
      keptFolders: kept,
      outOfDateFolders: result.outOfDatePaths || []
    });

    await appendActivityLog(
      isDryRun ? "Dry-Run Prune" : "Prune Empty",
      targetLabel,
      `${isDryRun ? "Would prune" : "Pruned"} ${result.deletedCount} empty folder(s) leaf-to-root` +
      (result.prunedPaths.length ? `: ${result.prunedPaths.join("; ")}` : "") +
      (kept.length ? `. Kept ${kept.length} folder(s) that looked empty but were not (see Run Report)` : "")
    );

    if (isDryRun) {
      await stageDryRunPlan({
        kind: "prune",
        scope: selectedFolder ? "folder" : "account",
        accountId,
        targetName: selectedFolder ? selectedFolder.name : targetLabel,
        targetFolder: storedFolderRef(selectedFolder),
        rootPath: targetLabel,
        prunedPaths: result.prunedPaths
      });
    }
  } finally {
    setStatusBadge(false);
  }
}

// ============================================================================
// Fine-Grained Folder Merge Remediation
// ============================================================================

/**
 * Appends `sourceName = targetName` to `customAliases` when `autoLearnOnMerge`
 * is active so future runs automatically route `sourceName` into `targetName`.
 * @param {string} sourceName
 * @param {string} targetName
 * @returns {Promise<void>}
 */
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

/**
 * Consolidates `sourceFolder` (including nested subfolders) into `destParentFolder`
 * and deletes `sourceFolder` once empty.
 * @param {Object} sourceFolder
 * @param {Object} destParentFolder
 * @returns {Promise<void>}
 */
async function mergeFolderIntoTarget(sourceFolder, destParentFolder, options = {}) {
  const isDryRun = Boolean(options.dryRun);
  if (isProtectedSpecialFolder(sourceFolder) || sourceFolder.type === "inbox") return;
  // Merging a folder into itself or one of its own sub-folders never finishes: each level
  // re-creates the source's sub-folders under the destination, nesting ever deeper.
  if (sourceFolder.accountId === destParentFolder.accountId &&
      (destParentFolder.path === sourceFolder.path || destParentFolder.path.startsWith(sourceFolder.path + "/"))) {
    await reportIssue("Warning", destParentFolder.path, `Cannot merge "${sourceFolder.name}" into itself or one of its own sub-folders`);
    return;
  }

  setStatusBadge(true, `${isDryRun ? "Previewing merge of" : "Merging"} ${sourceFolder.name}...`);
  try {
    const directMsgs = await getAllMessagesInFolder(sourceFolder);
    let movedCount = 0;
    let failedCount = 0;
    // Dry-Run only: what would move where, and which folders would be removed once empty.
    const moveEntries = [];
    const removedPaths = [];
    const previewMove = (fromPath, toPath, msgs, isNewFolder) => {
      if (msgs.length === 0) return;
      moveEntries.push({
        fromPath,
        toPath,
        isNewFolder,
        count: msgs.length,
        sampleSubjects: msgs.slice(0, 3).map((m) => m.subject || "(No Subject)")
      });
    };

    if (directMsgs.length > 0) {
      if (!isDryRun) {
        const res = await moveMessagesInChunks(directMsgs.map((m) => m.id), destParentFolder, "Merging");
        movedCount += res.movedCount;
        failedCount += res.failedCount;
      } else {
        movedCount += directMsgs.length;
        previewMove(sourceFolder.path, destParentFolder.path, directMsgs, false);
      }
    }

    // `dstParent` is a real folder, or in a Dry-Run `{ path, exists }` for one that may not exist yet.
    async function mergeChildren(srcParent, dstParent) {
      const children = await browser.folders.getSubFolders(folderId(srcParent), false);
      for (const child of children) {
        if (isProtectedSpecialFolder(child)) continue;
        const childMsgs = await getAllMessagesInFolder(child);
        if (isDryRun) {
          const existing = dstParent.exists ? await findExistingChild(dstParent.folder, child.name) : null;
          const dstChild = existing
            ? { path: existing.path, exists: true, folder: existing }
            : { path: `${dstParent.path}/${child.name}`, exists: false, folder: null };
          movedCount += childMsgs.length;
          previewMove(child.path, dstChild.path, childMsgs, !existing);
          await mergeChildren(child, dstChild);
          removedPaths.push(child.path);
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
          await removeFolderIfReallyEmpty(child.accountId || sourceFolder.accountId, child);
        } catch (err) {
          await reportIssue("Warning", child.path, "Could not delete merged subfolder", err);
        }
      }
    }

    await mergeChildren(
      sourceFolder,
      isDryRun ? { path: destParentFolder.path, exists: true, folder: destParentFolder } : destParentFolder
    );

    if (!isDryRun) {
      try {
        const res = await removeFolderIfReallyEmpty(sourceFolder.accountId, sourceFolder);
        if (!res.removed && res.reason !== "not found") {
          await reportIssue("Warning", sourceFolder.path, `Source folder kept after merge: ${res.reason}`);
        }
      } catch (err) {
        await reportIssue("Warning", sourceFolder.path, "Could not delete source folder after merge", err);
      }
      await recordLearnedAlias(sourceFolder.name, destParentFolder.name);
    } else {
      removedPaths.push(sourceFolder.path);
    }

    await appendActivityLog(
      isDryRun ? "Dry-Run Merge" : "Merge",
      `${sourceFolder.name} → ${destParentFolder.name}`,
      `${isDryRun ? "Would consolidate" : "Consolidated"} ${movedCount} messages` +
      (failedCount > 0 ? ` (${failedCount} failed)` : "") +
      `${RUNTIME.autoLearnOnMerge && !isDryRun ? " & learned alias" : ""}`
    );

    if (isDryRun) {
      await stageDryRunPlan({
        kind: "merge",
        rootPath: `${sourceFolder.path} → ${destParentFolder.path}`,
        targetName: `${sourceFolder.name} → ${destParentFolder.name}`,
        sourceFolder: storedFolderRef(sourceFolder),
        destFolder: storedFolderRef(destParentFolder),
        moveCount: movedCount,
        moves: moveEntries,
        prunedPaths: removedPaths,
        learnsAlias: Boolean(RUNTIME.autoLearnOnMerge)
      });
    }
  } finally {
    setStatusBadge(false);
  }
}

// ============================================================================
// Hardened Domain, Display Name, Local-Part & Alias Helpers
// ============================================================================

/**
 * Strips punctuation and corporate/service suffixes (`direct`, `accounts`, `calendar`, etc.)
 * so related domains (e.g. `Zoho`, `Zohoaccounts`, `Zohocalendar`) normalize to `"zoho"`.
 * @param {string} rawName
 * @returns {string}
 */
function getDomainSkeleton(rawName) {
  return (rawName || "")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "")
    .replace(STRIP_DOMAIN_TOKENS, "");
}

/**
 * Computes Levenshtein edit distance between two short strings (early-exits at > 2).
 * @param {string} a
 * @param {string} b
 * @returns {number}
 */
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

/**
 * Determines whether two domain skeletons represent the same brand family.
 * Rationale:
 *   - `minLen >= 4` allows 4-char roots (`zoho`, `zoom`, `meta`) to absorb
 *     extended variants (`zohoaccounts`, `zoomwebinarsandevents`) without
 *     false-matching short 2-3 char acronyms.
 *   - `editDistance <= 1` on `>= 8` char skeletons merges minor hyphen/initial
 *     typos (`steverlewis` vs `stevelewis`).
 *
 * @param {string} skelA
 * @param {string} skelB
 * @returns {boolean}
 */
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

/**
 * Rejects machine-generated hash/UUID local-parts (e.g. `"b7f92a8c1e"`, `"reply-88219a"`)
 * so Pass 1B never creates single-use hash subfolders.
 * @param {string} cleanLocal
 * @returns {boolean}
 */
function isMachineGeneratedLocalPart(cleanLocal) {
  if (!cleanLocal || cleanLocal.length < 2) return true;
  if (cleanLocal.length > 24) return true;
  if (/^[0-9a-f]{6,}$/i.test(cleanLocal)) return true;
  const digitCount = (cleanLocal.match(/\d/g) || []).length;
  if (digitCount / cleanLocal.length > 0.35) return true;
  return false;
}

/**
 * Formats hyphen/underscore/dot-separated tokens into Title-Case (`"steve-r-lewis"` -> `"Steve-R-Lewis"`).
 * @param {string} raw
 * @returns {string}
 */
function formatTitleTokens(raw) {
  return raw
    .split(/[._\s-]+/)
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())
    .join("-");
}

/**
 * Strips Windows-illegal filename characters (`<>:"/\|?*`) from folder names.
 * @param {string} raw
 * @returns {string}
 */
const WINDOWS_RESERVED_NAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

const MAX_FOLDER_NAME_LENGTH = 40;

/**
 * Turns any text into a folder name the local mail store accepts on every OS:
 * plain ASCII letters, digits, spaces, dots, hyphens and underscores only, at most
 * MAX_FOLDER_NAME_LENGTH characters (cut at a word boundary). Accents are folded
 * ("Café" -> "Cafe"), apostrophes kept inside words ("Kyla's", "O'Brien") but dropped elsewhere,
 * "&" becomes "and",
 * and emoji, flags and other punctuation are removed. Returns "" if nothing is left.
 * @param {string} name
 * @returns {string}
 */
function sanitizeFolderSegment(name) {
  let cleaned = String(name || "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[\u2018\u2019\u201B\u2032`]/g, "'")
    // An apostrophe stays only between two letters ("Kyla's", "O'Brien"), never as a quote mark.
    .replace(/(?<![A-Za-z])'+|'+(?![A-Za-z])/g, "")
    .replace(/&/g, " and ")
    .replace(/[^A-Za-z0-9 '._-]+/g, " ")
    .replace(/\s*-[\s-]*/g, "-")
    .replace(/_{2,}/g, "_")
    .replace(/\.{2,}/g, ".")
    .replace(/\s+/g, " ")
    .replace(/^[\s.\-_]+|[\s.\-_]+$/g, "");
  if (cleaned.length > MAX_FOLDER_NAME_LENGTH) {
    const cut = cleaned.slice(0, MAX_FOLDER_NAME_LENGTH + 1);
    const lastSep = Math.max(cut.lastIndexOf(" "), cut.lastIndexOf("-"));
    cleaned = (lastSep >= 20 ? cut.slice(0, lastSep) : cut.slice(0, MAX_FOLDER_NAME_LENGTH))
      .replace(/[\s.\-_]+$/g, "");
  }
  if (!cleaned) return "";
  if (WINDOWS_RESERVED_NAMES.test(cleaned)) {
    cleaned = `${cleaned}_Mail`;
  }
  return cleaned;
}

/**
 * Comparison key for folder names, so names that differ only in case, spacing,
 * punctuation or a plural "s" ("Grace-Blakeley" / "Grace Blakeley",
 * "Smallholdings-For-Sale" / "Smallholdingsforsale", "Viewing" / "Viewings")
 * land in one folder.
 * @param {string} name
 * @returns {string}
 */
function folderNameKey(name) {
  let key = String(name || "").toLowerCase().replace(/[^a-z0-9]/g, "");
  if (key.length >= 5 && key.endsWith("s") && !key.endsWith("ss")) key = key.slice(0, -1);
  return key;
}

function formatCleanFolderTitle(raw) {
  return sanitizeFolderSegment(raw);
}

/**
 * Extracts and sanitizes the display name from `"Display Name <user@domain.com>"`.
 * @param {string} headerStr
 * @returns {string|null}
 */
function extractDisplayName(headerStr) {
  if (!headerStr) return null;
  const match = headerStr.match(/^"?([^"<]+?)"?\s*<[^>]+>/);
  if (!match) return null;
  let name = match[1].trim()
    .replace(/\s*\((via|on|at)\s[^)]*\)\s*$/i, "")   // "Hang gliderDEV (via Patreon)"
    .replace(/\s+(via|on)\s+(patreon|substack|linkedin|beehiiv|kajabi)\s*$/i, "");
  // Substack style "Author from Publication": the author is the stable identity.
  const fromMatch = name.match(/^(.{3,}?)\s+from\s+(.{3,})$/i);
  if (fromMatch) name = fromMatch[1].trim();
  if (!name || name.includes("@")) return null;
  return formatCleanFolderTitle(name) || null;
}

/**
 * Returns true if `name` is a generic relay platform name or stop-word.
 * @param {string|null} name
 * @returns {boolean}
 */
function isGenericRelayDisplay(name) {
  if (!name) return true;
  const lower = name.toLowerCase().trim();
  if (GENERIC_RELAY_DISPLAY_NAMES.has(lower)) return true;
  if (RUNTIME.stopWords.has(lower)) return true;
  return false;
}

/**
 * Checks whether `fullDomain` matches (or is a subdomain of) `RUNTIME.relayDomains`.
 * @param {string} fullDomain
 * @returns {boolean}
 */
function isPlatformRelay(fullDomain) {
  if (!fullDomain) return false;
  if (RUNTIME.relayDomains.has(fullDomain)) return true;
  for (const relay of RUNTIME.relayDomains) {
    if (fullDomain.endsWith("." + relay)) return true;
  }
  return false;
}

/**
 * Checks user-defined `RUNTIME.aliasRules` against sender brand, domain, display name, and subject.
 * @param {Object} msg
 * @param {{ brand: string, fullDomain: string, displayName: string|null }} parsed
 * @returns {string|null} Target folder name if matched.
 */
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

/**
 * Parses an email header's `author` string into `{ brand, localPart, fullDomain, displayName }`.
 * @param {string} author
 * @returns {{ brand: string, localPart: string|null, fullDomain: string, displayName: string|null }|null}
 */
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
  const countrySecondLevel = parts[parts.length - 1].length === 2 &&
    COUNTRY_SECOND_LEVEL_LABELS.has(parts[parts.length - 2]);
  const rootIndex = (MULTI_PART_TLDS.has(lastTwo) || countrySecondLevel) && parts.length >= 3
    ? parts.length - 3
    : parts.length - 2;
  let rootName = parts[rootIndex];
  // "facebookmail.com" sent as "Facebook" is Facebook; "royalmail.com" sent as "Royal Mail" stays.
  const mailSuffix = (rootName || "").match(BRAND_MAIL_SUFFIX_RE);
  const displayKey = (extractDisplayName(author) || "").toLowerCase().replace(/[^a-z0-9]/g, "");
  if (mailSuffix && !FREEMAIL_DOMAINS.has(fullDomain) && displayKey === mailSuffix[1].replace(/-/g, "")) {
    rootName = mailSuffix[1];
  }

  if (!rootName || rootName.length < 2) {
    return null;
  }

  // A vague name keeps its domain ending ("Judge.me", "Service.gov.uk"); a two-letter
  // name is an acronym ("ee.co.uk" -> "EE", "qq.com" -> "QQ").
  const rootLower = rootName.toLowerCase();
  const brand = rootName.length <= 2 && /^[a-z0-9]+$/.test(rootLower)
    ? rootLower.toUpperCase()
    : (rootName.length <= 2 || GENERIC_DOMAIN_WORDS.has(rootLower) || VAGUE_ROOT_LABELS.has(rootLower) ||
    RUNTIME.stopWords.has(rootLower))
    ? rootLower.charAt(0).toUpperCase() + rootLower.slice(1) + "." + parts.slice(rootIndex + 1).join(".")
    : formatTitleTokens(rootName);

  const cleanLocal = rawLocal
    .split("+")[0]
    .replace(/[._-]*\d+$/, "")
    .trim();

  const validLocal = cleanLocal
    && !RUNTIME.ignoredLocalParts.has(cleanLocal)
    && !GREETING_LOCAL_PARTS.has(cleanLocal)
    && !isMachineGeneratedLocalPart(cleanLocal);

  const localPart = validLocal ? formatTitleTokens(cleanLocal) : null;

  return {
    brand,
    localPart,
    fullDomain,
    address: `${rawLocal}@${fullDomain}`,
    displayName: extractDisplayName(author),
    isFreemail: FREEMAIL_DOMAINS.has(fullDomain)
  };
}

// ============================================================================
// Hardened Subject Topic Extraction
// ============================================================================

/**
 * Filters out noisy single tokens (stop-words, digits/currency, hex codes, ordinal dates).
 * @param {string} word
 * @returns {boolean}
 */
function isNoisyTopicToken(word) {
  const lower = word.toLowerCase();
  if (word.length < 3 || word.length > 26) return true;
  if (RUNTIME.stopWords.has(lower) || BUILTIN_TOPIC_STOP_WORDS.has(lower)) return true;
  if (/[0-9$£€¥%]/.test(word)) return true;
  if (/^[0-9a-f]{5,}$/i.test(word)) return true;
  if (/^\d+(st|nd|rd|th)$/i.test(lower)) return true;
  return false;
}

/**
 * Extracts normalized 1-word and 2-word topic candidates from an email subject line
 * after stripping reply/forward prefixes, URLs, reference/order IDs, and currencies.
 * @param {string} subject
 * @returns {string[]}
 */
function extractCandidateTopics(subject, options = {}) {
  if (!subject) return [];
  const cleaned = subject
    .replace(/^((re|fwd|fw)\s*:\s*)+/gi, "")
    .replace(/\[[^\]]+\]/g, " ")
    .replace(/https?:\/\/\S+/gi, " ")
    .replace(/\b(inv|ord|ref|id|no|case|ticket)[-_#:\s]*[a-z0-9-]+\b/gi, " ")
    .replace(/[#@]\S+/g, " ")
    .replace(/[$£€¥]\s*[0-9.,]+/g, " ")
    .replace(/['\u2019]s\b/gi, "")
    .replace(/['\u2019]/g, "")
    // Punctuation ends a phrase: "|" ":" "?" etc. become a break, so no topic spans them.
    .replace(/[^\w\s-]+/g, " . ")
    .trim();

  // Lone dashes are separators, not words ("Counter - Waitrose" is still a pair).
  const tokens = cleaned.split(/\s+/).filter((w) => w && !/^-+$/.test(w)).map((w) => (w === "." ? "" : w));
  const words = tokens.filter((w) => w && !isNoisyTopicToken(w));

  const candidates = new Set();

  for (const w of words) {
    candidates.add(w.charAt(0).toUpperCase() + w.slice(1).toLowerCase());
  }

  // Two-word topics only from words that stand next to each other in the subject:
  // "Beware of Bad Actors" no longer makes "Beware Bad", nor "Rubber 4 Roofs" "Rubber Roofs".
  // (Sender bridging keeps the looser pairing over the remaining words: "Generative AI
  // Mastermind" from Zoom still matches Outskill's "Generative Mastermind".)
  const pairSource = options.loosePairs ? words : tokens;
  for (let i = 0; i < pairSource.length - 1; i++) {
    const a = pairSource[i];
    const b = pairSource[i + 1];
    if (!a || !b || isNoisyTopicToken(a) || isNoisyTopicToken(b)) continue;
    if (a.toLowerCase() === b.toLowerCase()) continue;
    const phrase = `${a} ${b}`
      .split(" ")
      .map((w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())
      .join(" ");
    candidates.add(phrase);
  }

  return Array.from(candidates);
}

/**
 * Returns only 2-word topic phrases from `subject` (used for cross-relay bridging).
 * @param {string} subject
 * @returns {string[]}
 */
function extractTwoWordPhrases(subject) {
  return extractCandidateTopics(subject, { loosePairs: true }).filter((t) => t.includes(" "));
}

// ============================================================================
// Cross-Message Identity & Subject-Bridge Graph
// ============================================================================

/**
 * True when two display/brand names are the same identity: identical skeletons, or
 * (for longer names) a one-letter difference. Stricter than `areRelatedBrands`, whose
 * prefix rule is meant for domains, not free-text display names.
 * @param {string} a
 * @param {string} b
 * @returns {boolean}
 */
function isSameIdentityName(a, b) {
  const skelA = getDomainSkeleton(a);
  const skelB = getDomainSkeleton(b);
  if (!skelA || !skelB) return false;
  if (skelA === skelB) return true;
  return skelA.length >= 8 && skelB.length >= 8 && editDistance(skelA, skelB) <= 1;
}

/** Lowercase word set of a name, for checking whether a subject phrase just repeats it. */
function nameTokens(name) {
  return new Set(String(name || "").toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 3));
}

/** Minimum evidence before a relay sender is filed under another brand's folder. */
const RELAY_LINK_RULES = {
  minPhraseSupport: 2,   // a bridging phrase must appear in >= 2 of the brand's own emails
  minVotes: 2,           // >= 2 of the relay sender's emails must point at the brand
  minShare: 0.5,         // ... and at least half of them
  ownerShare: 0.05       // recipient names on > 5% of all mail are the mailbox owner, not a brand
};

/**
 * Builds the lookup maps that link relay senders (newsletter platforms, `zoom.us`,
 * `zohocalendar.com`, ...) back to a parent organisation, using only strong evidence:
 *   1. `displayToBrand`: a display name used by one non-relay brand at least twice;
 *   2. per relay sender, votes from subject phrases owned by one non-relay brand and
 *      from `To:` names matching an existing folder. The sender is linked only when
 *      enough of its own emails agree (RELAY_LINK_RULES). A single shared phrase, a
 *      phrase that is just the sender's own name, or the mailbox owner's name in `To:`
 *      never links a sender. Otherwise the sender keeps its own folder.
 *
 * @param {Object[]} allMessages
 * @param {Map<string, Object>} existingFolderBySkel
 * @returns {{ displayToBrand: Map<string, string>, subjectPhraseToBrand: Map<string, string> }}
 */
function buildIdentityGraph(allMessages, existingFolderBySkel) {
  const displayBrandCounts = new Map();
  const phraseBrandCounts = new Map();

  const resolveExisting = (brand) => {
    const skel = getDomainSkeleton(brand);
    for (const [exSkel, folderObj] of existingFolderBySkel.entries()) {
      if (areRelatedBrands(skel, exSkel)) return folderObj.name;
    }
    return brand;
  };

  const recipientCounts = new Map();
  const recipientNames = new Map();
  for (const msg of allMessages) {
    const seen = new Set();
    for (const r of msg.recipients || []) {
      const n = extractDisplayName(r);
      if (!n) continue;
      const k = getDomainSkeleton(n);
      if (k && !seen.has(k)) {
        seen.add(k);
        recipientCounts.set(k, (recipientCounts.get(k) || 0) + 1);
        if (!recipientNames.has(k)) recipientNames.set(k, n);
      }
    }
  }
  const ownerLimit = Math.max(5, allMessages.length * RELAY_LINK_RULES.ownerShare);
  const isOwnerName = (n) => (recipientCounts.get(getDomainSkeleton(n)) || 0) > ownerLimit;
  // Words of the mailbox owner's own name ("Steve", "Lewis"): never a useful topic folder.
  const ownerTokens = new Set();
  for (const [k, n] of recipientCounts.entries()) {
    if (n > ownerLimit) for (const w of nameTokens(recipientNames.get(k))) ownerTokens.add(w);
  }

  // Authors who write through newsletter platforms, for linking platform notifications
  // ("Live video with Mary L Trump now") to the author's folder.
  const relayAuthors = new Set();
  for (const msg of allMessages) {
    const parsed = parseAuthorAddress(msg.author || "");
    if (!parsed || !isPlatformRelay(parsed.fullDomain)) continue;
    const name = relayDisplayIdentity(parsed);
    if (name) relayAuthors.add(name);
  }
  for (const folderObj of existingFolderBySkel.values()) relayAuthors.add(folderObj.name);

  for (const msg of allMessages) {
    const parsed = parseAuthorAddress(msg.author || "");
    if (!parsed || parsed.isFreemail || isPlatformRelay(parsed.fullDomain)) continue;
    const resolvedBrand = resolveExisting(parsed.brand);

    if (parsed.displayName && !isGenericRelayDisplay(parsed.displayName)
        && !isSameIdentityName(parsed.displayName, resolvedBrand)) {
      const dispKey = parsed.displayName.toLowerCase();
      if (!displayBrandCounts.has(dispKey)) displayBrandCounts.set(dispKey, new Map());
      const m = displayBrandCounts.get(dispKey);
      m.set(resolvedBrand, (m.get(resolvedBrand) || 0) + 1);
    }

    for (const phrase of extractTwoWordPhrases(msg.subject)) {
      const pKey = phrase.toLowerCase();
      if (!phraseBrandCounts.has(pKey)) phraseBrandCounts.set(pKey, new Map());
      const bMap = phraseBrandCounts.get(pKey);
      bMap.set(resolvedBrand, (bMap.get(resolvedBrand) || 0) + 1);
    }
  }

  const displayToBrand = new Map();
  for (const [dispKey, bMap] of displayBrandCounts.entries()) {
    if (bMap.size !== 1) continue;
    const [[brand, count]] = bMap.entries();
    if (count >= 2) displayToBrand.set(dispKey, brand);
  }

  const subjectPhraseToBrand = new Map();
  for (const [pKey, bMap] of phraseBrandCounts.entries()) {
    if (bMap.size !== 1) continue;
    const [[brand, count]] = bMap.entries();
    if (count >= RELAY_LINK_RULES.minPhraseSupport) subjectPhraseToBrand.set(pKey, brand);
  }

  // Votes per relay sender (display name).
  const relayVotes = new Map(); // dispKey -> { total, votes: Map<brand, n> }
  for (const msg of allMessages) {
    const parsed = parseAuthorAddress(msg.author || "");
    if (!parsed || !isPlatformRelay(parsed.fullDomain)) continue;
    const relayName = relayDisplayIdentity(parsed);
    if (!relayName) continue;
    const dispKey = relayName.toLowerCase();
    if (displayToBrand.has(dispKey)) continue;
    if (!relayVotes.has(dispKey)) relayVotes.set(dispKey, { total: 0, votes: new Map() });
    const entry = relayVotes.get(dispKey);
    entry.total++;

    let vote = null;
    for (const recName of (msg.recipients || []).map(extractDisplayName)) {
      if (!recName || isGenericRelayDisplay(recName) || isOwnerName(recName)) continue;
      for (const folderObj of existingFolderBySkel.values()) {
        if (isSameIdentityName(recName, folderObj.name)) { vote = folderObj.name; break; }
      }
      if (vote) break;
    }
    if (!vote) {
      const senderWords = new Set([...nameTokens(parsed.displayName), ...nameTokens(relayName)]);
      for (const phrase of extractTwoWordPhrases(msg.subject)) {
        const words = phrase.toLowerCase().split(" ");
        if (words.some((w) => senderWords.has(w))) continue; // phrase is just the sender's name
        const brand = subjectPhraseToBrand.get(phrase.toLowerCase());
        if (brand) { vote = brand; break; }
      }
    }
    if (vote) entry.votes.set(vote, (entry.votes.get(vote) || 0) + 1);
  }

  for (const [dispKey, { total, votes }] of relayVotes.entries()) {
    let best = null;
    let bestCount = 0;
    for (const [brand, n] of votes.entries()) {
      if (n > bestCount) { best = brand; bestCount = n; }
    }
    if (best && bestCount >= RELAY_LINK_RULES.minVotes && bestCount >= total * RELAY_LINK_RULES.minShare) {
      displayToBrand.set(dispKey, best);
    }
  }

  return { displayToBrand, subjectPhraseToBrand, ownerTokens, relayAuthors: Array.from(relayAuthors) };
}

/**
 * The identity a newsletter-platform sender stands for: its display name, except that
 * a lone short first name ("Matt") is replaced by the publication's address
 * (`thatsmatt@substack.com` -> "Thatsmatt") when there is one, since "Matt" says
 * nothing and collides with other Matts. Returns null for generic platform names.
 * @param {Object} parsed From `parseAuthorAddress`.
 * @returns {string|null}
 */
function relayDisplayIdentity(parsed) {
  const name = parsed.displayName;
  if (!name || isGenericRelayDisplay(name)) return null;
  const isLoneShortName = /^[A-Za-z]{2,7}$/.test(name);
  if (isLoneShortName && parsed.localPart && folderNameKey(parsed.localPart) !== folderNameKey(name)) {
    return parsed.localPart;
  }
  return name;
}

/**
 * Capitalises a name typed all in lower case ("amanda phillips" -> "Amanda Phillips").
 * Names with any capital letter are left as their owner wrote them.
 * @param {string} name
 * @returns {string}
 */
function capitaliseLowerName(name) {
  if (!name || name !== name.toLowerCase() || !/[a-z]/.test(name)) return name;
  return name.replace(/(^|[\s'-])([a-z])/g, (m, sep, c) => sep + c.toUpperCase());
}

/**
 * Sender folder name from an address's local part, without "no-reply" words and
 * without the brand repeated: "Noreply-Photos" -> "Photos", "Amazon-Offers" -> "Offers",
 * "Googledevelopers-Noreply" (Google) -> "Developers". Returns "" when nothing is left.
 * @param {string} localName Title-cased local part, e.g. "Ads-Account-Noreply".
 * @param {string} brandName The brand folder it goes under.
 * @returns {string}
 */
function cleanSenderName(localName, brandName) {
  const brandKeys = new Set([folderNameKey(brandName), getDomainSkeleton(brandName)].filter((k) => k && k.length >= 3));
  let tokens = String(localName || "").split("-").filter(Boolean);
  const lower = tokens.map((t) => t.toLowerCase());
  const keep = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = lower[i];
    if (NO_REPLY_TOKENS.has(t)) continue;
    if (t === "no" && lower[i + 1] === "reply") { i++; continue; }
    if (t === "do" && lower[i + 1] === "not" && lower[i + 2] === "reply") { i += 2; continue; }
    keep.push(tokens[i]);
  }
  tokens = [];
  for (const tok of keep) {
    const t = tok.toLowerCase();
    if (brandKeys.has(t) || brandKeys.has(folderNameKey(tok))) continue;
    let stripped = tok;
    for (const k of brandKeys) {
      if (t.startsWith(k) && t.length - k.length >= 3) {
        const rest = tok.slice(k.length);
        stripped = rest.charAt(0).toUpperCase() + rest.slice(1).toLowerCase();
        break;
      }
    }
    tokens.push(stripped);
  }
  return tokens.join("-");
}

/** Subject lines in which a newsletter platform names the author it is notifying about. */
const PLATFORM_AUTHOR_SUBJECTS = [
  /^live video with (.+?) now\b/i,
  /^(.+?) is live now\b/i,
  /^new (?:post|video|note|podcast) from (.+?)$/i,
  /^(.+?) (?:posted|shared|published) (?:a )?new (?:post|note|video|podcast)s?\b/i
];

/**
 * Finds the one known author a platform notification is about, e.g. "Live video with
 * Azeem Azhar now" -> "Azeem Azhar Exponential View". The named author needs at least
 * two words, all found in exactly one known author name. Lists of several authors
 * ("A, B, and C posted new notes") match nobody.
 * @param {string} subject
 * @param {string[]} authors
 * @returns {string|null}
 */
function matchAuthorInSubject(subject, authors) {
  for (const re of PLATFORM_AUTHOR_SUBJECTS) {
    const m = (subject || "").match(re);
    if (!m) continue;
    const named = m[1].trim();
    // "Live video with Greg Williams and Azeem Azhar now": each host is tried in turn, and the
    // first one with a folder wins. Other lists of several authors match nobody.
    const isLive = re === PLATFORM_AUTHOR_SUBJECTS[0];
    if (!isLive && /,|\band\b|&/i.test(named)) return null;
    const names = isLive ? named.split(/\s*(?:,|\band\b|&)\s*/i) : [named];
    for (const name of names) {
      const author = matchOneAuthor(name, authors);
      if (author) return author;
    }
    return null;
  }
  return null;
}

/**
 * The one known author whose name matches `named` (at least two words), or null.
 * @param {string} named
 * @param {string[]} authors
 * @returns {string|null}
 */
function matchOneAuthor(named, authors) {
  const words = Array.from(nameTokens(named));
  if (words.length < 2) return null;
  // An author whose name is exactly the one named wins over longer names that contain it
  // ("David Rothkopf" over "Deep State with David Rothkopf").
  const exact = authors.filter((a) => isSameIdentityName(a, named));
  if (exact.length === 1) return exact[0];
  const hits = authors.filter((a) => words.every((w) => nameTokens(a).has(w)));
  return hits.length === 1 ? hits[0] : null;
}

/**
 * Resolves the canonical target `{ brand, localPart, isAlias }` for a single message
 * in strict priority order:
 *   0. Explicit Custom Brand Alias (`RUNTIME.aliasRules`)
 *   1. Direct non-relay domain
 *   2. Relay sender linked to a brand by `buildIdentityGraph` (strong evidence only)
 *   3. Relay sender whose display name is an existing folder
 *   4. Relay sender's own display name (e.g. a newsletter author gets their own folder)
 *   5. Relay without a usable display name: a strongly-owned subject phrase, else the relay brand
 *
 * @param {Object} msg
 * @param {Object} parsed
 * @param {Map<string, Object>} existingFolderBySkel
 * @param {{ displayToBrand: Map<string, string>, subjectPhraseToBrand: Map<string, string> }} identityGraph
 * @returns {{ brand: string, localPart: string|null, isAlias: boolean }}
 */
function resolveMessageIdentity(msg, parsed, existingFolderBySkel, identityGraph) {
  const aliasTarget = matchCustomAlias(msg, parsed);
  if (aliasTarget) {
    const fromDisp = parsed.displayName;
    // A platform's mailbox name ("bingo" at patreon.com) is not a sender worth a sub-folder.
    const subSender = fromDisp && !isGenericRelayDisplay(fromDisp) && fromDisp.toLowerCase() !== aliasTarget.toLowerCase()
      ? formatTitleTokens(fromDisp)
      : (isPlatformRelay(parsed.fullDomain) ? null : parsed.localPart);
    return { brand: aliasTarget, localPart: subSender, isAlias: true };
  }

  const { displayToBrand, subjectPhraseToBrand } = identityGraph;

  // Personal mailbox: file under the person, not under "Gmail".
  if (parsed.isFreemail) {
    // A display name of initials ("SH") says less than the address ("smallholdingsforsale").
    const usableName = parsed.displayName && !isGenericRelayDisplay(parsed.displayName) &&
      !(parsed.localPart && /^[A-Za-z]{1,3}$/.test(parsed.displayName));
    const person = usableName ? capitaliseLowerName(parsed.displayName) : parsed.localPart;
    if (!person) return null;
    for (const folderObj of existingFolderBySkel.values()) {
      if (isSameIdentityName(person, folderObj.name)) {
        return { brand: folderObj.name, localPart: null, isAlias: false, fromDisplay: true };
      }
    }
    return { brand: person, localPart: null, isAlias: false, fromDisplay: true };
  }

  if (!isPlatformRelay(parsed.fullDomain)) {
    return { brand: parsed.brand, localPart: parsed.localPart, isAlias: false };
  }

  const fromDisp = relayDisplayIdentity(parsed);
  const fromKey = fromDisp ? fromDisp.toLowerCase() : null;
  const usableFromDisp = Boolean(fromDisp);

  if (usableFromDisp) {
    // The platform's own newsletters ("Substack Reads", "The Substack Post" from substack.com)
    // go under the platform, one sub-folder each.
    const platformKey = getDomainSkeleton(parsed.brand);
    if (platformKey && platformKey.length >= 4 && !isSameIdentityName(fromDisp, parsed.brand) &&
        Array.from(nameTokens(fromDisp)).some((w) => getDomainSkeleton(w) === platformKey)) {
      return { brand: parsed.brand, localPart: fromDisp, localFromDisplay: true, isAlias: false };
    }
    if (displayToBrand.has(fromKey)) {
      const orgName = displayToBrand.get(fromKey);
      const subSender = isSameIdentityName(fromDisp, orgName) ? null : formatTitleTokens(fromDisp);
      return { brand: orgName, localPart: subSender, isAlias: false };
    }
    for (const folderObj of existingFolderBySkel.values()) {
      if (isSameIdentityName(fromDisp, folderObj.name)) {
        return { brand: folderObj.name, localPart: null, isAlias: false };
      }
    }
    return { brand: capitaliseLowerName(fromDisp), localPart: null, isAlias: false, fromDisplay: true };
  }

  const author = matchAuthorInSubject(msg.subject, identityGraph.relayAuthors || []);
  if (author) return { brand: author, localPart: null, isAlias: false, fromDisplay: true };

  for (const phrase of extractTwoWordPhrases(msg.subject)) {
    const orgName = subjectPhraseToBrand.get(phrase.toLowerCase());
    if (orgName) return { brand: orgName, localPart: null, isAlias: false };
  }

  return { brand: parsed.brand, localPart: parsed.localPart, isAlias: false };
}

/**
 * Whether two top-level names belong in one folder.
 *   - Two domain brands: `areRelatedBrands`, ignoring "get"/"try"/"join" prefixes
 *     (Getpostman = Postman).
 *   - A person/newsletter name (from a display name or existing folder) joins only a
 *     folder with the same name, or a brand of 6+ letters it starts with
 *     ("3DMakerPro Official Store" -> 3dmakerpro), never a shorter brand that merely
 *     starts the same way ("Matt" and "Matt Schlicht" stay apart) and never the
 *     newsletter platform itself ("Substack Reads" is not Substack).
 * @param {string} skel
 * @param {boolean} fromDisplay
 * @param {string} otherSkel
 * @param {boolean} otherFromDisplay
 * @param {string|null} relaySkel Skeleton of the sending platform, if any.
 * @returns {boolean}
 */
function relatedIdentity(skel, fromDisplay, otherSkel, otherFromDisplay, relaySkel) {
  if (!skel || !otherSkel) return false;
  if (skel === otherSkel) return true;
  if (!fromDisplay && !otherFromDisplay) {
    return areRelatedBrands(skel.replace(BRAND_PREFIX_RE, ""), otherSkel.replace(BRAND_PREFIX_RE, ""));
  }
  if (skel.length >= 8 && otherSkel.length >= 8 && editDistance(skel, otherSkel) <= 1) return true;
  const [longer, shorter] = skel.length > otherSkel.length ? [skel, otherSkel] : [otherSkel, skel];
  if (shorter === relaySkel) return false;
  if (shorter.length < 6 || !longer.startsWith(shorter)) return false;
  // The shorter name must be a brand (domain), not another person's name.
  const shorterIsDisplay = shorter === skel ? fromDisplay : otherFromDisplay;
  return !shorterIsDisplay;
}

// ============================================================================
// Folder Tree & Message Helpers
// ============================================================================

/**
 * The form Thunderbird wants for a folder: its MailFolderId. Passing a whole MailFolder
 * object is deprecated, and Thunderbird 161 cannot create sub-folders in a folder given
 * without its id ("NS_MSG_CANT_CREATE_FOLDER"). Strings are already ids.
 * @param {Object|string} folder
 * @returns {Object|string}
 */
function folderId(folder) {
  return folder && typeof folder === "object" ? (folder.id || folder) : folder;
}

/**
 * Thunderbird's own message count for a folder (`folders.getFolderInfo`), or 0 when unknown.
 * @param {Object} folder
 * @returns {Promise<number>}
 */
async function countFolderMessages(folder) {
  if (!browser.folders.getFolderInfo) return 0;
  try {
    const info = await browser.folders.getFolderInfo(folderId(folder));
    return (info && info.totalMessageCount) || 0;
  } catch (_) {
    return 0;
  }
}

/**
 * Returns `folder` with its Thunderbird id, looking it up again by account and path when it
 * was stored without one (e.g. a Dry-Run plan's root folder). Returns null if it has gone.
 * @param {Object} folder
 * @returns {Promise<Object|null>}
 */
async function withFolderId(folder) {
  if (!folder || folder.id) return folder;
  if (!folder.accountId || !folder.path) return folder;
  return (await findFolderByPath(folder.accountId, folder.path)) || null;
}

/**
 * Lists all message headers in `folder` by paginating `browser.messages.list()`.
 * Reads from Thunderbird's `.msf` index without parsing full MIME bodies.
 * @param {Object} folder
 * @returns {Promise<Object[]>}
 */
async function getAllMessagesInFolder(folder) {
  const messages = [];
  let page = await browser.messages.list(folderId(folder));
  messages.push(...page.messages);
  let pageCount = 1;
  while (page.id) {
    try {
      page = await browser.messages.continueList(page.id);
    } catch (listErr) {
      console.error(`[AutoSorter][DEBUG] continueList failed in ${folder.path} after ${messages.length} messages (page ${pageCount + 1})`, listErr);
      throw listErr;
    }
    messages.push(...page.messages);
    pageCount += 1;
    if (pageCount % 10 === 0) {
      await yieldToEventLoop();
    }
  }
  return messages;
}

// ============================================================================
// Automatic Folder Repair (Experiment API `folderRepair`, see folder-repair-api.js)
// ============================================================================

/** Longest wait for Thunderbird to rebuild one folder's index. */
const FOLDER_REPAIR_TIMEOUT_MS = 120000;

/** True when the bundled `folderRepair` Experiment API loaded (it needs Thunderbird's approval at install). */
function canRepairFolders() {
  return Boolean(browser.folderRepair && typeof browser.folderRepair.rebuild === "function");
}

/**
 * Describes a folder's mail file through the Experiment API, or null when that is not possible.
 * @param {Object} folder
 * @returns {Promise<Object|null>} `{ found, local, locked, count, storeKnown, storeBytes, hasData }`
 */
async function inspectFolderStore(folder) {
  if (!canRepairFolders() || !folder?.accountId || !folder.path) return null;
  try {
    return await browser.folderRepair.inspect(folder.accountId, folder.path);
  } catch (err) {
    console.warn(`[AutoSorter][DEBUG] Could not inspect the mail file of ${folder.path}`, err);
    return null;
  }
}

/**
 * Rebuilds `folder`'s index, like Properties > Repair Folder, and waits for Thunderbird.
 * The mail file itself is never changed.
 * @param {Object} folder
 * @returns {Promise<{ ok: boolean, reason: string }>}
 */
async function repairFolderIndex(folder) {
  if (!canRepairFolders()) return { ok: false, reason: "automatic repair is not available" };
  const wasRunning = isRunning;
  const previousText = progressText;
  setStatusBadge(true, `Repairing folder ${folder.name || folder.path}...`);
  try {
    const res = await browser.folderRepair.rebuild(folder.accountId, folder.path, FOLDER_REPAIR_TIMEOUT_MS);
    console.info(`[AutoSorter][DEBUG] Repair Folder ${folder.path}:`, res);
    return { ok: Boolean(res && res.ok), reason: (res && res.reason) || "" };
  } catch (err) {
    console.warn(`[AutoSorter][DEBUG] Repair Folder ${folder.path} failed`, err);
    return { ok: false, reason: err && err.message ? err.message : String(err) };
  } finally {
    setStatusBadge(wasRunning, previousText);
  }
}

/**
 * Every folder in the branch (protected ones too: a repair never touches the mail itself).
 * @param {Object|null} selectedAccount
 * @param {Object|null} selectedFolder
 * @returns {Promise<Object[]>}
 */
async function collectBranchFolders(selectedAccount, selectedFolder) {
  const folders = [];
  function walk(list) {
    for (const f of list || []) {
      folders.push(f);
      if (f.subFolders && f.subFolders.length > 0) walk(f.subFolders);
    }
  }
  if (selectedFolder) {
    folders.push(selectedFolder);
    walk(await browser.folders.getSubFolders(folderId(selectedFolder), true));
  } else if (selectedAccount) {
    const account = await browser.accounts.get(selectedAccount.id, true);
    walk(account && account.folders);
  }
  return folders;
}

/**
 * "Repair All Folders in this Branch": rebuilds the index of every folder in the branch
 * whose index Thunderbird reports as out of date, missing or unreadable, one at a time,
 * like Properties > Repair Folder. Mail files are never changed, nothing is moved.
 * @param {Object|null} selectedAccount
 * @param {Object|null} selectedFolder
 * @returns {Promise<Object>} the saved report
 */
async function repairBranchFolders(selectedAccount, selectedFolder) {
  const target = selectedFolder?.path || selectedAccount?.name || "Account";
  if (!canRepairFolders()) {
    await reportIssue("Warning", target, "Automatic folder repair is not available in this Thunderbird; use Properties > Repair Folder on each folder instead.");
    return null;
  }
  if (isRunning) {
    await reportIssue("Warning", target, "Another action is running; try Repair All Folders again when it has finished.");
    return null;
  }
  const startedAt = Date.now();
  const report = {
    kind: "repair",
    timestamp: startedAt,
    rootPath: target,
    mode: "live",
    status: "completed",
    autoRepair: true,
    counts: { checked: 0, outOfDate: 0, repaired: 0, failed: 0, skipped: 0 },
    repairedFolders: [],
    failedFolders: [],
    skippedFolders: []
  };
  setStatusBadge(true, "Repairing folders: listing the branch...");
  try {
    const folders = await collectBranchFolders(selectedAccount, selectedFolder);
    for (let i = 0; i < folders.length; i++) {
      const folder = folders[i];
      setStatusBadge(true, `Repairing folders: checking ${i + 1}/${folders.length}...`);
      const store = await inspectFolderStore(folder);
      if (!store || !store.found) continue;
      if (!store.local) continue; // IMAP and other server folders are rebuilt by their server.
      report.counts.checked++;
      if (store.index === "ok" || !store.index) continue;
      report.counts.outOfDate++;
      if (store.locked) {
        report.counts.skipped++;
        report.skippedFolders.push({ path: folder.path, error: "Thunderbird is busy with this folder (it is locked)" });
        continue;
      }
      setStatusBadge(true, `Repairing folders: ${folder.name || folder.path} (${i + 1}/${folders.length})...`);
      const res = await repairFolderIndex(folder);
      if (res.ok) {
        report.counts.repaired++;
        report.repairedFolders.push({ path: folder.path, count: await countFolderMessages(folder), before: store.index });
      } else {
        report.counts.failed++;
        report.failedFolders.push({ path: folder.path, error: res.reason || "the repair did not finish" });
      }
    }
    if (report.counts.failed > 0 || report.counts.skipped > 0) report.status = "completed-with-problems";
    const c = report.counts;
    const summary = c.outOfDate === 0
      ? `Checked ${c.checked} folder(s); every index was up to date.`
      : `Checked ${c.checked} folder(s); ${c.outOfDate} needed repair: ${c.repaired} repaired` +
        (c.failed ? `, ${c.failed} failed` : "") + (c.skipped ? `, ${c.skipped} skipped (busy)` : "") + ".";
    report.summary = summary;
    await saveRunReport(report);
    await appendActivityLog("Repair", target, summary);
    if (c.failed > 0 || c.skipped > 0) {
      await reportIssue("Warning", target, `${summary} Wait a few minutes or restart Thunderbird, then try again.`);
    }
  } catch (err) {
    report.status = "failed";
    report.error = err && err.message ? err.message : String(err);
    await saveRunReport(report);
    throw err;
  } finally {
    setStatusBadge(false);
  }
  await openExtensionTab("dashboard.html");
  return report;
}

/**
 * More out-of-date folders than this in one scan stop the action before anything changes:
 * Thunderbird is then busy (compacting) or its mail files were changed from outside, and
 * repairing them one by one in the middle of a sort is not the answer.
 */
const MASS_STALE_LIMIT = 10;

/** What to do when many folders' indexes are out of date at once. */
function massStaleAdvice(count) {
  return `Thunderbird has marked the index of ${count} folders as out of date (more than ${MASS_STALE_LIMIT}), ` +
    "so nothing was changed. This usually means Thunderbird is compacting folders, or something outside " +
    "Thunderbird (OneDrive, a backup tool, antivirus) changed the mail files. Wait a few minutes or restart " +
    "Thunderbird (File > Exit, then check Task Manager that thunderbird.exe has gone) and try again. If it " +
    "persists, right-click the folder and choose \"Repair All Folders in this Branch\".";
}

/** True when Thunderbird reported the folder's index as out of date (or missing while its mail file holds data). */
function indexIsOutOfDate(store) {
  if (!store || !store.found) return false;
  if (store.index === "out-of-date") return true;
  return store.index === "missing" && store.hasData === true;
}

/**
 * Lists a folder's messages and Thunderbird's own count for it, without throwing.
 * `stale` means Thunderbird could not list the folder, or (with `mismatchIsStale`) listed
 * fewer emails than it counts; otherwise only "lists nothing but counts some" is stale.
 * Thunderbird 161 catches an out-of-date index itself and lists the folder as empty (its
 * count fails too), so a folder that lists nothing is also asked directly, through the
 * `folderRepair` Experiment API, whether its index is out of date.
 * @param {Object} folder
 * @param {{ mismatchIsStale?: boolean }} [options]
 * @returns {Promise<{ messages: Object[], held: number, error: string|null, stale: boolean, outOfDate: boolean, store: Object|null }>}
 *   `outOfDate`: Thunderbird reported the index out of date (counts towards MASS_STALE_LIMIT).
 */
async function readFolderOnce(folder, options = {}) {
  let messages = [];
  let error = null;
  try {
    messages = await getAllMessagesInFolder(folder);
  } catch (err) {
    error = err && err.message ? err.message : String(err);
  }
  const held = await countFolderMessages(folder);
  let stale = Boolean(error) ||
    (options.mismatchIsStale ? held > messages.length : messages.length === 0 && held > 0);
  let outOfDate = Boolean(error && /SUMMARY_OUT_OF_DATE/.test(error));
  let store = null;
  if (messages.length === 0 && canRepairFolders()) {
    store = await inspectFolderStore(folder);
    if (indexIsOutOfDate(store)) {
      stale = true;
      outOfDate = true;
      if (!error) error = "Thunderbird reports this folder's index as out of date (it lists the folder as empty)";
    }
  }
  if (stale && !outOfDate && held > messages.length) outOfDate = true;
  return { messages, held, error, stale, outOfDate, store };
}

/**
 * First read of a folder for `readFoldersWithRepair`: like `readFolderOnce`, and with
 * `checkStore` a folder that lists nothing while its mail file holds data is marked
 * `storeOnly` (worth one repair, but not counted as out of date: after an unsort every
 * emptied folder still holds the moved-out copies until Thunderbird compacts it).
 */
async function firstReadOfFolder(folder, options = {}) {
  let read = await readFolderOnce(folder, options);
  if (!read.stale && options.checkStore && read.messages.length === 0 && canRepairFolders()) {
    const store = read.store || await inspectFolderStore(folder);
    if (store && store.found && store.local && store.hasData) read = { ...read, stale: true, storeOnly: true };
  }
  return read;
}

/**
 * Repairs a folder whose first read was stale, reads it again and returns the outcome.
 * @returns {Promise<{ messages: Object[], repair: Object|null, unreadable: Object|null }>}
 */
async function repairAndReadAgain(folder, read, options = {}) {
  let repair = null;
  if (canRepairFolders()) {
    const res = await repairFolderIndex(folder);
    const again = await readFolderOnce(folder, options);
    repair = {
      path: folder.path,
      ok: !again.stale,
      before: read.messages.length,
      found: again.messages.length,
      reason: again.stale ? (res.reason || "Thunderbird still could not read it") : ""
    };
    if (!again.stale) {
      // Only copies already moved out: nothing worth reporting.
      if (read.storeOnly && again.messages.length === 0) repair = null;
      return { messages: again.messages, repair, unreadable: null };
    }
    if (again.messages.length >= read.messages.length) read = again;
  }
  const missing = read.held > read.messages.length ? read.held - read.messages.length : null;
  return {
    messages: read.messages,
    repair,
    unreadable: { path: folder.path, count: missing, error: read.error }
  };
}

/**
 * Lists a folder's messages; when Thunderbird cannot read the folder (its index is out of
 * date), repairs the index automatically once and lists it again.
 * With `checkStore`, a folder that lists nothing is also repaired when its mail file holds data.
 * @param {Object} folder
 * @param {{ mismatchIsStale?: boolean, checkStore?: boolean }} [options]
 * @returns {Promise<{
 *   messages: Object[],
 *   repair: null|{ path: string, ok: boolean, before: number, found: number, reason: string },
 *   unreadable: null|{ path: string, count: number|null, error: string|null }
 * }>}
 */
async function readFolderWithRepair(folder, options = {}) {
  const read = await firstReadOfFolder(folder, options);
  if (!read.stale) return { messages: read.messages, repair: null, unreadable: null };
  return repairAndReadAgain(folder, read, options);
}

/**
 * Reads every folder in `folders` (in order), then repairs the ones Thunderbird could not
 * read and reads them again. If more than MASS_STALE_LIMIT folders have an out-of-date
 * index, nothing is repaired: `tooManyOutOfDate` lists them and the caller stops.
 * @param {Object[]} folders
 * @param {{ mismatchIsStale?: boolean, checkStore?: boolean, onProgress?: Function }} [options]
 *   `onProgress(i, total, phase)`: phase "read" or "repair".
 * @returns {Promise<{
 *   results: Array<{ folder: Object, messages: Object[] }>,
 *   repairedFolders: Object[], unreadableFolders: Object[],
 *   outOfDatePaths: string[], tooManyOutOfDate: string[]|null
 * }>}
 */
async function readFoldersWithRepair(folders, options = {}) {
  const progress = typeof options.onProgress === "function" ? options.onProgress : () => {};
  const firstReads = [];
  for (let i = 0; i < folders.length; i++) {
    progress(i, folders.length, "read");
    firstReads.push(await firstReadOfFolder(folders[i], options));
  }
  const outOfDatePaths = folders.filter((f, i) => firstReads[i].outOfDate).map((f) => f.path);
  const out = { results: [], repairedFolders: [], unreadableFolders: [], outOfDatePaths, tooManyOutOfDate: null };
  if (outOfDatePaths.length > MASS_STALE_LIMIT) {
    out.tooManyOutOfDate = outOfDatePaths;
    return out;
  }
  const staleCount = firstReads.filter((r) => r.stale).length;
  let repairIndex = 0;
  for (let i = 0; i < folders.length; i++) {
    const read = firstReads[i];
    if (!read.stale) {
      out.results.push({ folder: folders[i], messages: read.messages });
      continue;
    }
    progress(repairIndex++, staleCount, "repair");
    const res = await repairAndReadAgain(folders[i], read, options);
    if (res.repair) out.repairedFolders.push(res.repair);
    if (res.unreadable) out.unreadableFolders.push(res.unreadable);
    out.results.push({ folder: folders[i], messages: res.messages });
  }
  return out;
}

/**
 * Before a folder is deleted: if its mail file still holds data, rebuild its index and
 * check again, because an out-of-date index can show a folder as empty while its mail
 * file still holds emails. Returns null when it is safe to delete, else why it is kept.
 * Without the Experiment API (or for a non-local folder) nothing more can be checked: null.
 * @param {Object} folder A fresh folder object.
 * @param {{ repairedPaths?: Set<string> }} [options]
 * @returns {Promise<null|{ reason: string, hiddenMail: number }>}
 */
async function checkForHiddenMail(folder, options = {}) {
  if (!canRepairFolders()) return null;
  const store = await inspectFolderStore(folder);
  if (!store || !store.found) {
    return { reason: "could not check its mail file, so it was kept", hiddenMail: 0 };
  }
  if (!store.local) return null;
  if (store.storeKnown && !store.hasData) return null;
  if (options.repairedPaths && options.repairedPaths.has(folder.path)) return null;

  const res = await repairFolderIndex(folder);
  if (options.repairedPaths) options.repairedPaths.add(folder.path);
  if (!res.ok) {
    return { reason: `its mail file is not empty and its index could not be rebuilt to check it (${res.reason}), so it was kept`, hiddenMail: 0 };
  }
  const again = await readFolderOnce(folder);
  if (again.error) {
    return { reason: `Thunderbird could not read it after rebuilding its index (${again.error}), so it was kept`, hiddenMail: 0 };
  }
  const found = Math.max(again.messages.length, again.held);
  if (found > 0) {
    return { reason: `its index was out of date: rebuilding it found ${found} email(s), so it was kept`, hiddenMail: found };
  }
  return null;
}

/**
 * Finds an existing child folder (case-insensitive) or creates it—returning a
 * virtual placeholder object (`isDryRunPlaceholder: true`) when `isDryRun` is true.
 * @param {Object} parentFolder
 * @param {string} targetName
 * @param {boolean} isDryRun
 * @param {Set<string>|null} createdPathsSet
 * @returns {Promise<Object>}
 */
async function getOrCreateChildFolder(parentFolder, targetName, isDryRun, createdPathsSet) {
  const safeName = sanitizeFolderSegment(targetName) || "Sorted";
  const parentRef = folderId(parentFolder);

  if (!parentFolder.isDryRunPlaceholder) {
    const children = await browser.folders.getSubFolders(parentRef, false);
    const existing = children.find(
      (f) => f.name.toLowerCase() === safeName.toLowerCase()
    );
    if (existing) return existing;
  }

  const newPath = `${parentFolder.path}/${safeName}`;
  if (createdPathsSet) createdPathsSet.add(newPath);

  if (isDryRun) {
    return {
      name: safeName,
      path: newPath,
      accountId: parentFolder.accountId,
      isDryRunPlaceholder: true
    };
  }

  let firstErr = null;
  // Attempt 0 is immediate; each later attempt waits, re-checks whether the folder now
  // exists (a create can fail after the folder was actually made), then tries again.
  for (let attempt = 0; attempt <= FOLDER_CREATE_RETRY_DELAYS_MS.length; attempt++) {
    if (attempt > 0) {
      await new Promise((resolve) => setTimeout(resolve, FOLDER_CREATE_RETRY_DELAYS_MS[attempt - 1]));
      try {
        const retryChildren = await browser.folders.getSubFolders(parentRef, false);
        const found = retryChildren.find((f) => f.name.toLowerCase() === safeName.toLowerCase());
        if (found) return found;
      } catch (_) {
        // ignore; fall through to another create attempt
      }
    }
    try {
      return await browser.folders.create(parentRef, safeName);
    } catch (createErr) {
      if (!firstErr) firstErr = createErr;
      console.warn(`[AutoSorter][DEBUG] folders.create attempt ${attempt + 1} failed for "${safeName}" (raw "${targetName}") under ${parentFolder.path}`, createErr);
    }
  }
  throw firstErr;
}

/**
 * Per-run folder-creation state: consecutive failures, circuit-breaker cool-down, and the
 * list of folders that could not be created (reported once, at the end of the run).
 */
let folderCreateGuard = null;

function resetFolderCreateGuard() {
  folderCreateGuard = { streak: 0, trips: 0, blockedUntil: 0, disabled: false, failures: [], skippedWhileBlocked: 0 };
}
resetFolderCreateGuard();

async function findExistingChild(parentFolder, safeName) {
  if (parentFolder.isDryRunPlaceholder) return null;
  try {
    const children = await browser.folders.getSubFolders(folderId(parentFolder), false);
    return children.find((f) => f.name.toLowerCase() === safeName.toLowerCase()) || null;
  } catch (_) {
    return null;
  }
}

/**
 * Like `getOrCreateChildFolder`, but never aborts the sort. If Thunderbird refuses to
 * create the folder (after retries) it returns `null` and the caller leaves those messages
 * where they are. After FOLDER_CREATE_FAILURE_LIMIT consecutive failures, creation pauses
 * for a cool-down (doubling each time); after FOLDER_CREATE_MAX_TRIPS pauses it stops for
 * the rest of the run. While paused, existing folders are still used.
 * @returns {Promise<Object|null>}
 */
async function tryGetOrCreateChildFolder(parentFolder, targetName, isDryRun, createdPathsSet) {
  if (isDryRun) return getOrCreateChildFolder(parentFolder, targetName, isDryRun, createdPathsSet);

  const guard = folderCreateGuard;
  const safeName = sanitizeFolderSegment(targetName) || "Sorted";
  if (guard.disabled || Date.now() < guard.blockedUntil) {
    const existing = await findExistingChild(parentFolder, safeName);
    if (!existing) guard.skippedWhileBlocked += 1;
    return existing;
  }

  try {
    const folder = await getOrCreateChildFolder(parentFolder, targetName, isDryRun, createdPathsSet);
    guard.streak = 0;
    return folder;
  } catch (err) {
    if (createdPathsSet) createdPathsSet.delete(`${parentFolder.path}/${safeName}`);
    guard.streak += 1;
    guard.failures.push({
      path: `${parentFolder.path}/${safeName}`,
      error: err && err.message ? err.message : String(err)
    });
    if (guard.streak >= FOLDER_CREATE_FAILURE_LIMIT) {
      guard.trips += 1;
      if (guard.trips >= FOLDER_CREATE_MAX_TRIPS) {
        guard.disabled = true;
        console.error(`[AutoSorter][DEBUG] Folder creation disabled for the rest of this run after ${guard.trips} cool-downs`);
      } else {
        const pause = FOLDER_CREATE_COOLDOWN_MS * 2 ** (guard.trips - 1);
        guard.blockedUntil = Date.now() + pause;
        // One more failure after the pause re-trips immediately; a success resets the streak.
        guard.streak = FOLDER_CREATE_FAILURE_LIMIT - 1;
        console.warn(`[AutoSorter][DEBUG] ${FOLDER_CREATE_FAILURE_LIMIT} folder creations failed in a row; pausing creation for ${pause / 1000}s`);
      }
    }
    return null;
  }
}

/**
 * Reports the run's folder-creation failures once (instead of per folder) and stores the
 * full list as `lastFolderCreateFailures` for inspection.
 * @returns {Promise<string>} Short suffix for the run summary ("" when nothing failed).
 */
async function reportFolderCreateFailures(rootPath) {
  const guard = folderCreateGuard;
  if (guard.failures.length === 0 && guard.skippedWhileBlocked === 0) return "";
  await browser.storage.local.set({
    lastFolderCreateFailures: {
      timestamp: Date.now(),
      rootPath,
      disabled: guard.disabled,
      skippedWhileBlocked: guard.skippedWhileBlocked,
      failures: guard.failures.slice(0, 500)
    }
  });
  const examples = guard.failures.slice(0, 8).map((f) => f.path).join(", ");
  const detail =
    `Thunderbird refused to create ${guard.failures.length} folder(s)` +
    (guard.skippedWhileBlocked ? `; ${guard.skippedWhileBlocked} more were skipped while creation was paused` : "") +
    (guard.disabled ? "; folder creation was stopped for the rest of the run" : "") +
    `. Their messages were left where they were. Examples: ${examples}`;
  await reportIssue(guard.disabled ? "Error" : "Warning", rootPath, detail, guard.failures[0] ? guard.failures[0].error : null);
  return ` (${guard.failures.length + guard.skippedWhileBlocked} folders could not be created)`;
}

/**
 * Persists the undo journal, capped to keep `storage.local` writes bounded.
 */
const UNDO_JOURNAL_LIMIT = 30000;

async function saveUndoJournal(targetRootFolder, undoMoves, createdPathsSet, partial, append = false) {
  const undoLimit = UNDO_JOURNAL_LIMIT;
  try {
    // An automatic follow-on run adds to the sequence's journal, so one Undo reverts every run.
    let moves = undoMoves;
    let createdPaths = Array.from(createdPathsSet);
    if (append) {
      const prev = (await browser.storage.local.get({ lastUndoJournal: null })).lastUndoJournal;
      if (prev && prev.accountId === targetRootFolder.accountId && prev.rootPath === targetRootFolder.path) {
        moves = (prev.moves || []).concat(undoMoves);
        createdPaths = Array.from(new Set([...(prev.createdPaths || []), ...createdPaths]));
      }
    }
    if (moves.length === 0) return 0;
    // Each message is moved once per run, so 30,000 entries covers a large inbox in one journal.
    await browser.storage.local.set({
      lastUndoJournal: {
        timestamp: Date.now(),
        accountId: targetRootFolder.accountId,
        rootPath: targetRootFolder.path,
        partial: Boolean(partial),
        moves: moves.slice(0, undoLimit),
        createdPaths
      }
    });
    return Math.min(moves.length, undoLimit);
  } catch (journalErr) {
    await reportIssue("Warning", targetRootFolder.path, "Undo journal was too large to save", journalErr);
    return 0;
  }
}

// ============================================================================
// Pass 2 Topic Selection
// ============================================================================

/**
 * Lower-case tokens of every folder name from the sort root down to `folder`.
 * Topics repeating these ("Amazon" inside Amazon/, "Royal" inside Royalmail/) are dropped.
 * @returns {string[]}
 */
function getPathContextTokens(rootFolder, folder) {
  const tokens = new Set();
  const names = [rootFolder.name || ""];
  if (folder.path.startsWith(rootFolder.path + "/")) {
    names.push(...folder.path.slice(rootFolder.path.length + 1).split("/"));
  } else {
    names.push(folder.name || "");
  }
  for (const name of names) {
    const lower = name.toLowerCase();
    tokens.add(lower.replace(/[^a-z0-9]/g, ""));
    for (const t of lower.split(/[^a-z0-9]+/)) if (t.length >= 2) tokens.add(t);
  }
  tokens.delete("");
  return Array.from(tokens);
}

function isContextWord(word, contextTokens) {
  // "x-plane" inside X-Plane/ is the folder's own name too.
  const bare = word.replace(/[^a-z0-9]/g, "");
  return contextTokens.some((t) => t === word || t === bare || (word.length >= 4 && t.includes(word)) ||
    (bare.length >= 4 && t.includes(bare)));
}

/**
 * Rough word root, so word forms share one topic: "Updates"/"Updating"/"Update" -> "updat",
 * "Delivered"/"Delivery" -> "deliver". Short words are left alone ("News").
 * @param {string} word
 * @returns {string}
 */
function topicStem(word) {
  const lower = word.toLowerCase();
  const m = lower.match(/^(.{4,}?)(ing|ed|es|s|y|e)$/);
  return m ? m[1] : lower;
}

/** Generic "Prefix:" openings that are not a channel or show name. */
const GENERIC_SUBJECT_PREFIXES = new Set([
  "re", "fwd", "fw", "reminder", "webinar", "update", "updates", "important", "important notice", "notice",
  "last chance", "final reminder", "final chance", "action required", "action needed", "new", "live", "now live",
  "breaking", "alert", "correction", "urgent", "info", "news", "newsletter", "today", "tomorrow", "starting soon",
  "just launched", "launching", "invitation", "invite", "save the date", "free", "sale", "offer", "special offer",
  "register today", "register now", "last call", "ending soon", "ends today", "access granted", "welcome", "hi", "hello"
]);

/**
 * The channel or show a subject comes from, when it is written "Channel: title"
 * ("London Real: ...", "Robert F. Kennedy Jr.: ...") or '"Channel" adds 1 new video'.
 * @param {string} subject
 * @returns {string|null}
 */
function extractSubjectChannel(subject) {
  if (!subject) return null;
  const s = subject.replace(/^((re|fwd|fw)\s*:\s*)+/i, "").trim();
  let name = null;
  const quoted = s.match(/^["“]([^"”]{3,60})["”]\s+adds?\s+\d+\s+new\s+videos?/i);
  if (quoted) {
    name = quoted[1].split("|")[0];
  } else {
    const m = s.match(/^([^:|\[\]"“”]{3,40}?)\s*:\s+\S/);
    if (m) name = m[1];
  }
  if (!name) return null;
  name = name.replace(/[^\p{L}\p{N}\s.'&-]/gu, " ").replace(/\s+/g, " ").trim();
  const words = name.split(" ");
  if (name.length < 3 || words.length > 6) return null;
  if (!/^[\p{Lu}\p{N}]/u.test(name)) return null; // a name starts with a capital or digit
  const lower = name.toLowerCase();
  if (GENERIC_SUBJECT_PREFIXES.has(lower) || RUNTIME.stopWords.has(lower) || BUILTIN_TOPIC_STOP_WORDS.has(lower)) return null;
  if (/\d{3,}/.test(name)) return null;
  return name;
}

/**
 * Chooses the subject topics a folder should be split into.
 * @param {Object[]} messages Messages in the folder (already guard-filtered).
 * @param {string[]} contextTokens From `getPathContextTokens`.
 * @returns {{ topic: string, ids: number[] }[]}
 */
function selectSubjectTopics(messages, contextTokens) {
  // A folder whose subjects mostly read "Channel: title" (Rumble) is split by channel first.
  const channelOf = new Map();
  for (const msg of messages) {
    const ch = extractSubjectChannel(msg.subject);
    if (ch && !ch.toLowerCase().split(" ").every((w) => isContextWord(w, contextTokens))) channelOf.set(msg.id, ch);
  }
  if (messages.length > 0 && channelOf.size >= messages.length * SUBJECT_SPLIT_RULES.channelShare) {
    const byKey = new Map();
    for (const [id, ch] of channelOf.entries()) {
      const key = ch.toLowerCase();
      if (!byKey.has(key)) byKey.set(key, { names: new Map(), ids: [] });
      const g = byKey.get(key);
      g.ids.push(id);
      g.names.set(ch, (g.names.get(ch) || 0) + 1);
    }
    const channels = Array.from(byKey.values())
      .filter((g) => g.ids.length >= RUNTIME.minSubjectCount && g.ids.length < messages.length)
      .sort((a, b) => b.ids.length - a.ids.length)
      .slice(0, SUBJECT_SPLIT_RULES.maxChannelsPerFolder);
    if (channels.length >= 2) {
      const selected = channels.map((g) => ({
        topic: Array.from(g.names.entries()).sort((a, b) => b[1] - a[1])[0][0],
        ids: g.ids
      }));
      const claimed = new Set(selected.flatMap((t) => t.ids));
      const rest = messages.filter((m) => !claimed.has(m.id));
      const taken = new Set(selected.map((t) => t.topic.toLowerCase()));
      for (const t of selectWordTopics(rest, contextTokens, messages.length)) {
        if (!taken.has(t.topic.toLowerCase())) selected.push(t);
      }
      return selected;
    }
  }
  return selectWordTopics(messages, contextTokens, messages.length);
}

/**
 * Word and two-word topics for `messages` (word forms of one root counted together).
 * @param {Object[]} messages
 * @param {string[]} contextTokens
 * @param {number} folderTotal Size of the whole folder, for the coverage limits.
 * @returns {{ topic: string, ids: number[] }[]}
 */
function selectWordTopics(messages, contextTokens, folderTotal) {
  const total = folderTotal;
  const topicIds = new Map();
  const topicPosition = new Map(); // summed position in the subject, used to break ties

  for (const msg of messages) {
    const lowerSubject = (msg.subject || "").toLowerCase();
    for (const topic of extractCandidateTopics(msg.subject)) {
      const words = topic.toLowerCase().split(" ");
      if (words.length === 1 && words[0].length < SUBJECT_SPLIT_RULES.minSingleWordLength) continue;
      if (words.some((w) => isContextWord(w, contextTokens))) continue;
      if (!topicIds.has(topic)) topicIds.set(topic, new Set());
      topicIds.get(topic).add(msg.id);
      const pos = lowerSubject.indexOf(words[0]);
      topicPosition.set(topic, (topicPosition.get(topic) || 0) + (pos < 0 ? 999 : pos));
    }
  }

  // Word forms of one root are one topic ("Updates" + "Updating", "Delivered" + "Delivery"),
  // named after the most common form.
  const byStem = new Map();
  for (const topic of topicIds.keys()) {
    const key = topic.split(" ").map(topicStem).join(" ");
    if (!byStem.has(key)) byStem.set(key, []);
    byStem.get(key).push(topic);
  }
  for (const forms of byStem.values()) {
    if (forms.length < 2) continue;
    forms.sort((a, b) => topicIds.get(b).size - topicIds.get(a).size);
    const [keep, ...others] = forms;
    for (const other of others) {
      for (const id of topicIds.get(other)) topicIds.get(keep).add(id);
      topicPosition.set(keep, topicPosition.get(keep) + topicPosition.get(other));
      topicIds.delete(other);
      topicPosition.delete(other);
    }
  }

  const minCount = Math.max(RUNTIME.minSubjectCount, Math.ceil(total * SUBJECT_SPLIT_RULES.minCoverage));
  const maxCount = Math.floor(total * SUBJECT_SPLIT_RULES.maxCoverage);
  const eligible = new Map(
    Array.from(topicIds.entries()).filter(([, ids]) => ids.size >= minCount && ids.size <= maxCount)
  );

  // Prefer a phrase over its own words when the phrase covers most of the word's messages.
  for (const [topic, ids] of Array.from(eligible.entries())) {
    if (topic.includes(" ")) continue;
    const lower = topic.toLowerCase();
    for (const [phrase, phraseIds] of eligible.entries()) {
      if (!phrase.includes(" ")) continue;
      if (phrase.toLowerCase().split(" ").includes(lower) &&
          phraseIds.size >= ids.size * SUBJECT_SPLIT_RULES.phrasePreference) {
        eligible.delete(topic);
        break;
      }
    }
  }

  // Most messages first; on a tie prefer phrases, then the one that appears earlier in subjects.
  const avgPos = (t) => topicPosition.get(t) / topicIds.get(t).size;
  const ranked = Array.from(eligible.entries()).sort(
    (a, b) => b[1].size - a[1].size ||
      (b[0].includes(" ") ? 1 : 0) - (a[0].includes(" ") ? 1 : 0) ||
      avgPos(a[0]) - avgPos(b[0])
  );

  const claimed = new Set();
  const selected = [];
  for (const [topic, ids] of ranked) {
    if (selected.length >= SUBJECT_SPLIT_RULES.maxTopicsPerFolder) break;
    const remaining = Array.from(ids).filter((id) => !claimed.has(id));
    if (remaining.length < minCount) continue;
    remaining.forEach((id) => claimed.add(id));
    selected.push({ topic, ids: remaining });
  }
  return selected;
}

// ============================================================================
// Main Hierarchical Sort Pipeline
// ============================================================================

/** Waits between the test-folder attempts before a live run (3 tries over 30 seconds). */
const PROBE_RETRY_DELAYS_MS = [10000, 20000];

/** What to do when Thunderbird will not create even the test folder. */
const PROBE_FAILURE_ADVICE =
  "Nothing was created or moved. Likely causes: Thunderbird has made many folders since it started " +
  "(updating or reloading the add-on does not restart Thunderbird: quit it with File > Exit and check " +
  "Task Manager that thunderbird.exe has gone), or the folder's files need repair (right-click the folder, " +
  "Properties > Repair Folder). The add-on console (Debugging tab > Inspect) shows Thunderbird's own error.";

/**
 * When the scan just before a refused test folder met out-of-date folder indexes, that is
 * the likely cause: say so first. Returns "" otherwise.
 */
function probeStaleNote(report) {
  const touched = new Set([
    ...(report.outOfDateFolders || []),
    ...(report.repairedFolders || []).map((r) => r.path),
    ...(report.unreadableFolders || []).map((u) => u.path)
  ]).size;
  if (touched === 0) return "";
  return `This scan found ${touched} folder(s) whose index was out of date, ` +
    "which is the most likely cause: Thunderbird was probably busy (compacting folders) or its mail files were " +
    "changed from outside (OneDrive, a backup tool, antivirus). Wait a few minutes or restart Thunderbird, then try again. ";
}

/** Sorts running right now; an automatic follow-on run waits for them. */
let activeSortCount = 0;

/** Pause between automatic follow-on runs. */
const AUTO_CONTINUE_DELAY_MS = 3000;

/**
 * Starts the next run of an automatic sequence once no other sort is running.
 * @param {Object} rootFolder
 * @param {{ runs: number, moved: number, foldersCreated: number, startedAt: number }} loop
 */
function scheduleSortContinuation(rootFolder, loop) {
  setTimeout(async () => {
    if (activeSortCount > 0) {
      scheduleSortContinuation(rootFolder, loop);
      return;
    }
    try {
      await runHierarchicalSort(rootFolder, { loop });
    } catch (err) {
      await reportIssue("Error", rootFolder.path, "Automatic follow-on sort failed", err);
      setStatusBadge(false);
    }
  }, AUTO_CONTINUE_DELAY_MS);
}

/**
 * Ends a sequence of automatic runs: totals go into the run report (`report.sequence`) and
 * one activity-log line says whether everything is sorted or how to carry on.
 * @param {Object} report This (last) run's report, not yet saved.
 * @param {Object} rootFolder
 * @param {{ runs: number, moved: number, foldersCreated: number }} loop Totals before this run.
 * @param {"done"|"paused-session"|"stopped-problems"|"manual"} state
 */
async function finishSortSequence(report, rootFolder, loop, state) {
  const runs = loop.runs + 1;
  const moved = loop.moved + report.counts.moved;
  const created = loop.foldersCreated + report.counts.foldersCreated;
  const left = report.counts.deferredByFolderLimit;
  report.sequence = {
    runs, moved, foldersCreated: created, left, state,
    sessionFolders: sessionFoldersCreated,
    sessionLimit: MAX_NEW_FOLDERS_CEILING,
    startupCatchUp: Boolean(RUNTIME.startupCatchUpSort)
  };
  await saveRunReport(report);
  const totals = `Sorted ${moved} emails in ${runs} run${runs === 1 ? "" : "s"} (${created} new folders)`;
  if (state === "done") {
    await appendActivityLog("Auto-Sort", rootFolder.path, `${totals}. Everything is sorted.`);
  } else if (state === "paused-session") {
    await appendActivityLog("Auto-Sort", rootFolder.path,
      `${totals}. Paused: ${sessionFoldersCreated} new folders made in this Thunderbird session (limit ${MAX_NEW_FOLDERS_CEILING}). ` +
      `${left} emails are left. Restart Thunderbird to continue` +
      (RUNTIME.startupCatchUpSort ? " (Startup Catch-Up will carry on automatically)." : ", then run the sort again."));
  } else if (state === "stopped-problems") {
    await appendActivityLog("Auto-Sort", rootFolder.path,
      `${totals}. Stopped continuing because this run had problems (see Run Report). ${left} emails are left; run the sort again to continue.`);
  }
}

/** New folders created per batch in a live run; each batch is created, then its emails moved. */
const FOLDER_BATCH_SIZE = 50;

/**
 * Groups the planned moves by "brand": the top-level folder (directly under the sort root)
 * each destination sits in. Each group lists its destinations, the new folders it needs and
 * its email count. Sorted by brand path so runs proceed in a predictable order.
 * @param {Map<Object, Object[]>} planned dest node -> messages
 * @returns {Array<{brand: Object, dests: Object[], newNodes: Set<Object>, msgCount: number}>}
 */
function groupPlanByBrand(planned) {
  const groups = new Map();
  for (const [dest, msgs] of planned.entries()) {
    let brand = dest;
    while (brand.parent && brand.parent.depth >= 1) brand = brand.parent;
    if (!groups.has(brand)) groups.set(brand, { brand, dests: [], newNodes: new Set(), msgCount: 0 });
    const g = groups.get(brand);
    g.dests.push(dest);
    g.msgCount += msgs.length;
    for (let n = dest; n && !n.folder; n = n.parent) g.newNodes.add(n);
  }
  return Array.from(groups.values()).sort((a, b) => a.brand.path.localeCompare(b.brand.path));
}

/**
 * Picks whole brand groups until `limit` new folders are used. Groups that need no new folders
 * are always taken; a single group bigger than the limit is taken on its own, unless
 * `allowOversizedFirst` is false (the session's folder budget is nearly used up).
 * @returns {Array} the selected groups, in input order
 */
function selectBrandGroups(groups, limit, { allowOversizedFirst = true } = {}) {
  let used = 0;
  const picked = [];
  for (const g of groups) {
    const need = g.newNodes.size;
    if (need === 0 || used + need <= limit || (allowOversizedFirst && used === 0 && limit > 0)) {
      picked.push(g);
      used += need;
    }
  }
  return picked;
}

/** How many live runs `selectBrandGroups` needs to work through every group. */
function countRunsNeeded(groups, limit) {
  let remaining = groups.filter((g) => g.newNodes.size > 0);
  if (!limit || remaining.length === 0) return 1;
  let runs = 0;
  while (remaining.length > 0) {
    const picked = new Set(selectBrandGroups(remaining, limit));
    remaining = remaining.filter((g) => !picked.has(g));
    runs++;
  }
  return runs;
}

/**
 * Splits brand groups into batches of about `size` new folders (whole brands only).
 * @returns {Array<Array>} batches of groups
 */
function buildFolderBatches(groups, size) {
  const batches = [];
  let current = [];
  let count = 0;
  for (const g of groups) {
    current.push(g);
    count += g.newNodes.size;
    if (count >= size) {
      batches.push(current);
      current = [];
      count = 0;
    }
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

/**
 * Creates the structured report saved as `lastRunReport` and shown on the dashboard.
 * @returns {Object}
 */
/** Activity-log note for folders repaired automatically and folders whose mail Thunderbird would not list. */
function unreadableNote(report) {
  const repaired = (report.repairedFolders || []).filter((r) => r.ok).length;
  const repairedNote = repaired > 0 ? ` (repaired ${repaired} folder index(es) automatically)` : "";
  const list = report.unreadableFolders || [];
  if (list.length === 0) return repairedNote;
  const mail = list.reduce((n, f) => n + (f.count || 0), 0);
  return repairedNote + ` (Thunderbird could not read ${list.length} folder(s)${mail ? ` holding ${mail} emails` : ""}` +
    `${canRepairFolders() ? " even after an automatic repair" : ""}; they were left out: see Run Report)`;
}

function newRunReport(rootFolder, isDryRun) {
  return {
    timestamp: Date.now(),
    finishedAt: null,
    rootPath: rootFolder.path,
    mode: isDryRun ? "dry-run" : "live",
    status: "running",
    autoRepair: canRepairFolders(),
    repairedFolders: [],
    unreadableFolders: [],
    outOfDateFolders: [],
    stage: "",
    error: null,
    durationsMs: {},
    counts: {
      foldersScanned: 0,
      messagesScanned: 0,
      guardSkipped: 0,
      deferredByCap: 0,
      deferredByFolderLimit: 0,
      deferredBrands: 0,
      deferredFolders: 0,
      notReached: 0,
      notReachedFolders: 0,
      analysed: 0,
      unchanged: 0,
      plannedMoves: 0,
      plannedByStage: {},
      newFoldersPlanned: 0,
      foldersCreated: 0,
      folderCreateFailures: 0,
      fallbackMessages: 0,
      leftInPlace: 0,
      moved: 0,
      moveFailed: 0,
      undoEntries: 0
    },
    checks: [],
    warnings: [],
    newFolders: [],
    createFailures: []
  };
}

async function saveRunReport(report) {
  report.finishedAt = Date.now();
  try {
    await browser.storage.local.set({ lastRunReport: report });
  } catch (err) {
    console.warn("[AutoSorter][DEBUG] Could not save run report", err);
  }
}

/** Folder names that commonly upset a local (mbox) mail store: non-ASCII, very long, odd punctuation. */
function describeRiskyFolderName(name) {
  if (/[^\x20-\x7e]/.test(name)) return "non-ASCII characters";
  if (name.length > 40) return "longer than 40 characters";
  // An apostrophe inside a word ("Kyla's", "O'Brien") is fine; a stray quote mark is not.
  if (/[()’&,;%#]/.test(name) || /(?<![A-Za-z])'|'(?![A-Za-z])/.test(name)) return "punctuation";
  return null;
}

/**
 * Executes the hierarchical sort (or Dry-Run preview) starting at `targetRootFolder`.
 *
 * The run is split into phases so nothing is moved until the whole plan is known and
 * every folder it needs exists:
 *   1. Scan    – list folders and messages (read-only).
 *   2. Plan    – decide every message's FINAL folder in memory (Pass 1 sender, Pass 2
 *                subject topic, Pass 3 year). Dry-Run stops here and stores the plan.
 *   3. Check   – create and delete a test folder; if Thunderbird refuses, stop (nothing moved).
 *   4. Create  – in batches of whole top-level folders (about 50 new folders each), up to
 *                "Max New Folders Per Run" (at most 400 per Thunderbird session); the remaining
 *                top-level folders wait for the next run, which starts automatically when
 *                "Continue automatically" is on. Folders are created parents first. If creation breaks down completely,
 *                the unfinished batch's empty folders are removed and the run stops; earlier
 *                batches stay sorted. A folder that alone fails sends its messages to the
 *                nearest existing ancestor instead.
 *   5. Move    – after each batch's folders exist, its messages are moved once, straight to
 *                their final folder.
 *   6. Report  – undo journal, `lastRunReport`, activity log.
 *
 * @param {Object} targetRootFolder
 * @param {{ dryRun?: boolean, loop?: Object }} [options={}] `dryRun` only from the menu's
 *   "Preview (Dry-Run)…"; every other caller (new mail, Startup Catch-Up, Apply) runs live.
 * @returns {Promise<void>}
 */
async function runHierarchicalSort(targetRootFolder, options = {}) {
  const isDryRun = options.dryRun === true;
  // A folder without its id (stored in a plan) is looked up again: Thunderbird 161 will not
  // create sub-folders in a folder passed the old way.
  const resolvedRoot = await withFolderId(targetRootFolder);
  if (!resolvedRoot) {
    await reportIssue("Error", targetRootFolder.path || "Sort", "Cannot sort: the folder no longer exists");
    return;
  }
  targetRootFolder = resolvedRoot;
  const report = newRunReport(targetRootFolder, isDryRun);
  let currentStage = `Scanning ${targetRootFolder.path}`;
  let phaseStart = Date.now();
  function endPhase(name) {
    report.durationsMs[name] = Date.now() - phaseStart;
    phaseStart = Date.now();
  }
  setStatusBadge(true, `Scanning ${targetRootFolder.name}...`);

  resetFolderCreateGuard();
  activeSortCount++;
  const loop = options.loop
    ? { ...options.loop }
    : { runs: 0, moved: 0, foldersCreated: 0, startedAt: Date.now() };
  const appendUndo = Boolean(options.loop);
  const undoMoves = [];
  const createdPathsSet = new Set();

  try {
    // ------------------------------------------------------------------------
    // PHASE 1: Scan (read-only)
    // ------------------------------------------------------------------------
    currentStage = `Collecting folder subtree of ${targetRootFolder.path}`;
    const subtreeFolders = await collectSafeSubtree(targetRootFolder);
    report.counts.foldersScanned = subtreeFolders.length;

    // Existing brand folders are matched only among the root's DIRECT children, so a
    // nested topic folder (e.g. Lore/Openai/Google) never captures a whole brand.
    const existingFolderBySkel = new Map();
    for (const f of subtreeFolders) {
      if (getRelativeDepth(targetRootFolder, f) !== 1) continue;
      const skel = getDomainSkeleton(f.name);
      if (skel && !existingFolderBySkel.has(skel)) existingFolderBySkel.set(skel, f);
      // A folder made before 3.6.14 for a two-letter name ("Ee.co.uk") keeps its mail as "EE".
      const shortName = f.name.match(/^([a-z0-9]{2})\.[a-z]{2,}(\.[a-z]{2,})?$/i);
      if (shortName && !existingFolderBySkel.has(shortName[1].toLowerCase())) {
        existingFolderBySkel.set(shortName[1].toLowerCase(), f);
      }
    }

    // Thunderbird lists nothing from a folder whose index (.msf) is out of date
    // ("NS_MSG_ERROR_FOLDER_SUMMARY_OUT_OF_DATE") although it still holds mail: such a
    // folder is repaired automatically and read again; if that fails it is reported.
    // When many folders are out of date at once, the sort stops before planning.
    currentStage = `Listing messages in ${targetRootFolder.path} and its sub-folders`;
    const scan = await readFoldersWithRepair(subtreeFolders, {
      onProgress(i, total, phase) {
        if (i % 10 !== 0) return;
        setStatusBadge(true, phase === "read"
          ? `Scanning folder ${i + 1}/${total}...`
          : `Repairing folder index ${i + 1}/${total}...`);
      }
    });
    report.outOfDateFolders = scan.outOfDatePaths;
    report.counts.outOfDateFolders = scan.outOfDatePaths.length;
    if (scan.tooManyOutOfDate) {
      const advice = massStaleAdvice(scan.tooManyOutOfDate.length);
      report.status = "aborted";
      report.stage = "Scan: reading the folders";
      report.error = advice;
      report.massOutOfDate = true;
      endPhase("scan");
      await saveRunReport(report);
      await reportIssue("Error", targetRootFolder.path, `${isDryRun ? "Preview" : "Sort"} stopped before planning: ${advice}`);
      if (isDryRun) await openExtensionTab("dashboard.html");
      return;
    }
    const rawMessages = [];
    for (const r of scan.results) rawMessages.push(...r.messages);
    report.repairedFolders.push(...scan.repairedFolders);
    report.unreadableFolders.push(...scan.unreadableFolders);
    report.counts.messagesScanned = rawMessages.length;
    report.counts.unreadableFolders = report.unreadableFolders.length;
    report.counts.repairedFolders = report.repairedFolders.filter((r) => r.ok).length;

    const eligibleMessages = [];
    for (const msg of rawMessages) {
      if (passesActiveMailGuards(msg)) eligibleMessages.push(msg);
      else report.counts.guardSkipped++;
    }
    let allMessages = eligibleMessages;
    if (RUNTIME.maxMessagesPerRun > 0 && eligibleMessages.length > RUNTIME.maxMessagesPerRun) {
      allMessages = eligibleMessages.slice(0, RUNTIME.maxMessagesPerRun);
      report.counts.deferredByCap = eligibleMessages.length - allMessages.length;
    }
    report.counts.analysed = allMessages.length;
    endPhase("scan");

    // ------------------------------------------------------------------------
    // PHASE 2: Plan (in memory, no Thunderbird changes)
    // ------------------------------------------------------------------------
    currentStage = `Planning (${allMessages.length} messages)`;
    setStatusBadge(true, `Planning ${allMessages.length} emails...`);
    await yieldToEventLoop();

    // Folder tree model: one node per existing folder, plus planned new folders.
    const nodes = new Map();
    const keyOf = (path) => path.toLowerCase();
    const childrenByName = new Map(); // parent node -> Map(folderNameKey -> child node)
    function registerChild(node) {
      if (!node.parent) return;
      if (!childrenByName.has(node.parent)) childrenByName.set(node.parent, new Map());
      const byName = childrenByName.get(node.parent);
      const nameKey = folderNameKey(node.name);
      if (nameKey && !byName.has(nameKey)) byName.set(nameKey, node);
    }
    const rootNode = { path: targetRootFolder.path, name: targetRootFolder.name, parent: null, folder: targetRootFolder, depth: 0, isNew: false, stage: null };
    nodes.set(keyOf(rootNode.path), rootNode);
    for (const f of subtreeFolders.slice().sort((a, b) => a.path.length - b.path.length)) {
      if (f.path === targetRootFolder.path) continue;
      const parent = nodes.get(keyOf(f.path.slice(0, f.path.lastIndexOf("/"))));
      if (!parent) continue;
      const node = { path: f.path, name: f.name, parent, folder: f, depth: parent.depth + 1, isNew: false, stage: null };
      nodes.set(keyOf(f.path), node);
      registerChild(node);
    }

    function childNode(parent, rawName, stage) {
      if (!parent || parent.depth >= RUNTIME.maxFolderDepth) return null;
      const safeName = sanitizeFolderSegment(rawName);
      if (!safeName) return null; // nothing usable left (e.g. only emoji): leave mail where it is
      const lower = safeName.toLowerCase();
      if (RUNTIME.protectedFolderNames.has(lower) || BUILTIN_PROTECTED_NAMES.has(lower) || lower === "inbox") return null;
      // Reuse a sibling whose name differs only in case/spacing/punctuation/plural.
      const sibling = childrenByName.get(parent)?.get(folderNameKey(safeName));
      if (sibling) return sibling;
      const path = `${parent.path}/${safeName}`;
      let node = nodes.get(keyOf(path));
      if (!node) {
        node = { path, name: safeName, parent, folder: null, depth: parent.depth + 1, isNew: true, stage };
        nodes.set(keyOf(path), node);
        registerChild(node);
      }
      return node;
    }
    function isAncestor(a, b) {
      for (let n = b.parent; n; n = n.parent) if (n === a) return true;
      return false;
    }

    const originOf = new Map();
    const locOf = new Map();
    const stageOf = new Map();
    const msgById = new Map();
    for (const msg of allMessages) {
      const origin = nodes.get(keyOf(msg.folder.path));
      if (!origin) continue;
      originOf.set(msg.id, origin);
      locOf.set(msg.id, origin);
      msgById.set(msg.id, msg);
    }
    function assign(msg, node, stage) {
      const origin = originOf.get(msg.id);
      if (!origin || !node) return;
      if (origin === node || isAncestor(node, origin)) {
        locOf.set(msg.id, origin); // already filed there (or deeper): leave it alone
        stageOf.delete(msg.id);
        return;
      }
      locOf.set(msg.id, node);
      stageOf.set(msg.id, stage);
    }
    function indexByLocation() {
      const idx = new Map();
      for (const [id, node] of locOf.entries()) {
        if (!idx.has(node)) idx.set(node, []);
        idx.get(node).push(msgById.get(id));
      }
      return idx;
    }

    // ---- Pass 1A: canonical domain, custom alias & relay entity grouping ----
    currentStage = `Building identity graph (${allMessages.length} messages)`;
    const identityGraph = buildIdentityGraph(allMessages, existingFolderBySkel);
    const newBrandSkels = new Map();
    const domainBuckets = new Map();

    for (let idx = 0; idx < allMessages.length; idx++) {
      if (idx > 0 && idx % 1000 === 0) {
        setStatusBadge(true, `Grouping ${idx}/${allMessages.length} emails...`);
        await yieldToEventLoop();
      }
      const msg = allMessages[idx];
      if (!originOf.has(msg.id)) continue;
      const parsed = parseAuthorAddress(msg.author || "");
      if (!parsed) continue;

      const identity = resolveMessageIdentity(msg, parsed, existingFolderBySkel, identityGraph);
      if (!identity) continue;
      const skel = getDomainSkeleton(identity.brand);
      if (!skel) continue;

      let bucketKey = null;
      let existingFolder = null;
      let resolvedName = identity.brand;
      const relaySkel = isPlatformRelay(parsed.fullDomain) ? getDomainSkeleton(parsed.brand) : null;
      const related = (otherSkel, otherFromDisplay) =>
        relatedIdentity(skel, Boolean(identity.fromDisplay), otherSkel, Boolean(otherFromDisplay), relaySkel);

      for (const [exSkel, folderObj] of existingFolderBySkel.entries()) {
        if (related(exSkel, false)) {
          bucketKey = `existing:${folderObj.path}`;
          existingFolder = folderObj;
          resolvedName = folderObj.name;
          break;
        }
      }
      if (!bucketKey) {
        for (const [newSkel, entry] of newBrandSkels.entries()) {
          if (related(newSkel, entry.fromDisplay)) {
            bucketKey = entry.key;
            resolvedName = entry.name;
            if (identity.brand.length < entry.name.length) {
              entry.name = identity.brand;
              resolvedName = identity.brand;
            }
            break;
          }
        }
      }
      if (!bucketKey) {
        bucketKey = `new:${identity.brand.toLowerCase()}`;
        newBrandSkels.set(skel, { name: identity.brand, key: bucketKey, fromDisplay: Boolean(identity.fromDisplay) });
      }

      if (!domainBuckets.has(bucketKey)) {
        domainBuckets.set(bucketKey, { existingFolder, brandName: resolvedName, items: [], nonRelayDomains: new Set(), isAlias: identity.isAlias });
      } else if (!existingFolder && resolvedName.length < domainBuckets.get(bucketKey).brandName.length) {
        domainBuckets.get(bucketKey).brandName = resolvedName;
      }
      const bucketObj = domainBuckets.get(bucketKey);
      bucketObj.items.push({ msg, localPart: identity.localPart, localFromDisplay: Boolean(identity.isAlias || identity.localFromDisplay) });
      if (identity.isAlias) bucketObj.isAlias = true;
      // Filter Exporter: a personal mailbox is matched by its full address, never "@gmail.com".
      if (parsed.isFreemail) bucketObj.nonRelayDomains.add(parsed.address);
      else if (!isPlatformRelay(parsed.fullDomain)) bucketObj.nonRelayDomains.add(parsed.fullDomain);
    }

    // Non-relay domain candidates for the dashboard Filter Exporter
    const filterByBrand = new Map();
    for (const bucket of domainBuckets.values()) {
      if (bucket.nonRelayDomains.size === 0) continue;
      const key = folderNameKey(bucket.brandName);
      const prev = filterByBrand.get(key);
      if (prev) {
        for (const d of bucket.nonRelayDomains) prev.domainSet.add(d);
        prev.count += bucket.items.length;
        prev.isAlias = prev.isAlias || bucket.isAlias;
        continue;
      }
      filterByBrand.set(key, {
        brand: bucket.brandName,
        domainSet: new Set(bucket.nonRelayDomains),
        count: bucket.items.length,
        isAlias: bucket.isAlias,
        sampleSubjects: bucket.items.slice(0, 3).map((it) => it.msg.subject || "")
      });
    }
    const filterCandidates = Array.from(filterByBrand.values()).map(({ domainSet, ...rest }) => ({
      ...rest,
      domains: Array.from(domainSet).sort()
    }));

    // ---- Pass 1B: local-part / relay sender sub-clustering ----
    const pass1Nodes = new Set();
    const minNewBrand = Math.max(RUNTIME.minDomainCount, RUNTIME.minNewFolderCount);
    const minNewSender = Math.max(RUNTIME.minLocalPartCount, RUNTIME.minNewFolderCount);
    const bucketNodes = [];
    const brandNodeByKey = new Map(); // top-level brand folder by name key, for "mozilla.com/firefox@" -> Firefox
    for (const bucket of domainBuckets.values()) {
      if (!bucket.existingFolder && bucket.items.length < minNewBrand) continue;
      const domainNode = bucket.existingFolder
        ? nodes.get(keyOf(bucket.existingFolder.path))
        : childNode(rootNode, bucket.brandName, "Pass 1 (Domain)");
      if (!domainNode) continue;
      bucketNodes.push([bucket, domainNode]);
      if (domainNode.parent === rootNode) {
        const k = folderNameKey(domainNode.name);
        if (k && !brandNodeByKey.has(k)) brandNodeByKey.set(k, domainNode);
      }
    }
    for (const [bucket, domainNode] of bucketNodes) {
      pass1Nodes.add(domainNode);

      if (!RUNTIME.enableLocalPartSplit || domainNode.depth >= RUNTIME.maxFolderDepth) {
        for (const { msg } of bucket.items) assign(msg, domainNode, "Pass 1 (Domain)");
        continue;
      }

      const localGroups = new Map();
      const ungrouped = [];
      for (const { msg, localPart, localFromDisplay } of bucket.items) {
        if (!localPart) { ungrouped.push(msg); continue; }
        let name = localPart;
        if (!localFromDisplay) {
          // Keep a sender folder that already exists under its old name ("Noreply-Photos").
          const existingRaw = childrenByName.get(domainNode)?.get(folderNameKey(sanitizeFolderSegment(localPart)));
          if (!(existingRaw && !existingRaw.isNew)) name = cleanSenderName(localPart, domainNode.name);
        }
        if (!name) { ungrouped.push(msg); continue; }
        if (!localGroups.has(name)) localGroups.set(name, []);
        localGroups.get(name).push(msg);
      }
      const domainKey = folderNameKey(domainNode.name);
      for (const [localName, localMsgs] of Array.from(localGroups.entries())) {
        const localKey = folderNameKey(sanitizeFolderSegment(localName));
        const existingLocal = childrenByName.get(domainNode)?.get(localKey);
        if (existingLocal && !existingLocal.isNew) continue;
        if (!localKey || localKey === domainKey || getDomainSkeleton(localName) === getDomainSkeleton(domainNode.name)) {
          // "autodesk@autodesk.com": the brand's own address, no "Autodesk/Autodesk" folder
          localGroups.delete(localName);
          ungrouped.push(...localMsgs);
          continue;
        }
        const otherBrand = brandNodeByKey.get(localKey);
        if (otherBrand && otherBrand !== domainNode) {
          // "firefox@mozilla.com" while a Firefox folder exists: file it there
          localGroups.delete(localName);
          for (const msg of localMsgs) assign(msg, otherBrand, "Pass 1 (Domain)");
        }
      }
      // A new brand folder left with too few emails once others moved on (Mozilla's mail
      // went to Firefox) is not created: its remaining mail stays where it is.
      let remainingAll = ungrouped.length;
      for (const localMsgs of localGroups.values()) remainingAll += localMsgs.length;
      if (!bucket.existingFolder && domainNode.isNew && remainingAll < minNewBrand) continue;

      // Split by sender only when it separates something: at least two senders with
      // enough mail each, in a brand folder big enough to need it.
      let remaining = ungrouped.length;
      let qualifying = 0;
      for (const localMsgs of localGroups.values()) {
        remaining += localMsgs.length;
        if (localMsgs.length >= minNewSender) qualifying++;
      }
      const splitBySender = qualifying >= 2 && remaining >= MIN_SENDER_SPLIT_TOTAL;
      for (const [localName, localMsgs] of localGroups.entries()) {
        const existingLocal = childrenByName.get(domainNode)?.get(folderNameKey(sanitizeFolderSegment(localName)));
        const wantsFolder = (existingLocal && !existingLocal.isNew) ||
          (splitBySender && localMsgs.length >= minNewSender);
        const localNode = wantsFolder ? childNode(domainNode, localName, "Pass 1 (Sender)") : null;
        if (!localNode) { ungrouped.push(...localMsgs); continue; }
        pass1Nodes.add(localNode);
        for (const msg of localMsgs) assign(msg, localNode, "Pass 1 (Sender)");
      }
      for (const msg of ungrouped) assign(msg, domainNode, "Pass 1 (Domain)");
    }

    // ---- Pass 2: subject topics inside Pass 1 sender folders (never the root, never re-split) ----
    const pass2Nodes = new Set();
    if (RUNTIME.enableSubjectSplit) {
      const minFolderSize = RUNTIME.minSubjectCount * SUBJECT_SPLIT_RULES.minFolderSizeFactor;
      const byLoc = indexByLocation();
      for (const node of pass1Nodes) {
        if (node === rootNode || node.depth >= RUNTIME.maxFolderDepth) continue;
        let folderMessages = byLoc.get(node) || [];
        if (folderMessages.length < minFolderSize) continue;
        if (folderMessages.length > 2500) folderMessages = folderMessages.slice(0, 2500);
        currentStage = `Planning subject topics for ${node.path}`;
        const contextTokens = [...getPathContextTokens(targetRootFolder, node), ...identityGraph.ownerTokens];
        for (const { topic, ids } of selectSubjectTopics(folderMessages, contextTokens)) {
          const topicNode = childNode(node, topic, "Pass 2 (Subject)");
          if (!topicNode) continue;
          pass2Nodes.add(topicNode);
          for (const id of ids) assign(msgById.get(id), topicNode, "Pass 2 (Subject)");
        }
      }
    }

    // ---- Pass 3: year split for high-volume folders ----
    if (RUNTIME.yearSplitThreshold > 0) {
      const byLoc = indexByLocation();
      for (const node of [...pass1Nodes, ...pass2Nodes]) {
        if (node === rootNode || node.depth >= RUNTIME.maxFolderDepth || /^(19|20)\d{2}$/.test(node.name)) continue;
        const folderMessages = byLoc.get(node) || [];
        if (folderMessages.length < RUNTIME.yearSplitThreshold) continue;
        const byYear = new Map();
        for (const m of folderMessages) {
          if (!m.date) continue;
          const yr = String(new Date(m.date).getFullYear());
          if (!byYear.has(yr)) byYear.set(yr, []);
          byYear.get(yr).push(m);
        }
        if (byYear.size <= 1) continue;
        for (const [yr, yrMsgs] of byYear.entries()) {
          const yrNode = childNode(node, yr, "Pass 3 (Year)");
          if (!yrNode) continue;
          for (const m of yrMsgs) assign(m, yrNode, "Pass 3 (Year)");
        }
      }
    }

    // ---- Final plan: one move per message, straight to its final folder ----
    const planned = new Map(); // dest node -> msgs
    for (const [id, dest] of locOf.entries()) {
      if (dest === originOf.get(id)) { report.counts.unchanged++; continue; }
      if (!planned.has(dest)) planned.set(dest, []);
      planned.get(dest).push(msgById.get(id));
    }

    // ---- Max New Folders Per Run: take whole brands (top-level folders) until the budget is used ----
    // Thunderbird can stop creating folders after a few hundred in one session, so a large
    // first sort is spread over several runs. Folders that already exist cost nothing.
    const folderLimit = RUNTIME.maxNewFoldersPerRun;
    // A live run also stays within what is left of the session's 400-folder budget.
    const sessionLeft = Math.max(0, MAX_NEW_FOLDERS_CEILING - sessionFoldersCreated);
    const runLimit = isDryRun ? folderLimit : Math.min(folderLimit, sessionLeft);
    const brandGroups = groupPlanByBrand(planned);
    const selectedGroups = selectBrandGroups(brandGroups, runLimit, {
      allowOversizedFirst: isDryRun || sessionLeft >= folderLimit
    });
    const deferredGroups = brandGroups.filter((g) => !selectedGroups.includes(g));
    if (deferredGroups.length > 0) {
      const deferredMsgs = deferredGroups.reduce((n, g) => n + g.msgCount, 0);
      const deferredFolders = deferredGroups.reduce((n, g) => n + g.newNodes.size, 0);
      if (isDryRun) {
        const runs = countRunsNeeded(brandGroups, folderLimit);
        report.warnings.push(`This plan needs ${brandGroups.reduce((n, g) => n + g.newNodes.size, 0)} new folders. ` +
          `With "Max New Folders Per Run" at ${folderLimit}, a live sort will take about ${runs} runs: each run sorts whole ` +
          `top-level folders until it reaches ${folderLimit} new folders, and the next run carries on from there.`);
      } else {
        for (const g of deferredGroups) for (const dest of g.dests) planned.delete(dest);
        report.counts.deferredByFolderLimit = deferredMsgs;
        report.counts.deferredBrands = deferredGroups.length;
        report.counts.deferredFolders = deferredFolders;
      }
    }

    for (const [dest, msgs] of planned.entries()) {
      for (const m of msgs) {
        const st = stageOf.get(m.id) || "Pass 1 (Domain)";
        report.counts.plannedByStage[st] = (report.counts.plannedByStage[st] || 0) + 1;
        report.counts.plannedMoves++;
      }
    }

    const neededNew = new Set();
    for (const dest of planned.keys()) {
      for (let n = dest; n && !n.folder; n = n.parent) neededNew.add(n);
    }
    const toCreate = Array.from(neededNew).sort((a, b) => a.depth - b.depth || a.path.localeCompare(b.path));
    report.counts.newFoldersPlanned = toCreate.length;
    report.newFolders = toCreate.slice(0, 300).map((n) => n.path);

    // Pre-run sanity warnings
    const topLevelNew = toCreate.filter((n) => n.depth === 1).length;
    const risky = toCreate.map((n) => [n.path, describeRiskyFolderName(n.name)]).filter(([, why]) => why);
    if (risky.length > 0) {
      report.warnings.push(`${risky.length} planned folder name(s) may be rejected by the local mail store, e.g. ` +
        risky.slice(0, 5).map(([p, why]) => `"${p}" (${why})`).join(", "));
    }
    const planningWarningCount = report.warnings.length;
    endPhase("plan");

    const entries = Array.from(planned.entries())
      .sort((a, b) => a[0].path.localeCompare(b[0].path))
      .map(([dest, msgs]) => ({
        stage: stageOf.get(msgs[0].id) || "Pass 1 (Domain)",
        destPath: dest.path,
        isNewFolder: !dest.folder,
        count: msgs.length,
        sampleSubjects: msgs.slice(0, 3).map((m) => m.subject || "(No Subject)")
      }));

    await browser.storage.local.set({
      lastFilterCandidates: { timestamp: Date.now(), rootPath: targetRootFolder.path, items: filterCandidates }
    });

    if (isDryRun) {
      report.status = "completed";
      report.checks.push({ name: "Folder-creation test", ok: true, detail: "Not run in Dry-Run (it runs at the start of every live run)." });
      await browser.storage.local.set({
        lastDryRunPlan: {
          kind: "sort",
          timestamp: Date.now(),
          rootPath: targetRootFolder.path,
          rootFolder: { accountId: targetRootFolder.accountId, path: targetRootFolder.path, name: targetRootFolder.name, type: targetRootFolder.type },
          scannedCount: rawMessages.length,
          skippedGuardCount: report.counts.guardSkipped,
          deferredCapCount: report.counts.deferredByCap,
          newFolderCount: toCreate.length,
          runsNeeded: deferredGroups.length > 0 ? countRunsNeeded(brandGroups, folderLimit) : 1,
          entries
        }
      });
      await saveRunReport(report);
      await appendActivityLog(
        "Dry-Run",
        targetRootFolder.path,
        `Planned ${report.counts.plannedMoves} moves into ${entries.length} folders (${toCreate.length} new)` +
        (report.counts.deferredByCap > 0 ? ` (${report.counts.deferredByCap} deferred by Max Messages Per Run cap)` : "") +
        ` (${report.counts.guardSkipped} skipped by guards)` +
        unreadableNote(report) +
        (report.warnings.length ? ` — ${report.warnings.length} warning(s), see Run Report` : "")
      );
      await openExtensionTab("dashboard.html");
      return;
    }

    if (report.counts.plannedMoves === 0) {
      report.status = "completed";
      if (report.counts.deferredByFolderLimit > 0) {
        // Everything left needs new folders, and this session's folder budget is used up.
        await finishSortSequence(report, targetRootFolder, loop, "paused-session");
        return;
      }
      if (loop.runs > 0) {
        await finishSortSequence(report, targetRootFolder, loop, "done");
        return;
      }
      await saveRunReport(report);
      await appendActivityLog("Auto-Sort", targetRootFolder.path, "Nothing to move: every message is already filed");
      return;
    }

    // ------------------------------------------------------------------------
    // PHASE 3: Pre-flight folder-creation check (nothing moved yet)
    // ------------------------------------------------------------------------
    if (toCreate.length > 0) {
      currentStage = `Pre-flight: test folder under ${targetRootFolder.path}`;
      setStatusBadge(true, "Checking Thunderbird can create folders...");
      // Thunderbird can be busy for a while after it starts (downloading POP3 mail,
      // compacting), which is when Startup Catch-Up runs: try a few times before giving up.
      let probe = null;
      const probeErrors = [];
      for (let attempt = 0; attempt < PROBE_RETRY_DELAYS_MS.length + 1 && !probe; attempt++) {
        if (attempt > 0) {
          const waitMs = PROBE_RETRY_DELAYS_MS[attempt - 1];
          setStatusBadge(true, `Thunderbird refused a test folder; trying again in ${Math.round(waitMs / 1000)}s...`);
          await new Promise((resolve) => setTimeout(resolve, waitMs));
        }
        try {
          probe = await browser.folders.create(folderId(targetRootFolder), `AutoSorter-Check-${Date.now()}`);
        } catch (probeErr) {
          probeErrors.push(probeErr);
          console.error(`[AutoSorter][DEBUG] Test folder attempt ${attempt + 1} under ${targetRootFolder.path} failed:`, probeErr);
        }
      }
      if (!probe) {
        const lastErr = probeErrors[probeErrors.length - 1];
        const detail = lastErr && lastErr.message ? lastErr.message : String(lastErr);
        let childCount = null;
        try {
          childCount = (await browser.folders.getSubFolders(folderId(targetRootFolder), false)).length;
        } catch (_) {
          // only for the report
        }
        report.checks.push({
          name: "Folder-creation test",
          ok: false,
          detail: `Thunderbird refused to create a test folder under ${targetRootFolder.path} ` +
            `${probeErrors.length} times over ${Math.round(PROBE_RETRY_DELAYS_MS.reduce((a, b) => a + b, 0) / 1000)} seconds: ${detail}` +
            (childCount !== null ? ` (${targetRootFolder.path} has ${childCount} sub-folders now)` : "")
        });
        const staleNote = probeStaleNote(report);
        report.status = "aborted";
        report.stage = currentStage;
        report.error = `${detail}. ${staleNote}${PROBE_FAILURE_ADVICE}`;
        report.probeFailed = true;
        endPhase("check");
        await saveRunReport(report);
        await reportIssue(
          "Error",
          targetRootFolder.path,
          `Sort stopped before moving anything: Thunderbird refused to create a test folder (${probeErrors.length} tries). ${staleNote}${PROBE_FAILURE_ADVICE}`,
          lastErr
        );
        return;
      }
      try {
        await browser.folders.delete(folderId(probe));
        report.checks.push({ name: "Folder-creation test", ok: true, detail: `Created and removed ${probe.path}` });
      } catch (delErr) {
        report.checks.push({ name: "Folder-creation test", ok: true, detail: `Created ${probe.path}` });
        report.warnings.push(`The test folder "${probe.path}" could not be removed automatically; please delete it.`);
      }
      endPhase("check");
    }

    // ------------------------------------------------------------------------
    // PHASE 4+5: Create folders and move messages, a batch of brands at a time
    // ------------------------------------------------------------------------
    // Each batch's folders are created and its emails moved before the next batch starts,
    // so if Thunderbird stops creating folders part-way, earlier batches stay sorted and
    // undoable; only the unfinished batch's empty folders are removed.
    const batches = buildFolderBatches(selectedGroups.filter((g) => g.dests.some((d) => planned.has(d))), FOLDER_BATCH_SIZE);
    const totalMoves = report.counts.plannedMoves;
    const usedTargets = new Set();
    const createdNodePaths = []; // planned paths of the folders this run created
    let doneMoves = 0;
    let stoppedAtBatch = -1;
    let removedEmpty = 0;

    for (let bi = 0; bi < batches.length; bi++) {
      const batch = batches[bi];
      const batchCreate = Array.from(new Set(batch.flatMap((g) => Array.from(g.newNodes))))
        .sort((a, b) => a.depth - b.depth || a.path.localeCompare(b.path));
      const batchLabel = batches.length > 1 ? ` (batch ${bi + 1}/${batches.length})` : "";

      // ---- Create this batch's folders, parents first ----
      phaseStart = Date.now();
      for (let i = 0; i < batchCreate.length; i++) {
        const node = batchCreate[i];
        if (folderCreateGuard.disabled) break;
        // Wait out a cool-down rather than skipping folders: either Thunderbird recovers,
        // or the guard gives up and this batch is rolled back cleanly.
        const waitMs = folderCreateGuard.blockedUntil - Date.now();
        if (waitMs > 0) {
          setStatusBadge(true, `Thunderbird refused folders; retrying in ${Math.ceil(waitMs / 1000)}s...`);
          await new Promise((resolve) => setTimeout(resolve, waitMs));
        }
        if (i % 10 === 0) setStatusBadge(true, `Creating folders ${report.counts.foldersCreated + 1}/${toCreate.length}...`);
        currentStage = `Creating folder ${node.path}${batchLabel}`;
        if (!node.parent.folder) { node.failed = true; continue; }
        const created = await tryGetOrCreateChildFolder(node.parent.folder, node.name, false, createdPathsSet);
        if (created) {
          node.folder = created;
          createdNodePaths.push(node.path);
          report.counts.foldersCreated++;
          sessionFoldersCreated++;
        } else {
          node.failed = true;
        }
      }
      report.durationsMs.create = (report.durationsMs.create || 0) + (Date.now() - phaseStart);
      await saveSessionFolderCount();

      if (folderCreateGuard.disabled) {
        // Creation has broken down: remove this batch's empty folders, keep earlier batches.
        currentStage = "Removing empty folders created in the unfinished batch";
        for (const node of batchCreate.slice().reverse()) {
          if (!node.folder || !createdPathsSet.has(node.path)) continue;
          try {
            const res = await removeFolderIfReallyEmpty(targetRootFolder.accountId, node.folder);
            if (res.removed) {
              createdPathsSet.delete(node.path);
              node.folder = null;
              report.counts.foldersCreated--;
              removedEmpty++;
            }
          } catch (_) {
            // leave it; it stays in the undo journal's created-folder list
          }
        }
        stoppedAtBatch = bi;
        break;
      }

      // ---- Move this batch's messages, each once, straight to its final folder ----
      phaseStart = Date.now();
      const moveGroups = new Map(); // path -> { node, msgs }
      for (const g of batch) {
        for (const dest of g.dests) {
          const msgs = planned.get(dest);
          if (!msgs) continue;
          let target = dest;
          while (target && !target.folder) target = target.parent; // fallback to nearest existing ancestor
          for (const msg of msgs) {
            const origin = originOf.get(msg.id);
            if (!target || target === origin || isAncestor(target, origin)) {
              report.counts.leftInPlace++; // its folder could not be created and no parent fits
              continue;
            }
            if (target !== dest) report.counts.fallbackMessages++;
            if (!moveGroups.has(target.path)) moveGroups.set(target.path, { node: target, msgs: [] });
            moveGroups.get(target.path).msgs.push(msg);
          }
        }
      }
      for (const { node, msgs } of moveGroups.values()) {
        currentStage = `Moving ${msgs.length} messages to ${node.path}${batchLabel}`;
        setStatusBadge(true, `Moving ${doneMoves}/${totalMoves} emails...`);
        const res = await moveMessagesInChunks(msgs.map((m) => m.id), node.folder, "Sorting");
        report.counts.moved += res.movedCount;
        report.counts.moveFailed += res.failedCount;
        doneMoves += msgs.length;
        usedTargets.add(node.path);
        for (const m of msgs) {
          if (res.failedIds.has(m.id)) continue;
          undoMoves.push({
            id: m.id,
            fromPath: m.folder.path,
            toPath: node.path,
            subject: m.subject || "",
            date: m.date ? new Date(m.date).getTime() : 0,
            author: m.author || ""
          });
        }
      }
      report.durationsMs.move = (report.durationsMs.move || 0) + (Date.now() - phaseStart);
    }
    report.counts.folderCreateFailures = folderCreateGuard.failures.length + folderCreateGuard.skippedWhileBlocked;
    report.createFailures = folderCreateGuard.failures.slice(0, 100);
    phaseStart = Date.now();

    const stopped = stoppedAtBatch >= 0;
    if (stopped) {
      for (const batch of batches.slice(stoppedAtBatch)) {
        for (const g of batch) {
          report.counts.notReached += g.msgCount;
          report.counts.notReachedFolders += g.newNodes.size;
        }
      }
    }

    // ------------------------------------------------------------------------
    // PHASE 6: Undo journal & report
    // ------------------------------------------------------------------------
    currentStage = `Saving undo journal (${undoMoves.length} moves)`;
    report.counts.undoEntries = await saveUndoJournal(targetRootFolder, undoMoves, createdPathsSet, stopped, appendUndo);
    if (report.counts.undoEntries < undoMoves.length) {
      report.warnings.push(`Only ${report.counts.undoEntries} of ${undoMoves.length} moves can be undone (undo journal limit).`);
    }
    const createFailureNote = await reportFolderCreateFailures(targetRootFolder.path);
    const leftForLater = report.counts.notReached + report.counts.deferredByFolderLimit;

    if (stopped) {
      const restartHint = "Restart Thunderbird and run the sort again to continue.";
      report.stage = "Creating folders";
      if (report.counts.moved === 0) {
        report.status = "aborted";
        report.error = `Thunderbird stopped creating folders after ${report.counts.foldersCreated + removedEmpty} new folders; ` +
          `${removedEmpty} empty folder(s) were removed again. No messages were moved. ${restartHint}`;
        await saveRunReport(report);
        await reportIssue("Error", targetRootFolder.path, `Sort stopped before moving anything. ${report.error}`);
      } else {
        report.status = "completed-with-problems";
        report.error = `Thunderbird stopped creating folders after ${report.counts.foldersCreated + removedEmpty} new folders. ` +
          `${report.counts.moved} emails were sorted into ${usedTargets.size} folders and can be undone; ` +
          `${leftForLater} emails were left in ${targetRootFolder.name} for the next run` +
          (removedEmpty > 0 ? ` (${removedEmpty} empty folder(s) from the unfinished batch were removed again)` : "") +
          `. ${restartHint}`;
        await saveRunReport(report);
        await reportIssue("Warning", targetRootFolder.path, `Sort stopped part-way. ${report.error}`);
      }
      return;
    }

    // Planning advice ("this run will create 366 folders") is not a problem with the run.
    const hadProblems = report.counts.moveFailed > 0 || report.counts.folderCreateFailures > 0 ||
      report.counts.leftInPlace > 0 || report.warnings.length > planningWarningCount;
    report.status = hadProblems ? "completed-with-problems" : "completed";
    let sequenceState = null;
    if (report.counts.deferredByFolderLimit > 0) {
      const budgetLeft = MAX_NEW_FOLDERS_CEILING - sessionFoldersCreated;
      if (!RUNTIME.autoContinueRuns) sequenceState = loop.runs > 0 ? "manual" : null;
      else if (hadProblems) sequenceState = "stopped-problems";
      else if (report.counts.moved === 0) sequenceState = "paused-session";
      else if (budgetLeft <= 0) sequenceState = "paused-session";
      else sequenceState = "continuing";
    } else if (loop.runs > 0) {
      sequenceState = "done";
    }
    if (sequenceState === "continuing") {
      report.counts.continuingAutomatically = true;
    }
    if (!sequenceState || sequenceState === "continuing") await saveRunReport(report);
    // New folders that received no mail are parents that only hold sub-folders; without
    // saying so, "into 318 folders (323 new)" reads as impossible.
    const parentOnly = createdNodePaths.filter((p) => !usedTargets.has(p)).length;
    report.counts.parentOnlyFolders = parentOnly;
    const nextStep = {
      "continuing": "continuing automatically",
      "paused-session": "they will be sorted after Thunderbird is restarted"
    }[sequenceState] || "run the sort again to continue";
    await appendActivityLog(
      "Auto-Sort",
      targetRootFolder.path,
      `Sorted ${report.counts.moved} messages into ${usedTargets.size} folders` +
      (report.counts.foldersCreated > 0
        ? `; created ${report.counts.foldersCreated} new folders` +
          (parentOnly > 0 ? `, ${parentOnly} of them parent folders that only hold sub-folders` : "")
        : "") +
      (report.counts.moveFailed > 0 ? ` (${report.counts.moveFailed} failed)` : "") +
      createFailureNote +
      (report.counts.fallbackMessages > 0 ? ` (${report.counts.fallbackMessages} sent to a parent folder instead)` : "") +
      (report.counts.leftInPlace > 0 ? ` (${report.counts.leftInPlace} left in place because their folder could not be created)` : "") +
      (report.counts.deferredByCap > 0 ? ` (${report.counts.deferredByCap} deferred by Max Messages Per Run cap)` : "") +
      (report.counts.deferredByFolderLimit > 0
        ? ` (${report.counts.deferredByFolderLimit} emails in ${report.counts.deferredBrands} top-level folders left for the next run by Max New Folders Per Run; ${nextStep})`
        : "") +
      ` (${report.counts.guardSkipped} skipped by guards)` +
      unreadableNote(report)
    );
    if (sequenceState === "continuing") {
      loop.runs++;
      loop.moved += report.counts.moved;
      loop.foldersCreated += report.counts.foldersCreated;
      scheduleSortContinuation(targetRootFolder, loop);
    } else if (sequenceState) {
      await finishSortSequence(report, targetRootFolder, loop, sequenceState);
    }
  } catch (err) {
    // Surface WHERE the failure happened: Thunderbird's generic "An unexpected error occurred"
    // carries no context of its own.
    console.error(`[AutoSorter][DEBUG] Sort of ${targetRootFolder.path} failed during stage: ${currentStage}`, err);
    if (err && err.stack) console.error(`[AutoSorter][DEBUG] Stack:\n${err.stack}`);
    try {
      report.status = "failed";
      report.stage = currentStage;
      report.error = err && err.message ? err.message : String(err);
      if (!isDryRun) {
        // Keep whatever was already moved undoable, and still report folder failures.
        report.counts.undoEntries = await saveUndoJournal(targetRootFolder, undoMoves, createdPathsSet, true, appendUndo);
        await reportFolderCreateFailures(targetRootFolder.path);
      }
      await saveRunReport(report);
    } catch (_) {
      // never mask the original error
    }
    const wrapped = new Error(`${err && err.message ? err.message : String(err)} [stage: ${currentStage}]`);
    wrapped.cause = err;
    throw wrapped;
  } finally {
    activeSortCount--;
    await saveSessionFolderCount();
    setStatusBadge(false);
  }
}
