(() => {
  const form = document.getElementById("entry-form");
  const entry = document.getElementById("entry");
  const siteContent = document.getElementById("site-content");

  function Stars() {
    const starsContainer = document.querySelector(".Stars");
    if (!starsContainer) return;

    for (let i = 0; i < 100; i++) {
      const star = document.createElement("div");
      star.className = "star";
      star.style.left = `${Math.random() * 100}%`;
      star.style.top = `${Math.random() * 100}%`;
      star.style.animationDuration = `${Math.random() * 6 + 7}s`;
      star.style.animationDelay = `${Math.random() * -13}s`;
      star.style.setProperty("--drift", `${Math.random() * 80 - 40}px`);
      starsContainer.appendChild(star);
    }
  }

  Stars();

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
