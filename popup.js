const timerElement = document.getElementById("timer");
const earnedElement = document.getElementById("earned");
const durationInput = document.getElementById("duration");
const startButton = document.getElementById("start");
const pauseButton = document.getElementById("pause");
const stopButton = document.getElementById("stop");
const statusElement = document.getElementById("status");
const scheduleToggle = document.getElementById("schedule-toggle");
const schedulePanel = document.getElementById("schedule-panel");
const scheduleEnabled = document.getElementById("schedule-enabled");
const scheduleStart = document.getElementById("schedule-start");
const scheduleEnd = document.getElementById("schedule-end");
const saveSchedule = document.getElementById("save-schedule");
const scheduleStatus = document.getElementById("schedule-status");
const siteForm = document.getElementById("site-form");
const siteInput = document.getElementById("site-input");
const siteList = document.getElementById("site-list");
const siteStatus = document.getElementById("site-status");

const formatTime = (seconds) => {
  const minutes = Math.floor(seconds / 60);
  const remainder = seconds % 60;
  return `${minutes}:${String(remainder).padStart(2, "0")}`;
};

const send = (type, extra = {}) => new Promise((resolve) => {
  chrome.runtime.sendMessage({ type, ...extra }, resolve);
});

const normalizeSite = (value) => {
  const input = value.trim();
  if (!input) return null;
  try {
    const url = new URL(/^[a-zA-Z][a-zA-Z\d+.-]*:/.test(input) ? input : `https://${input}`);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return null;
    return url.hostname.toLowerCase() || null;
  } catch {
    return null;
  }
};

const sitePermissionPatterns = (site) => [
  `http://*.${site}/*`,
  `https://*.${site}/*`
];

const render = (state) => {
  const { reading, earnedSeconds, schedule } = state;
  const editingDuration = document.activeElement === durationInput;
  const editingSchedule = [scheduleEnabled, scheduleStart, scheduleEnd].includes(document.activeElement);
  timerElement.textContent = formatTime(reading.remainingSeconds);
  earnedElement.textContent = formatTime(earnedSeconds);
  if (!editingDuration) {
    durationInput.value = Math.round(reading.durationSeconds / 60);
  }
  startButton.hidden = reading.isRunning;
  pauseButton.hidden = !reading.isRunning;
  durationInput.disabled = reading.isRunning;
  statusElement.textContent = earnedSeconds > 0
    ? "Your earned time is ready for videos and blocked websites."
    : "Videos and blocked websites stay restricted until you earn time.";
  if (!editingSchedule) {
    scheduleEnabled.checked = schedule.enabled;
    scheduleStart.value = schedule.start;
    scheduleEnd.value = schedule.end;
  }
  scheduleStatus.textContent = schedule.enabled
    ? `Videos restricted from ${schedule.start} to ${schedule.end}.`
    : "Off: videos are restricted all day.";
};

const refresh = async () => {
  const response = await send("get-state");
  if (response?.state) {
    render(response.state);
  }
};

const renderBlockedSites = (sites) => {
  siteList.replaceChildren();
  siteStatus.textContent = sites.length ? "" : "No websites added yet.";
  for (const site of sites) {
    const item = document.createElement("li");
    const label = document.createElement("span");
    const removeButton = document.createElement("button");
    label.textContent = site;
    removeButton.className = "secondary remove-site";
    removeButton.type = "button";
    removeButton.textContent = "Remove";
    removeButton.setAttribute("aria-label", `Remove ${site} from blocked websites`);
    removeButton.dataset.site = site;
    item.append(label, removeButton);
    siteList.append(item);
  }
};

startButton.addEventListener("click", async () => {
  const response = await send("start");
  if (response?.state) render(response.state);
});

pauseButton.addEventListener("click", async () => {
  const response = await send("pause");
  if (response?.state) render(response.state);
});

stopButton.addEventListener("click", async () => {
  const response = await send("stop");
  if (response?.state) render(response.state);
});

durationInput.addEventListener("change", async () => {
  const minutes = Math.min(120, Math.max(1, Number(durationInput.value) || 25));
  durationInput.value = minutes;
  const response = await send("set-duration", { seconds: minutes * 60 });
  if (response?.state) render(response.state);
  if (response?.error) statusElement.textContent = response.error;
});

scheduleToggle.addEventListener("click", () => {
  schedulePanel.hidden = !schedulePanel.hidden;
});

saveSchedule.addEventListener("click", async () => {
  const response = await send("set-schedule", {
    enabled: scheduleEnabled.checked,
    start: scheduleStart.value,
    end: scheduleEnd.value
  });
  if (response?.state) {
    render(response.state);
  }
  if (response?.error) {
    scheduleStatus.textContent = response.error;
  }
});

siteForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const site = normalizeSite(siteInput.value);
  if (!site) {
    siteStatus.textContent = "Enter a valid website, such as example.com.";
    return;
  }

  let permissionGranted;
  try {
    permissionGranted = await chrome.permissions.request({ origins: sitePermissionPatterns(site) });
  } catch (error) {
    siteStatus.textContent = error.message || "Could not request access to that website.";
    return;
  }
  if (!permissionGranted) {
    siteStatus.textContent = "Allow site access so BookBreaks can count your reading time there.";
    return;
  }

  const response = await send("add-blocked-site", { site });
  if (response?.sites) renderBlockedSites(response.sites);
  if (response?.error) {
    siteStatus.textContent = response.error;
  } else {
    siteInput.value = "";
    siteInput.focus();
  }
});

siteList.addEventListener("click", async (event) => {
  const button = event.target.closest("button[data-site]");
  if (!button) return;

  const response = await send("remove-blocked-site", { site: button.dataset.site });
  if (response?.sites) renderBlockedSites(response.sites);
  if (response?.error) siteStatus.textContent = response.error;
});

send("get-blocked-sites").then((response) => {
  if (response?.sites) renderBlockedSites(response.sites);
  if (response?.error) siteStatus.textContent = response.error;
});

refresh();
setInterval(refresh, 1000);
