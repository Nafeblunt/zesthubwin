(() => {
  function isChristmasWeek() {
    const today = new Date();
    return (today.getMonth() === 11 && today.getDate() >= 25) ||
      (today.getMonth() === 0 && today.getDate() <= 1);
  }

  function createParticles(container, snowing) {
    container.replaceChildren();
    for (let i = 0; i < (snowing ? 45 : 100); i++) {
      const particle = document.createElement('div');
      particle.className = snowing ? 'snowflake' : 'star';
      particle.style.left = `${Math.random() * 100}%`;
      if (snowing) {
        const fallDuration = Math.random() * 10 + 14;
        const swayDuration = Math.random() * 2 + 2.5;
        const sway = Math.random() * 28 + 12;
        particle.style.top = '-30px';
        particle.style.animationDuration = `${fallDuration}s, ${swayDuration}s`;
        particle.style.animationDelay = `${-Math.random() * fallDuration}s, ${-Math.random() * swayDuration}s`;
        particle.style.setProperty('--sway-left', `${-sway}px`);
        particle.style.setProperty('--sway-right', `${sway}px`);
        particle.addEventListener('animationiteration', event => {
          if (event.animationName === 'snow-fall') particle.style.left = `${Math.random() * 100}%`;
        });
      } else {
        particle.style.top = `${Math.random() * 100}%`;
        particle.style.animationDuration = `${Math.random() * 13 + 12}s`;
        particle.style.animationDelay = `${Math.random() * -25}s`;
        particle.style.setProperty('--drift', `${Math.random() * 80 - 40}px`);
      }
      container.appendChild(particle);
    }
  }

  const entryStars = document.querySelector('.entry .Stars');
  const siteStars = document.createElement('div');
  siteStars.className = 'Stars site-stars';
  const siteContent = document.getElementById('site-content');
  (siteContent || document.body).prepend(siteStars);
  let snowing;
  function updateParticles() {
    const next = isChristmasWeek();
    if (next === snowing) return;
    snowing = next;
    document.body.classList.toggle('christmas-week', snowing);
    if (entryStars) createParticles(entryStars, snowing);
    createParticles(siteStars, snowing);
  }
  updateParticles();
  setInterval(updateParticles, 60_000);

  // Only the first page in this tab gets the entrance fade.
  try {
    if (!sessionStorage.getItem('zest:entered')) {
      document.body.classList.add('site-enter');
      sessionStorage.setItem('zest:entered', '1');
    }
  } catch {
    // Keep navigation immediate when browser storage is unavailable.
  }
  if (!siteContent) {
    try {
      if (sessionStorage.getItem('zest:invite-access') !== '1') document.body.classList.add('site-checking');
    } catch { document.body.classList.add('site-checking'); }
    window.addEventListener('zest:session', event => {
      if (event.detail.user?.inviteAccess) {
        try { sessionStorage.setItem('zest:invite-access', '1'); } catch {}
        document.body.classList.remove('site-checking');
      } else {
        try { sessionStorage.removeItem('zest:invite-access'); } catch {}
        window.location.replace('/');
      }
    });
  }
  const host = document.getElementById('site-header');
  if (!host) return;
  host.innerHTML = `  <div class="bar" id="bar">
    <nav class="bar-links" aria-label="Main navigation">
      <a class="button-link" href="/" aria-current="page">Home</a>
      <a class="button-link" href="/Forum">Forum</a>
      <a class="button-link" href="/Market">Market</a>
      <a class="button-link" href="/Chat">Chat</a>
      <a class="button-link" href="/docs">Docs</a>
    </nav>
    <section class="login" id="login" aria-label="Account">
      <button class="login-btn" id="login-btn" type="button" title="Log in with Discord">Log in</button>
      <button class="account-btn" id="account-btn" type="button" aria-label="Open account" title="Account" hidden>
        <img id="discord-avatar" alt="" width="40" height="40" hidden>
        <svg id="avatar-fallback" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="8" r="4"></circle><path d="M4.5 21a7.5 7.5 0 0 1 15 0"></path></svg>
      </button>
      <p id="login-status" role="status"></p>
    </section>
  </div>`;
  document.body.insertAdjacentHTML('beforeend', `  <dialog id="account-dialog" class="account-dialog" aria-labelledby="account-title">
    <div class="account-heading"><h2 id="account-title">Account</h2><button id="account-close" type="button" aria-label="Close account">×</button></div>
    <div class="account-layout">
      <div class="account-tabs" role="tablist" aria-label="Account sections" aria-orientation="vertical">
        <button id="account-tab-profile" type="button" role="tab" aria-selected="true" aria-controls="account-panel-profile">Account</button>
        <button id="account-tab-licence" type="button" role="tab" aria-selected="false" aria-controls="account-panel-licence" tabindex="-1">Licence</button>
      </div>
      <section id="account-panel-profile" class="account-panel" role="tabpanel" aria-labelledby="account-tab-profile">
        <p class="account-kicker">DISCORD</p>
        <p id="account-name"></p>
        <button id="logout-btn" class="button-link" type="button" hidden>Log out</button>
      </section>
      <section id="account-panel-licence" class="account-panel" role="tabpanel" aria-labelledby="account-tab-licence" hidden>
        <form id="account-licence-form">
          <label for="account-licence-key">Your licence</label>
          <input id="account-licence-key" type="text" placeholder="ZEST-XXXXXXXXXXXXXX" autocomplete="off" autocapitalize="characters" spellcheck="false" maxlength="53" aria-describedby="account-licence-status" disabled>
          <div class="account-licence-actions"><button id="account-licence-link" type="submit" disabled>Redeem licence</button><button id="account-licence-copy" type="button" hidden>Copy key</button></div>
        </form>
        <dl class="account-licence-info" id="account-licence-info" hidden>
          <div><dt>Status</dt><dd id="account-licence-state"></dd></div>
          <div><dt>Duration</dt><dd id="account-licence-duration"></dd></div>
          <div><dt>Activated</dt><dd id="account-licence-activated"></dd></div>
          <div><dt>Expires</dt><dd id="account-licence-expires"></dd></div>
        </dl>
        <p id="account-licence-status" role="status"></p>
      </section>
    </div>
  </dialog>`);
  host.querySelectorAll('.bar-links a').forEach(link => {
    link.removeAttribute('aria-current');
    if (link.textContent === host.dataset.page) link.setAttribute('aria-current', 'page');
  });
})();
