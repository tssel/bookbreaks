const DEFAULT_STATE = {
  earnedSeconds: 0,
  reading: {
    durationSeconds: 1500,
    remainingSeconds: 1500,
    isRunning: false,
    startedAt: null
  },
  schedule: {
    enabled: false,
    configured: false,
    start: "09:00",
    end: "17:00",
    pending: null
  }
};
const MAX_BLOCKED_SITES = 1000;
const BLOCKED_SITE_RULE_ID_START = 1;
const WEBSITE_CONTENT_SCRIPT_ID = "bookbreaks-website-guard";
let oldWebsiteBlockingRulesCleared = false;
let oldWebsiteBlockingRulesPromise = null;

const getState = async () => {
  const stored = await chrome.storage.local.get("state");
  const state = stored.state ? normalizeState(stored.state) : DEFAULT_STATE;
  if (state.schedule.pending) {
    state.schedule = {
      ...state.schedule.pending,
      configured: true,
      pending: null
    };
    await saveState(state);
  }
  return state;
};

const normalizeState = (state) => ({
  earnedSeconds: Math.max(0, Number(state.earnedSeconds) || 0),
  reading: {
    durationSeconds: Math.max(60, Number(state.reading?.durationSeconds) || 1500),
    remainingSeconds: Math.max(0, Number(state.reading?.remainingSeconds) || 0),
    isRunning: Boolean(state.reading?.isRunning),
    startedAt: state.reading?.startedAt || null
  },
  schedule: {
    enabled: Boolean(state.schedule?.enabled),
    configured: Boolean(state.schedule?.configured),
    start: validTime(state.schedule?.start) ? state.schedule.start : "09:00",
    end: validTime(state.schedule?.end) ? state.schedule.end : "17:00",
    pending: state.schedule?.pending || null
  }
});

const validTime = (value) => typeof value === "string" && /^\d{2}:\d{2}$/.test(value)
  && Number(value.slice(0, 2)) < 24 && Number(value.slice(3)) < 60;

const scheduleIsActive = (schedule) => {
  if (!schedule.enabled) return true;
  const now = new Date();
  const current = now.getHours() * 60 + now.getMinutes();
  const start = Number(schedule.start.slice(0, 2)) * 60 + Number(schedule.start.slice(3));
  const end = Number(schedule.end.slice(0, 2)) * 60 + Number(schedule.end.slice(3));
  if (start === end) return true;
  return start < end ? current >= start && current < end : current >= start || current < end;
};

const scheduleNextTransition = async (schedule) => {
  await chrome.alarms.clear("schedule-transition");
  if (!schedule.enabled || schedule.start === schedule.end) return;

  const active = scheduleIsActive(schedule);
  const transitionTime = active ? schedule.end : schedule.start;
  const nextTransition = new Date();
  nextTransition.setHours(Number(transitionTime.slice(0, 2)), Number(transitionTime.slice(3)), 0, 0);
  if (nextTransition <= new Date()) {
    nextTransition.setDate(nextTransition.getDate() + 1);
  }
  await chrome.alarms.create("schedule-transition", { when: nextTransition.getTime() });
};

const videoBlocked = (state) => scheduleIsActive(state.schedule);

const saveState = (state) => chrome.storage.local.set({ state });

const normalizeBlockedSite = (value) => {
  const input = String(value || "").trim();
  if (!input) return null;

  let url;
  try {
    url = new URL(/^[a-zA-Z][a-zA-Z\d+.-]*:/.test(input) ? input : `https://${input}`);
  } catch {
    return null;
  }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
    return null;
  }
  return url.hostname.toLowerCase() || null;
};

const sitePermissionPatterns = (site) => [
  `http://*.${site}/*`,
  `https://*.${site}/*`
];

const getBlockedSites = async () => {
  const stored = await chrome.storage.local.get("blockedSites");
  return Array.isArray(stored.blockedSites) ? stored.blockedSites : [];
};

let pendingSiteFinalization = null;
const finalizePendingBlockedSite = (expectedSite) => {
  if (pendingSiteFinalization) return pendingSiteFinalization;
  pendingSiteFinalization = (async () => {
    const stored = await chrome.storage.local.get(["blockedSites", "pendingBlockedSite"]);
    const site = stored.pendingBlockedSite;
    const sites = Array.isArray(stored.blockedSites) ? stored.blockedSites : [];
    if (typeof site !== "string") {
      if (expectedSite && sites.includes(expectedSite)) return { sites };
      return { sites, error: "No website is waiting to be added." };
    }
    if (expectedSite && site !== expectedSite) {
      return { sites, error: "No website is waiting to be added." };
    }
    if (!await chrome.permissions.contains({ origins: sitePermissionPatterns(site) })) {
      return { sites, pending: true };
    }
    if (sites.includes(site)) {
      await chrome.storage.local.set({ pendingBlockedSite: null });
      return { sites };
    }
    if (sites.length >= MAX_BLOCKED_SITES) {
      await chrome.storage.local.set({ pendingBlockedSite: null });
      return { sites, error: "Your blocked website list is full." };
    }

    const nextSites = [...sites, site];
    await syncWebsiteContentScript(nextSites);
    await injectWebsiteGuardIntoOpenTabs(site);
    await chrome.storage.local.set({
      blockedSites: nextSites,
      pendingBlockedSite: null
    });
    return { sites: nextSites };
  })().finally(() => {
    pendingSiteFinalization = null;
  });
  return pendingSiteFinalization;
};

chrome.permissions.onAdded.addListener(() => {
  finalizePendingBlockedSite().catch((error) => console.error("BookBreaks site access:", error));
});

const clearOldWebsiteBlockingRules = () => {
  if (oldWebsiteBlockingRulesCleared) return Promise.resolve();
  if (!oldWebsiteBlockingRulesPromise) {
    oldWebsiteBlockingRulesPromise = (async () => {
      const existingRules = await chrome.declarativeNetRequest.getDynamicRules();
      const ruleIds = existingRules
        .filter(({ id }) => id >= BLOCKED_SITE_RULE_ID_START && id < BLOCKED_SITE_RULE_ID_START + MAX_BLOCKED_SITES)
        .map(({ id }) => id);
      if (ruleIds.length) {
        await chrome.declarativeNetRequest.updateDynamicRules({ removeRuleIds: ruleIds });
      }
      oldWebsiteBlockingRulesCleared = true;
    })().finally(() => {
      oldWebsiteBlockingRulesPromise = null;
    });
  }
  return oldWebsiteBlockingRulesPromise;
};

const syncWebsiteContentScript = async (sites) => {
  const registrations = await chrome.scripting.getRegisteredContentScripts({
    ids: [WEBSITE_CONTENT_SCRIPT_ID]
  });
  if (registrations.length) {
    await chrome.scripting.unregisterContentScripts({ ids: [WEBSITE_CONTENT_SCRIPT_ID] });
  }
  if (sites.length) {
    await chrome.scripting.registerContentScripts([{
      id: WEBSITE_CONTENT_SCRIPT_ID,
      matches: sites.flatMap(sitePermissionPatterns),
      js: ["website-content.js"],
      runAt: "document_idle",
      persistAcrossSessions: true
    }]);
  }
};

const injectWebsiteGuardIntoOpenTabs = async (site) => {
  const tabs = await chrome.tabs.query({ url: sitePermissionPatterns(site) });
  for (const tab of tabs) {
    if (tab.id !== undefined) {
      await injectWebsiteGuard(tab.id);
    }
  }
};

const injectWebsiteGuardIntoAllOpenTabs = async (sites) => {
  for (const site of sites) {
    await injectWebsiteGuardIntoOpenTabs(site);
  }
};

const injectWebsiteGuard = (tabId) => chrome.scripting.executeScript({
  target: { tabId },
  files: ["website-content.js"]
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.status !== "loading" && !changeInfo.url) return;

  const injectIfBlockedSite = async () => {
    let hostname;
    try {
      hostname = new URL(tab.url || changeInfo.url).hostname.toLowerCase();
    } catch {
      return;
    }
    const sites = await getBlockedSites();
    if (sites.some((site) => hostname === site || hostname.endsWith(`.${site}`))) {
      await injectWebsiteGuard(tabId);
    }
  };
  injectIfBlockedSite().catch((error) => console.error("BookBreaks site guard:", error));
});

const currentReading = (reading) => {
  if (!reading.isRunning || !reading.startedAt) {
    return reading;
  }

  const elapsed = Math.floor((Date.now() - reading.startedAt) / 1000);
  return {
    ...reading,
    remainingSeconds: Math.max(0, reading.remainingSeconds - elapsed),
    startedAt: Date.now()
  };
};

const updateTimer = async () => {
  const state = await getState();
  const reading = currentReading(state.reading);

  if (reading.isRunning && reading.remainingSeconds === 0) {
    const nextState = {
      earnedSeconds: state.earnedSeconds + reading.durationSeconds,
      reading: {
        ...reading,
        isRunning: false,
        startedAt: null,
        remainingSeconds: reading.durationSeconds
      }
    };
    await saveState(nextState);
    return;
  }

  if (reading.isRunning) {
    await saveState({ ...state, reading });
  }
};

chrome.runtime.onInstalled.addListener(async () => {
  const state = await getState();
  await saveState(state);
  const sites = await getBlockedSites();
  await syncWebsiteContentScript(sites);
  await injectWebsiteGuardIntoAllOpenTabs(sites);
  await finalizePendingBlockedSite();
  const updatedSites = await getBlockedSites();
  await syncWebsiteContentScript(updatedSites);
  await clearOldWebsiteBlockingRules();
  await scheduleNextTransition(state.schedule);
  chrome.alarms.create("reading-timer", { periodInMinutes: 0.5 });
});

chrome.runtime.onStartup.addListener(async () => {
  chrome.alarms.create("reading-timer", { periodInMinutes: 0.5 });
  const state = await getState();
  const sites = await getBlockedSites();
  await syncWebsiteContentScript(sites);
  await injectWebsiteGuardIntoAllOpenTabs(sites);
  await finalizePendingBlockedSite();
  const updatedSites = await getBlockedSites();
  await syncWebsiteContentScript(updatedSites);
  await clearOldWebsiteBlockingRules();
  await scheduleNextTransition(state.schedule);
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === "schedule-transition") {
    const updateSchedule = async () => {
      const state = await getState();
      await clearOldWebsiteBlockingRules();
      await scheduleNextTransition(state.schedule);
    };
    updateSchedule().catch((error) => console.error("BookBreaks schedule:", error));
    return;
  }
  updateTimer();
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  (async () => {
    await clearOldWebsiteBlockingRules();
    const state = await getState();

    if (message.type === "get-state") {
      const reading = currentReading(state.reading);
      if (reading.isRunning && reading.remainingSeconds === 0) {
        const completedState = {
          earnedSeconds: state.earnedSeconds + reading.durationSeconds,
          reading: {
            ...reading,
            isRunning: false,
            startedAt: null,
            remainingSeconds: reading.durationSeconds
          }
        };
        await saveState(completedState);
        sendResponse({
          state: completedState,
          videoBlocked: videoBlocked(completedState)
        });
        return;
      }
      const currentState = { ...state, reading };
      sendResponse({ state: currentState, videoBlocked: videoBlocked(currentState) });
      return;
    }

    if (message.type === "get-blocked-sites") {
      const stored = await chrome.storage.local.get("pendingBlockedSite");
      if (typeof stored.pendingBlockedSite === "string") {
        if (await chrome.permissions.contains({ origins: sitePermissionPatterns(stored.pendingBlockedSite) })) {
          await finalizePendingBlockedSite(stored.pendingBlockedSite);
        } else {
          await chrome.storage.local.set({ pendingBlockedSite: null });
        }
      }
      sendResponse({ sites: await getBlockedSites() });
      return;
    }

    if (message.type === "set-schedule") {
      if (!validTime(message.start) || !validTime(message.end)) {
        sendResponse({ error: "Choose valid start and end times." });
        return;
      }

      const nextSchedule = {
        enabled: Boolean(message.enabled),
        start: message.start,
        end: message.end
      };
      const nextState = {
        ...state,
        schedule: { ...nextSchedule, configured: true, pending: null }
      };
      await saveState(nextState);
      await scheduleNextTransition(nextState.schedule);
      sendResponse({ state: nextState, videoBlocked: videoBlocked(nextState) });
      return;
    }

    if (message.type === "prepare-blocked-site") {
      const site = normalizeBlockedSite(message.site);
      if (!site) {
        sendResponse({ error: "Enter a valid website, such as example.com." });
        return;
      }

      const sites = await getBlockedSites();
      if (sites.includes(site)) {
        sendResponse({ sites, error: "That website is already on your list." });
        return;
      }
      if (sites.length >= MAX_BLOCKED_SITES) {
        sendResponse({ sites, error: "Your blocked website list is full." });
        return;
      }
      await chrome.storage.local.set({ pendingBlockedSite: site });
      if (await chrome.permissions.contains({ origins: sitePermissionPatterns(site) })) {
        sendResponse(await finalizePendingBlockedSite(site));
        return;
      }
      sendResponse({ prepared: true, sites });
      return;
    }

    if (message.type === "complete-blocked-site") {
      sendResponse(await finalizePendingBlockedSite(normalizeBlockedSite(message.site)));
      return;
    }

    if (message.type === "cancel-pending-blocked-site") {
      const stored = await chrome.storage.local.get("pendingBlockedSite");
      if (stored.pendingBlockedSite === normalizeBlockedSite(message.site)) {
        await chrome.storage.local.set({ pendingBlockedSite: null });
      }
      sendResponse({ ok: true });
      return;
    }

    if (message.type === "remove-blocked-site") {
      const site = normalizeBlockedSite(message.site);
      const sites = await getBlockedSites();
      if (!site || !sites.includes(site)) {
        sendResponse({ sites, error: "That website is not on your list." });
        return;
      }

      const nextSites = sites.filter((blockedSite) => blockedSite !== site);
      await syncWebsiteContentScript(nextSites);
      await chrome.storage.local.set({ blockedSites: nextSites });
      await chrome.permissions.remove({ origins: sitePermissionPatterns(site) });
      sendResponse({ sites: nextSites });
      return;
    }

    if (message.type === "set-duration") {
      const durationSeconds = Math.max(60, Math.min(7200, Number(message.seconds) || 1500));
      const reading = currentReading(state.reading);
      if (reading.isRunning) {
        sendResponse({ error: "Pause the timer before changing its length." });
        return;
      }
      const elapsed = reading.durationSeconds - reading.remainingSeconds;
      const nextReading = {
        ...reading,
        durationSeconds,
        remainingSeconds: Math.max(0, durationSeconds - elapsed)
      };
      await saveState({ ...state, reading: nextReading });
      sendResponse({ state: { ...state, reading: nextReading } });
      return;
    }

    if (message.type === "start" || message.type === "pause") {
      const reading = currentReading(state.reading);
      const isRunning = message.type === "start";
      const nextReading = {
        ...reading,
        isRunning,
        startedAt: isRunning ? Date.now() : null
      };
      await saveState({ ...state, reading: nextReading });
      sendResponse({ state: { ...state, reading: nextReading } });
      return;
    }

    if (message.type === "stop") {
      const reading = currentReading(state.reading);
      const readSeconds = reading.durationSeconds - reading.remainingSeconds;
      const nextState = {
        earnedSeconds: state.earnedSeconds + Math.max(0, readSeconds),
        reading: {
          ...reading,
          isRunning: false,
          startedAt: null,
          remainingSeconds: reading.durationSeconds
        }
      };
      await saveState(nextState);
      sendResponse({ state: nextState });
      return;
    }

    if (message.type === "consume-website-second") {
      let hostname = "";
      try {
        hostname = new URL(sender.url || sender.tab?.url).hostname.toLowerCase();
      } catch {
        hostname = "";
      }
      const sites = await getBlockedSites();
      const isBlockedSite = sites.some((site) => hostname === site || hostname.endsWith(`.${site}`));
      if (!isBlockedSite) {
        sendResponse({ earnedSeconds: state.earnedSeconds, videoBlocked: false });
        return;
      }
    }

    if (message.type === "consume-watch-second" || message.type === "consume-website-second") {
      if (!videoBlocked(state)) {
        sendResponse({ earnedSeconds: state.earnedSeconds, videoBlocked: false });
        return;
      }
      if (state.earnedSeconds <= 0) {
        sendResponse({ earnedSeconds: 0, videoBlocked: true });
        return;
      }
      const earnedSeconds = Math.max(0, state.earnedSeconds - 1);
      const nextState = { ...state, earnedSeconds };
      await saveState(nextState);
      sendResponse({ earnedSeconds, videoBlocked: true });
    }
  })().catch((error) => {
    console.error("BookBreaks:", error);
    sendResponse({ error: "Something went wrong. Please try again." });
  });

  return true;
});
