/**
 * @fileoverview Toolbar popup controller (`popup.html`).
 *
 * Queries `background.js` via `browser.runtime.sendMessage({ type: "GET_STATUS" })`
 * to display current scheduler/execution status, any active `lastIssue` alert banner,
 * queued Inbox counts (during settle delay or quiet hours), and one-click triggers
 * for Dashboard, Flush Pending Queue, Undo Last Sort, Settings, and Help.
 */

/**
 * Fetches live runtime & storage status from `background.js` and updates popup controls.
 * @returns {Promise<void>}
 */
async function refreshPopup() {
  const state = await browser.runtime.sendMessage({ type: "GET_STATUS" });
  const statusEl = document.getElementById("statusText");
  const scheduleEl = document.getElementById("scheduleText");
  const lastRunEl = document.getElementById("lastRunText");
  const undoBtn = document.getElementById("undoLastBtn");
  const undoLabel = document.getElementById("undoLabel");
  const pendingBtn = document.getElementById("runPendingBtn");
  const pendingLabel = document.getElementById("runPendingLabel");
  const issueBanner = document.getElementById("issueBanner");
  const issueMessage = document.getElementById("issueMessage");

  // Surface any unresolved Error or Warning recorded by background.js
  if (state.lastIssue) {
    issueBanner.style.display = "block";
    issueBanner.className = state.lastIssue.level === "Error" ? "alert-box" : "alert-box warn";
    issueMessage.textContent = `${state.lastIssue.level}: ${state.lastIssue.summary}`;
  } else {
    issueBanner.style.display = "none";
  }

  // Primary status headline
  if (state.isRunning) {
    statusEl.textContent = `Running: ${state.progressText || "Processing..."}`;
  } else if (state.pendingCount > 0) {
    statusEl.textContent = `Waiting (${state.pendingReason || "Settle / Quiet Hours"})`;
  } else {
    statusEl.textContent = state.dryRunMode ? "Idle (Dry-Run Mode Active)" : "Idle — Ready";
  }

  // Secondary schedule / quiet-hours subtext
  if (state.inQuietHours) {
    scheduleEl.textContent = `Quiet hours active (${state.quietHoursWindow}) — auto-sort deferred.`;
  } else if (state.pendingCount > 0 && state.nextRunAt) {
    scheduleEl.textContent = `Scheduled run at ${new Date(state.nextRunAt).toLocaleTimeString()}.`;
  } else {
    scheduleEl.textContent = "";
  }

  // Show manual override button only when one or more Inboxes are queued
  if (state.pendingCount > 0 && !state.isRunning) {
    pendingBtn.style.display = "flex";
    pendingLabel.textContent = `Run ${state.pendingCount} Queued Inbox(es) Now`;
  } else {
    pendingBtn.style.display = "none";
  }

  if (state.lastActivity) {
    lastRunEl.textContent = `${state.lastActivity.summary} (${new Date(state.lastActivity.timestamp).toLocaleTimeString()})`;
  }

  if (state.undoCount > 0) {
    undoBtn.disabled = state.isRunning;
    undoLabel.textContent = `Undo Last Sort (${state.undoCount} messages)`;
  } else {
    undoBtn.disabled = true;
    undoLabel.textContent = "Undo Last Sort (Nothing to Undo)";
  }
}

document.getElementById("dismissIssueBtn").addEventListener("click", async () => {
  await browser.runtime.sendMessage({ type: "CLEAR_LAST_ISSUE" });
  await refreshPopup();
});

document.getElementById("viewIssueLogBtn").addEventListener("click", async () => {
  await browser.runtime.sendMessage({ type: "OPEN_DASHBOARD" });
  window.close();
});

document.getElementById("openDashboardBtn").addEventListener("click", async () => {
  await browser.runtime.sendMessage({ type: "OPEN_DASHBOARD" });
  window.close();
});

document.getElementById("runPendingBtn").addEventListener("click", async () => {
  await browser.runtime.sendMessage({ type: "FLUSH_PENDING_NOW" });
  await refreshPopup();
});

document.getElementById("undoLastBtn").addEventListener("click", async () => {
  const undoBtn = document.getElementById("undoLastBtn");
  undoBtn.disabled = true;
  document.getElementById("statusText").textContent = "Reverting last sort...";
  await browser.runtime.sendMessage({ type: "UNDO_LAST_SORT" });
  await refreshPopup();
});

document.getElementById("openOptionsBtn").addEventListener("click", async () => {
  await browser.runtime.openOptionsPage();
  window.close();
});

document.getElementById("openHelpBtn").addEventListener("click", async () => {
  await browser.runtime.sendMessage({ type: "OPEN_HELP" });
  window.close();
});

document.addEventListener("DOMContentLoaded", refreshPopup);
