async function refreshPopup() {
  const state = await browser.runtime.sendMessage({ type: "GET_STATUS" });
  const statusEl = document.getElementById("statusText");
  const lastRunEl = document.getElementById("lastRunText");
  const undoBtn = document.getElementById("undoLastBtn");
  const undoLabel = document.getElementById("undoLabel");

  if (state.isRunning) {
    statusEl.textContent = `Running: ${state.progressText || "Processing..."}`;
  } else {
    statusEl.textContent = state.dryRunMode ? "Idle (Dry-Run Mode Active)" : "Idle — Ready";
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

document.getElementById("openDashboardBtn").addEventListener("click", async () => {
  await browser.runtime.sendMessage({ type: "OPEN_DASHBOARD" });
  window.close();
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
