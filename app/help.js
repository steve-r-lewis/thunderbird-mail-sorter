document.getElementById("openSettingsBtn").addEventListener("click", async () => {
  await browser.runtime.openOptionsPage();
});
document.getElementById("openDashboardBtn").addEventListener("click", async () => {
  await browser.tabs.create({ url: browser.runtime.getURL("dashboard.html") });
});
