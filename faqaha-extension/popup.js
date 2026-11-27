// The toolbar button: on a supported site it opens (or closes) the tool and the popup closes itself;
// anywhere else it lists the sites the extension works on.
const SITES = [
  { re: /^https:\/\/(ar\.)?lib\.eshia\.ir\//, file: 'tool.js' },
  { re: /^https:\/\/(www\.)?sistani\.(org|com)\//, file: 'sistani.js' },
  { re: /^https:\/\/(www\.)?ablibrary\.net\//, file: 'ablibrary.js' },
  { re: /^https:\/\/books\.rafed\.net\//, file: 'rafed.js' },
  { re: /^https:\/\/(www\.)?shamela\.ws\//, file: 'shamela.js' },
];
document.getElementById('ver').textContent = 'الإصدار ' + chrome.runtime.getManifest().version;
const showList = () => { document.getElementById('busy').hidden = true; document.getElementById('list').hidden = false; };
document.addEventListener('click', e => {
  const b = e.target.closest('[data-open]'); if (!b) return;
  chrome.tabs.create({ url: b.dataset.open }); window.close();
});
(async () => {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    const site = tab && tab.url && SITES.find(s => s.re.test(tab.url));
    if (!site) { showList(); return; }
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: [site.file] });
    window.close();
  } catch (e) { showList(); }
})();
