(() => {
  const form = document.getElementById("entry-form");
  const entry = document.getElementById("entry");
  const siteContent = document.getElementById("site-content");

  function showSite() {
    form.reset();
    entry.hidden = true;
    siteContent.hidden = false;
  }

  try {
    if (sessionStorage.getItem("zest:entry-complete") === "1") showSite();
  } catch {}

  form.addEventListener("submit", event => {
    event.preventDefault();
    try { sessionStorage.setItem("zest:entry-complete", "1"); } catch {}
    showSite();
  });
})();
