function escapeHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

async function renderDashboard() {
  const data = await browser.storage.local.get({
    lastDryRunPlan: null,
    activityLog: [],
    lastUndoJournal: null
  });

  const undoBtn = document.getElementById("undoBtn");
  if (data.lastUndoJournal && Array.isArray(data.lastUndoJournal.moves) && data.lastUndoJournal.moves.length > 0) {
    undoBtn.disabled = false;
    undoBtn.textContent = `Undo Last Sort (${data.lastUndoJournal.moves.length} messages)`;
  } else {
    undoBtn.disabled = true;
    undoBtn.textContent = "Undo Last Sort";
  }

  // Render Dry-Run Preview
  const previewContainer = document.getElementById("previewContainer");
  const applyBtn = document.getElementById("applyPreviewBtn");
  const plan = data.lastDryRunPlan;

  if (plan && plan.entries && plan.entries.length > 0) {
    applyBtn.style.display = "inline-block";
    const totalMsgs = plan.entries.reduce((acc, e) => acc + e.count, 0);
    const newFolders = plan.entries.filter((e) => e.isNewFolder).length;

    let rowsHtml = plan.entries
      .map((e) => `
        <tr>
          <td><span class="pill">${escapeHtml(e.stage)}</span></td>
          <td><code>${escapeHtml(e.destPath)}</code> ${e.isNewFolder ? '<span class="pill new">New Folder</span>' : ""}</td>
          <td><strong>${e.count}</strong></td>
          <td style="color:#59636e;">${escapeHtml((e.sampleSubjects || []).join(" | "))}</td>
        </tr>
      `)
      .join("");

    previewContainer.innerHTML = `
      <div class="banner">
        <div>
          <strong>Staged Dry-Run for:</strong> <code>${escapeHtml(plan.rootPath)}</code>
          <span style="color:#59636e; font-size:12px;">(${new Date(plan.timestamp).toLocaleString()})</span>
        </div>
      </div>
      <div class="stats-grid">
        <div class="stat"><div class="stat-val">${plan.scannedCount}</div><div class="stat-lbl">Messages Scanned</div></div>
        <div class="stat"><div class="stat-val">${totalMsgs}</div><div class="stat-lbl">Planned Moves</div></div>
        <div class="stat"><div class="stat-val">${newFolders}</div><div class="stat-lbl">New Folders</div></div>
        <div class="stat"><div class="stat-val">${plan.skippedGuardCount || 0}</div><div class="stat-lbl">Skipped by Guards</div></div>
      </div>
      <table>
        <thead>
          <tr>
            <th style="width:12%;">Stage</th>
            <th style="width:38%;">Destination Folder</th>
            <th style="width:10%;">Emails</th>
            <th>Sample Subjects</th>
          </tr>
        </thead>
        <tbody>${rowsHtml}</tbody>
      </table>
    `;
  } else {
    applyBtn.style.display = "none";
    previewContainer.innerHTML = `<p class="empty">No Dry-Run preview staged. Enable <strong>Dry-Run / Preview Mode</strong> in Settings and run Auto-Sort on any folder to inspect planned changes here.</p>`;
  }

  // Render Activity History
  const historyContainer = document.getElementById("historyContainer");
  const logs = data.activityLog || [];

  if (logs.length > 0) {
    const logRows = logs
      .map((item) => `
        <tr>
          <td style="white-space:nowrap; color:#59636e;">${new Date(item.timestamp).toLocaleString()}</td>
          <td><span class="pill">${escapeHtml(item.action)}</span></td>
          <td><code>${escapeHtml(item.target)}</code></td>
          <td>${escapeHtml(item.summary)}</td>
        </tr>
      `)
      .join("");

    historyContainer.innerHTML = `
      <table>
        <thead>
          <tr>
            <th style="width:18%;">Time</th>
            <th style="width:14%;">Action</th>
            <th style="width:28%;">Target</th>
            <th>Result</th>
          </tr>
        </thead>
        <tbody>${logRows}</tbody>
      </table>
    `;
  } else {
    historyContainer.innerHTML = `<p class="empty">No sort or unsort runs recorded yet.</p>`;
  }
}

document.getElementById("refreshBtn").addEventListener("click", renderDashboard);

document.getElementById("applyPreviewBtn").addEventListener("click", async () => {
  const btn = document.getElementById("applyPreviewBtn");
  btn.disabled = true;
  btn.textContent = "Applying...";
  await browser.runtime.sendMessage({ type: "APPLY_STAGED_PREVIEW" });
  btn.disabled = false;
  btn.textContent = "Apply These Changes Now";
  await renderDashboard();
});

document.getElementById("undoBtn").addEventListener("click", async () => {
  const btn = document.getElementById("undoBtn");
  btn.disabled = true;
  btn.textContent = "Undoing...";
  await browser.runtime.sendMessage({ type: "UNDO_LAST_SORT" });
  await renderDashboard();
});

document.getElementById("clearLogBtn").addEventListener("click", async () => {
  await browser.storage.local.set({ activityLog: [], lastDryRunPlan: null });
  await renderDashboard();
});

document.getElementById("settingsBtn").addEventListener("click", async () => {
  await browser.runtime.openOptionsPage();
});

document.getElementById("helpBtn").addEventListener("click", async () => {
  await browser.runtime.sendMessage({ type: "OPEN_HELP" });
});

document.addEventListener("DOMContentLoaded", renderDashboard);
