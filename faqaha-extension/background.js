'use strict';

const VALID_HOST_RE = /(^|\.)eshia\.ir$|^(localhost|127\.0\.0\.1)$/;

function isSupportedUrl(urlStr) {
  if (!urlStr) return false;
  try {
    const url = new URL(urlStr);
    return (url.protocol === 'http:' || url.protocol === 'https:') && VALID_HOST_RE.test(url.hostname);
  } catch {
    return false;
  }
}

chrome.action.onClicked.addListener(async (tab) => {
  if (tab && tab.id && isSupportedUrl(tab.url)) {
    try {
      await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        files: ['content.js']
      });
    } catch (err) {
      console.error('Failed to execute content.js:', err);
    }
  } else {
    const newTab = await chrome.tabs.create({ url: 'https://ar.lib.eshia.ir/' });
    const listener = (tabId, changeInfo) => {
      if (tabId === newTab.id && changeInfo.status === 'complete') {
        chrome.tabs.onUpdated.removeListener(listener);
        chrome.scripting.executeScript({
          target: { tabId: newTab.id },
          files: ['content.js']
        }).catch(() => {});
      }
    };
    chrome.tabs.onUpdated.addListener(listener);
  }
});
