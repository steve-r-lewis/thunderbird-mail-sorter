/**
 * @fileoverview Options page controller (`options.html`).
 *
 * Persists user configuration in `browser.storage.local` under the same keys
 * defined in `DEFAULT_SETTINGS` inside `background.js`. Changing any setting
 * triggers `browser.storage.onChanged` in `background.js` so runtime rules and
 * context menus update immediately without restarting Thunderbird.
 */

/**
 * Default configuration schema (must remain synchronized with `DEFAULT_SETTINGS` in `background.js`).
 * @type {Object}
 */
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
  dryRunMode: false,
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

/** "Max New Folders Per Run": 1..400 (missing = 250; the old "0 = unlimited" = 400). Mirrors background.js. */
function clampFolderLimit(raw) {
  if (raw === undefined || raw === null || raw === "") return 250;
  const n = Math.floor(Number(raw));
  if (Number.isNaN(n)) return 250;
  if (n <= 0 || n > 400) return 400;
  return n;
}

/**
 * Displays a transient confirmation or error message in the options toolbar.
 * @param {string} msg
 * @param {boolean} [isError=false]
 */
function showStatus(msg, isError = false) {
  const el = document.getElementById("status");
  el.style.color = isError ? "#cf222e" : "#1a7f37";
  el.textContent = msg;
  setTimeout(() => {
    if (el.textContent === msg) el.textContent = "";
  }, 3500);
}

/**
 * Enumerates Thunderbird mail accounts (excluding Local Folders where `type === "none"`)
 * and renders checkboxes for per-account incoming & startup sorting.
 * @param {string[]} selectedIds
 * @returns {Promise<void>}
 */
async function renderAccountCheckboxes(selectedIds) {
  const container = document.getElementById("accountCheckboxes");
  try {
    const accounts = await browser.accounts.list(false);
    const mailAccounts = accounts.filter((a) => a.type !== "none");
    if (mailAccounts.length === 0) {
      container.innerHTML = `<span style="color:#59636e;">No mail accounts detected.</span>`;
      return;
    }
    const selectedSet = new Set(selectedIds || []);
    container.innerHTML = mailAccounts
      .map((acc) => {
        const checked = selectedSet.has(acc.id) ? "checked" : "";
        return `
          <label style="display:flex; align-items:center; gap:8px; font-weight:500; cursor:pointer;">
            <input type="checkbox" class="acc-checkbox" value="${acc.id}" ${checked} />
            <span>${acc.name} <small style="color:#59636e;">(${acc.type})</small></span>
          </label>
        `;
      })
      .join("");
  } catch (err) {
    container.innerHTML = `<span style="color:#cf222e;">Could not load accounts.</span>`;
  }
}

/**
 * Populates all form controls from a settings object.
 * @param {Object} settings
 * @returns {Promise<void>}
 */
async function populateForm(settings) {
  document.getElementById("minDomainCount").value = settings.minDomainCount;
  document.getElementById("minLocalPartCount").value = settings.minLocalPartCount;
  document.getElementById("minNewFolderCount").value = settings.minNewFolderCount ?? 3;
  document.getElementById("minSubjectCount").value = settings.minSubjectCount;
  document.getElementById("maxFolderDepth").value = settings.maxFolderDepth;
  document.getElementById("yearSplitThreshold").value = settings.yearSplitThreshold || 0;
  document.getElementById("moveBatchSize").value = settings.moveBatchSize || 250;
  document.getElementById("maxMessagesPerRun").value = settings.maxMessagesPerRun || 0;
  document.getElementById("maxNewFoldersPerRun").value = clampFolderLimit(settings.maxNewFoldersPerRun);
  document.getElementById("autoContinueRuns").checked = settings.autoContinueRuns !== false;

  document.getElementById("skipUnread").checked = Boolean(settings.skipUnread);
  document.getElementById("skipStarred").checked = Boolean(settings.skipStarred);
  document.getElementById("minAgeDays").value = settings.minAgeDays || 0;

  document.getElementById("enableLocalPartSplit").checked = Boolean(settings.enableLocalPartSplit);
  document.getElementById("enableSubjectSplit").checked = Boolean(settings.enableSubjectSplit);
  document.getElementById("autoLearnOnMerge").checked = Boolean(settings.autoLearnOnMerge);
  document.getElementById("autoSortIncoming").checked = Boolean(settings.autoSortIncoming);
  document.getElementById("startupCatchUpSort").checked = Boolean(settings.startupCatchUpSort);
  document.getElementById("settleDelaySeconds").value = settings.settleDelaySeconds ?? 20;
  document.getElementById("quietHoursEnabled").checked = Boolean(settings.quietHoursEnabled);
  document.getElementById("quietHoursStart").value = settings.quietHoursStart || "09:00";
  document.getElementById("quietHoursEnd").value = settings.quietHoursEnd || "17:30";

  document.getElementById("dryRunMode").checked = Boolean(settings.dryRunMode);
  document.getElementById("showDestructiveMenus").checked = Boolean(settings.showDestructiveMenus);

  document.getElementById("customAliases").value = settings.customAliases || "";
  document.getElementById("relayDomains").value = settings.relayDomains || "";
  document.getElementById("protectedFolders").value = settings.protectedFolders || "";
  document.getElementById("ignoredLocalParts").value = settings.ignoredLocalParts || "";
  document.getElementById("stopWords").value = settings.stopWords || "";

  await renderAccountCheckboxes(settings.autoSortAccountIds);
}

/**
 * Reads and clamps all form inputs into a validated settings object.
 * @returns {Object}
 */
function readForm() {
  const checkedAccountIds = Array.from(document.querySelectorAll(".acc-checkbox:checked"))
    .map((cb) => cb.value);

  const rawDelay = parseInt(document.getElementById("settleDelaySeconds").value, 10);

  return {
    minDomainCount: Math.max(1, parseInt(document.getElementById("minDomainCount").value, 10) || 2),
    minLocalPartCount: Math.max(1, parseInt(document.getElementById("minLocalPartCount").value, 10) || 2),
    minNewFolderCount: Math.max(1, parseInt(document.getElementById("minNewFolderCount").value, 10) || 3),
    minSubjectCount: Math.max(2, parseInt(document.getElementById("minSubjectCount").value, 10) || 3),
    maxFolderDepth: Math.max(1, parseInt(document.getElementById("maxFolderDepth").value, 10) || 3),
    yearSplitThreshold: Math.max(0, parseInt(document.getElementById("yearSplitThreshold").value, 10) || 0),
    moveBatchSize: Math.max(25, parseInt(document.getElementById("moveBatchSize").value, 10) || 250),
    maxMessagesPerRun: Math.max(0, parseInt(document.getElementById("maxMessagesPerRun").value, 10) || 0),
    maxNewFoldersPerRun: clampFolderLimit(document.getElementById("maxNewFoldersPerRun").value),
    autoContinueRuns: document.getElementById("autoContinueRuns").checked,
    skipUnread: document.getElementById("skipUnread").checked,
    skipStarred: document.getElementById("skipStarred").checked,
    minAgeDays: Math.max(0, parseInt(document.getElementById("minAgeDays").value, 10) || 0),
    enableLocalPartSplit: document.getElementById("enableLocalPartSplit").checked,
    enableSubjectSplit: document.getElementById("enableSubjectSplit").checked,
    autoLearnOnMerge: document.getElementById("autoLearnOnMerge").checked,
    autoSortIncoming: document.getElementById("autoSortIncoming").checked,
    startupCatchUpSort: document.getElementById("startupCatchUpSort").checked,
    settleDelaySeconds: Number.isNaN(rawDelay) ? 20 : Math.max(0, Math.min(3600, rawDelay)),
    quietHoursEnabled: document.getElementById("quietHoursEnabled").checked,
    quietHoursStart: document.getElementById("quietHoursStart").value || "09:00",
    quietHoursEnd: document.getElementById("quietHoursEnd").value || "17:30",
    autoSortAccountIds: checkedAccountIds,
    dryRunMode: document.getElementById("dryRunMode").checked,
    showDestructiveMenus: document.getElementById("showDestructiveMenus").checked,
    customAliases: document.getElementById("customAliases").value.trim(),
    relayDomains: document.getElementById("relayDomains").value.trim(),
    protectedFolders: document.getElementById("protectedFolders").value.trim(),
    ignoredLocalParts: document.getElementById("ignoredLocalParts").value.trim(),
    stopWords: document.getElementById("stopWords").value.trim()
  };
}

/**
 * Loads settings from `browser.storage.local` and renders the form on page load.
 * @returns {Promise<void>}
 */
async function loadOptions() {
  const stored = await browser.storage.local.get(DEFAULT_SETTINGS);
  await populateForm({ ...DEFAULT_SETTINGS, ...stored });
}

document.getElementById("dashboardBtn").addEventListener("click", async () => {
  await browser.tabs.create({ url: browser.runtime.getURL("dashboard.html") });
});

document.getElementById("helpBtn").addEventListener("click", async () => {
  await browser.tabs.create({ url: browser.runtime.getURL("help.html") });
});

document.getElementById("saveBtn").addEventListener("click", async () => {
  const data = readForm();
  await browser.storage.local.set(data);
  showStatus("Settings saved.");
});

document.getElementById("resetBtn").addEventListener("click", async () => {
  await browser.storage.local.set(DEFAULT_SETTINGS);
  await populateForm(DEFAULT_SETTINGS);
  showStatus("Restored default settings.");
});

document.getElementById("exportBtn").addEventListener("click", () => {
  const data = readForm();
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = "auto-hierarchical-sorter-settings.json";
  a.click();
  URL.revokeObjectURL(url);
  showStatus("Exported settings JSON.");
});

document.getElementById("importBtn").addEventListener("click", () => {
  document.getElementById("importFile").click();
});

document.getElementById("importFile").addEventListener("change", async (evt) => {
  const file = evt.target.files?.[0];
  if (!file) return;
  try {
    const text = await file.text();
    const parsed = JSON.parse(text);
    const merged = { ...DEFAULT_SETTINGS, ...parsed };
    await browser.storage.local.set(merged);
    await populateForm(merged);
    showStatus("Imported settings JSON.");
  } catch (err) {
    showStatus("Invalid JSON settings file.", true);
  } finally {
    evt.target.value = "";
  }
});

document.addEventListener("DOMContentLoaded", loadOptions);
