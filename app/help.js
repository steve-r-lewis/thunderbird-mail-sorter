document.getElementById("openSettingsBtn").addEventListener("click", async () => {
  await browser.runtime.openOptionsPage();
});
