(() => {
  const entry = document.getElementById("entry");
  const siteContent = document.getElementById("site-content");
  const loginButton = document.getElementById("entry-login");
  const status = document.getElementById("entry-status");
  const profile = document.getElementById("entry-profile");
  const avatar = document.getElementById("entry-avatar");
  const avatarFallback = document.getElementById("entry-avatar-fallback");
  const name = document.getElementById("entry-name");
  const inviteForm = document.getElementById("entry-invite-form");
  const inviteInput = document.getElementById("entry-invite");
  const inviteSubmit = document.getElementById("entry-submit");
  let signedIn = false;
  let busy = false;
  let sessionVersion = 0;

  let previewAccess = false;
  try { previewAccess = sessionStorage.getItem("zest:invite-access") === "1"; } catch {}
  entry.hidden = previewAccess;
  siteContent.hidden = !previewAccess;

  const loginResult = new URLSearchParams(window.location.search).get("login");
  if (loginResult === "failed" || loginResult === "banned") {
    status.textContent = loginResult === "banned"
      ? "This Discord account is banned from Zest Hub"
      : "Discord login was cancelled or failed. Please try again.";
  }

  loginButton.addEventListener("click", () => {
    window.location.assign("https://login.zesthub.win/start");
  });

  avatar.addEventListener("error", () => {
    avatar.hidden = true;
    avatarFallback.hidden = false;
  });

  window.addEventListener("zest:session", event => {
    sessionVersion++;
    const user = event.detail.user;
    signedIn = Boolean(user);
    const canEnter = signedIn && Boolean(user?.inviteAccess);
    try {
      if (canEnter) sessionStorage.setItem("zest:invite-access", "1");
      else sessionStorage.removeItem("zest:invite-access");
    } catch {}
    entry.hidden = canEnter;
    siteContent.hidden = !canEnter;
    loginButton.hidden = signedIn;
    profile.hidden = !signedIn;
    inviteInput.disabled = !signedIn;
    inviteSubmit.disabled = !signedIn || busy;
    name.textContent = user?.name || "";
    avatar.hidden = !user?.avatarUrl;
    avatarFallback.hidden = Boolean(user?.avatarUrl);
    if (user?.avatarUrl) avatar.src = user.avatarUrl;
    else avatar.removeAttribute("src");
    if (!signedIn) inviteForm.reset();
    if (signedIn) status.textContent = "";
  });

  inviteForm.addEventListener("submit", async event => {
    event.preventDefault();
    if (!signedIn || busy) return;
    const requestVersion = sessionVersion;
    busy = true;
    inviteSubmit.disabled = true;
    status.textContent = "Checking invite code…";
    try {
      const response = await fetch("https://login.zesthub.win/entry/invite", {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: inviteInput.value.trim() }),
      });
      const result = await response.json();
      if (requestVersion !== sessionVersion) return;
      if (!response.ok) throw new Error(result.error || "Could not check the invite code");
      try { sessionStorage.setItem("zest:invite-access", "1"); } catch {}
      inviteForm.reset();
      status.textContent = "";
      entry.hidden = true;
      siteContent.hidden = false;
    } catch (error) {
      if (requestVersion === sessionVersion) status.textContent = error.message || "Could not check the invite code";
    } finally {
      busy = false;
      inviteSubmit.disabled = !signedIn;
    }
  });
})();
