// مستخرج النصوص (الفقاهة + موقع السيد السيستاني) — background service worker
// The toolbar button opens popup.html, which opens the tool on a supported site or lists the sites.
const LIB = /^https:\/\/(ar\.)?lib\.eshia\.ir\//; /*TEST_HOSTS*/

const SIS = /^https:\/\/(www\.)?sistani\.(org|com)\//;
const ABL = /^https:\/\/(www\.)?ablibrary\.net\//;
const RFD = /^https:\/\/books\.rafed\.net\//;
const SHM = /^https:\/\/(www\.)?shamela\.ws\//;

// Toolbar button (or Alt+Shift+F): open/close the panel on a library page or a sistani.org page,
// or open the library if the current tab is somewhere else.
async function openTool(tab) {
  if (tab && tab.url && SIS.test(tab.url)) {
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['sistani.js'] });
    return;
  }
  if (tab && tab.url && ABL.test(tab.url)) {
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['ablibrary.js'] });
    return;
  }
  if (tab && tab.url && RFD.test(tab.url)) {
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['rafed.js'] });
    return;
  }
  if (tab && tab.url && SHM.test(tab.url)) {
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['shamela.js'] });
    return;
  }
  if (!tab || !tab.url || !LIB.test(tab.url)) {
    await chrome.tabs.create({ url: 'https://ar.lib.eshia.ir/' });
    return;
  }
  // The tool keeps its state between clicks: running it again toggles the panel.
  await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['tool.js'] });
}
// Alt+Shift+S: the Sistani tool on a sistani.org tab, otherwise open the site's fatwa books
chrome.commands.onCommand.addListener(async (cmd, tab) => {
  if (cmd !== 'open-sistani') return;
  if (tab && tab.url && SIS.test(tab.url)) await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['sistani.js'] });
  else await chrome.tabs.create({ url: 'https://www.sistani.org/arabic/book/fatwa/' });
});
chrome.action.onClicked.addListener(openTool);

// Saving through Chrome's own downloads, so the log can later show the file in its folder.
function waitDone(id) {
  return new Promise(resolve => {
    const check = async () => {
      const [it] = await chrome.downloads.search({ id });
      if (it && it.state !== 'in_progress') { chrome.downloads.onChanged.removeListener(onChange); resolve(it); }
    };
    const onChange = d => { if (d.id === id && d.state) check(); };
    chrome.downloads.onChanged.addListener(onChange);
    check();
  });
}
async function doDownload(m) {
  const id = await chrome.downloads.download({ url: m.url, filename: m.filename, saveAs: false, conflictAction: 'uniquify' });
  const it = await waitDone(id);
  if (it.state !== 'complete') return { ok: false, error: it.error || it.state };
  return { ok: true, id, path: it.filename };
}
async function doShow(id) {
  // Chrome rechecks whether the file still exists when search() is called and reports
  // the result through onChanged, so give that check a moment before deciding.
  let [it] = await chrome.downloads.search({ id });
  if (!it) return { ok: false, reason: 'unknown' };
  if (it.exists) {
    await new Promise(done => {
      const l = d => { if (d.id === id && d.exists) { chrome.downloads.onChanged.removeListener(l); done(); } };
      chrome.downloads.onChanged.addListener(l);
      setTimeout(() => { chrome.downloads.onChanged.removeListener(l); done(); }, 900);
    });
    [it] = await chrome.downloads.search({ id });
    if (!it) return { ok: false, reason: 'unknown' };
  }
  if (!it.exists) return { ok: false, reason: 'missing' };
  chrome.downloads.show(id);
  return { ok: true };
}
chrome.runtime.onMessage.addListener((m, sender, send) => {
  const fail = e => send({ ok: false, error: String((e && e.message) || e) });
  if (m && m.type === 'download') { doDownload(m).then(send, fail); return true; }
  if (m && m.type === 'show') { doShow(m.id).then(send, fail); return true; }
  return false;
});
