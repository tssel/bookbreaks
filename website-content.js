(() => {
  if (window.__bookbreaksWebsiteGuardInstalled) return;
  window.__bookbreaksWebsiteGuardInstalled = true;

  const overlay = document.createElement("div");
  overlay.id = "bookbreaks-website-overlay";
  overlay.innerHTML = `
    <div class="bookbreaks-website-card">
      <strong>BOOKBREAKS</strong>
      <h1>Read before this site</h1>
      <p>Complete a reading session in the BookBreaks popup to keep browsing.</p>
      <button type="button">Return to the previous page</button>
    </div>
  `;

  const style = document.createElement("style");
  style.textContent = `
    #bookbreaks-website-overlay {
      align-items: center;
      background: rgba(11, 13, 20, .96);
      color: #eef0f5;
      display: none;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      inset: 0;
      justify-content: center;
      position: fixed;
      z-index: 2147483647;
    }
    .bookbreaks-website-card {
      background: #11141c;
      border: 1px solid rgba(238, 240, 245, .12);
      border-left: 3px solid #c8955a;
      border-radius: 16px;
      box-shadow: 0 20px 60px rgba(0, 0, 0, .28);
      max-width: 384px;
      padding: 32px;
      text-align: center;
    }
    .bookbreaks-website-card strong {
      color: #c8955a;
      font-size: 11px;
      letter-spacing: .08em;
    }
    .bookbreaks-website-card h1 {
      color: #f3eadc;
      font-family: Georgia, "Times New Roman", serif;
      font-size: 30px;
      font-weight: 500;
      margin: 12px 0 8px;
    }
    .bookbreaks-website-card p {
      color: #a3a9b8;
      font-size: 14px;
      line-height: 1.5;
      margin: 0;
    }
    .bookbreaks-website-card button {
      background: #1a1e28;
      border: 1px solid rgba(238, 240, 245, .12);
      border-radius: 8px;
      color: #d7dbe4;
      cursor: pointer;
      font-weight: 700;
      margin-top: 16px;
      padding: 11px 18px;
    }
    .bookbreaks-website-card button:focus-visible {
      outline: 2px solid #c8955a;
      outline-offset: 2px;
    }
  `;
  document.documentElement.append(style, overlay);

  const setBlocked = (blocked) => {
    overlay.style.display = blocked ? "flex" : "none";
  };

  overlay.querySelector("button").addEventListener("click", () => history.back());

  const checkAccess = () => {
    chrome.runtime.sendMessage({ type: "get-state" }, (response) => {
      if (chrome.runtime.lastError || !response?.state) {
        setBlocked(true);
        return;
      }
      setBlocked(response.videoBlocked && response.state.earnedSeconds <= 0);
    });
  };

  checkAccess();
  setInterval(() => {
    chrome.runtime.sendMessage({ type: "consume-website-second" }, (response) => {
      if (chrome.runtime.lastError || !response) return;
      setBlocked(response.videoBlocked && response.earnedSeconds <= 0);
    });
  }, 1000);
})();
