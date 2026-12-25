(() => {
  const entry = document.getElementById("entry");
  const siteContent = document.getElementById("site-content");
  const loginButton = document.getElementById("entry-login");
  const status = document.getElementById("entry-status");

  const loginResult = new URLSearchParams(window.location.search).get("login");
  if (loginResult === "failed" || loginResult === "banned") {
    status.textContent = loginResult === "banned"
      ? "This Discord account is banned from Zest Hub"
      : "Discord login was cancelled or failed. Please try again.";
  }

  loginButton.addEventListener("click", () => {
    window.location.assign("https://login.zesthub.win/start");
  });

  window.addEventListener("zest:session", event => {
    const signedIn = Boolean(event.detail.user);
    entry.hidden = signedIn;
    siteContent.hidden = !signedIn;
    if (signedIn) status.textContent = "";
  });
})();
