(() => {
'use strict';
const VERSION = (() => { try { return chrome.runtime.getManifest().version; } catch (e) { return '3.6.1'; } })();
const APP = 'مستخرج النصوص (المكتبة الشاملة)';

/* ───────── single instance / upgrade over an older version ───────── */
if (window.__shamelaTool) {
  if (window.__shamelaTool.version === VERSION) { window.__shamelaTool.toggle(); return; }
  try { window.__shamelaTool.destroy && window.__shamelaTool.destroy(); } catch (e) {}
  const old = document.getElementById('shamela-tool-host'); if (old) old.remove();
  delete window.__shamelaTool;
}
const HOST_OK = /(^|\.)shamela\.ws$/.test(location.hostname) || /^(localhost|127\.0\.0\.1)$/.test(location.hostname);
/* running as the Chrome extension? (content-script world has chrome.runtime.id) */
const EXT = !!(typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.id);
const extMsg = m => new Promise(res => {
  try { chrome.runtime.sendMessage(m, r => { const err = chrome.runtime.lastError; res(err ? { ok: false, error: err.message } : (r || { ok: false, error: 'no reply' })); }); }
  catch (e) { res({ ok: false, error: e.message }); }
});
if (!HOST_OK) { alert('افتح أي صفحة من المكتبة الشاملة (shamela.ws) أولاً، ثم اضغط زر الأداة مرة أخرى.'); return; }
const SITE = location.hostname.endsWith('shamela.ws') ? location.origin : 'https://shamela.ws';
/* ───────── storage ───────── */
const IDB = {
  _db: null,
  open() {
    return this._db || (this._db = new Promise((res, rej) => {
      const r = indexedDB.open('shamela-tool', 1);
      r.onupgradeneeded = () => { const d = r.result; d.createObjectStore('pages'); d.createObjectStore('kv'); };
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    }));
  },
  async _req(store, mode, fn) {
    const db = await this.open();
    return new Promise((res, rej) => {
      const tx = db.transaction(store, mode);
      const req = fn(tx.objectStore(store));
      let out;
      if (req) req.onsuccess = () => { out = req.result; };
      tx.oncomplete = () => res(out);
      tx.onerror = () => rej(tx.error);
      tx.onabort = () => rej(tx.error);
    });
  },
  get(s, k) { return this._req(s, 'readonly', st => st.get(k)); },
  set(s, k, v) { return this._req(s, 'readwrite', st => st.put(v, k)); },
  async prefix(s, p) {
    const range = IDBKeyRange.bound(p, p + '\uffff');
    const [keys, vals] = await Promise.all([
      this._req(s, 'readonly', st => st.getAllKeys(range)),
      this._req(s, 'readonly', st => st.getAll(range)),
    ]);
    const m = new Map(); keys.forEach((k, i) => m.set(k, vals[i])); return m;
  },
  async countPrefix(s, p) { return this._req(s, 'readonly', st => st.count(IDBKeyRange.bound(p, p + '\uffff'))); },
  del(s, k) { return this._req(s, 'readwrite', st => st.delete(k)); },
  setMany(s, list) { return this._req(s, 'readwrite', st => { list.forEach(([k, v]) => st.put(v, k)); }); },
  delPrefix(s, p) { return this._req(s, 'readwrite', st => st.delete(IDBKeyRange.bound(p, p + '\uffff'))); },
};
const pageKey = (id, vol, page) => `${id}|${vol}|${String(page).padStart(6, '0')}`;

const DEFAULTS = {
  nameTpl: '{title} - {author}{scope}', volSuffix: ' - ج{vol}',
  scope: 'all', split: 'single', subjSplit: 'single', subjMarks: false, dest: 'download', subfolder: true,
  markers: true, markerTpl: '===== الجزء {vol} - الصفحة {page} =====',
  footMode: 'page', footSep: '__________', remMode: 'page', remSep: '———— الشرح ————', stripTashkeel: false,
  header: true, blankLine: true, bom: false, eol: 'lf',
  workers: 4, delayMs: 80, retries: 4, batch: 5, _v: 1,
  folds: { save: false, fmt: false, net: false },
};
let S;
try { S = Object.assign({}, DEFAULTS, JSON.parse(localStorage.getItem('shamela-settings') || '{}')); } catch (e) { S = Object.assign({}, DEFAULTS); }
const saveSettings = () => { try { localStorage.setItem('shamela-settings', JSON.stringify(S)); } catch (e) {} };

/* ───────── timers that keep running in a background tab ─────────
   Chrome slows setTimeout in hidden tabs (after ~5 minutes to once a minute).
   Timers inside a Worker are not slowed, so waits are done there. */
const TIMER = { mode: 'worker' };
const sleep = (() => {
  let w = null, seq = 0; const pending = new Map();
  const fallbackAll = () => { pending.forEach(r => setTimeout(r, 0)); pending.clear(); w = null; TIMER.mode = 'main'; };
  try {
    const src = 'onmessage=function(e){setTimeout(function(){postMessage(e.data.id)},e.data.ms)}';
    w = new Worker(URL.createObjectURL(new Blob([src], { type: 'text/javascript' })));
    w.onmessage = e => { const r = pending.get(e.data); if (r) { pending.delete(e.data); r(); } };
    w.onerror = fallbackAll;
  } catch (e) { w = null; TIMER.mode = 'main'; }
  return ms => new Promise(r => {
    if (!w || ms <= 0) { setTimeout(r, Math.max(0, ms)); return; }
    const id = ++seq; pending.set(id, r); w.postMessage({ id, ms });
  });
})();

/* ───────── the site's pages: plain HTML (the sections' book lists, the book card, one page per request) ───────── */
const UTF8 = new TextDecoder('utf-8');
const NET = { penalty: 0 };
async function getRaw(url, opts, retries) {
  let err;
  for (let a = 0; a < Math.max(1, retries); a++) {
    if (NET.penalty) await sleep(NET.penalty);
    const ac = new AbortController(), tm = setTimeout(() => ac.abort(), 60000);   // a stalled connection never hangs the run
    try {
      const r = await fetch(url, Object.assign({ signal: ac.signal }, opts));
      if (r.status === 404) { NET.penalty = NET.penalty > 200 ? Math.floor(NET.penalty / 2) : 0; return null; }
      if (!r.ok) { const e = new Error(r.status === 403 || r.status === 429 ? `HTTP ${r.status} (الموقع رفض الطلب؛ خفّف السرعة أو انتظر قليلاً)` : 'HTTP ' + r.status); e.http = r.status; throw e; }
      const ct = r.headers.get('content-type') || '', u8 = new Uint8Array(await r.arrayBuffer());
      NET.penalty = NET.penalty > 200 ? Math.floor(NET.penalty / 2) : 0;   // halves with every good answer
      return { ct, u8 };
    } catch (e) { err = e.name === 'AbortError' ? new Error('لم يردّ الموقع خلال دقيقة') : e; NET.penalty = Math.min(8000, NET.penalty ? NET.penalty * 2 : 500); await sleep(1500 * (a + 1)); }
    finally { clearTimeout(tm); }
  }
  throw new Error(err ? err.message : 'فشل الجلب');
}
async function getDoc(url, retries = S.retries) {
  const r = await getRaw(url, { credentials: 'same-origin', cache: 'no-store' }, retries);   // always from the site: a page from Chrome's cache would make the speed control think the site is 50 times faster
  return r ? new DOMParser().parseFromString(UTF8.decode(r.u8), 'text/html') : null;
}
const AR = { '٠': 0, '١': 1, '٢': 2, '٣': 3, '٤': 4, '٥': 5, '٦': 6, '٧': 7, '٨': 8, '٩': 9 };
const toLatin = s => String(s == null ? '' : s).replace(/[٠-٩]/g, d => AR[d]);
const clean = s => String(s || '').replace(/[‌-‏‪-‮⁦-⁩﻿]/g, '').replace(/ /g, ' ');
const oneLine = s => clean(s).replace(/\s+/g, ' ').trim();
/* «/book/1028/14» → 14 (the site's own running number of a page, over all volumes) */
const pageOfHref = h => { const m = String(h || '').match(/\/book\/\d+\/(\d+)/); return m ? +m[1] : 0; };
const firstNum = v => { const m = toLatin(v).match(/\d+/); return m ? +m[0] : 0; };

/* ───────── page text ───────── */
const RV = 1;
const tidy = t => t.split('\n').map(l => l.replace(/[ \t ]+/g, ' ').trim()).join('\n').replace(/\n{3,}/g, '\n\n').trim();
/* a block's text, its <br> as line breaks, without the site's copy buttons */
function textOf(el) {
  const c = el.cloneNode(true), d = el.ownerDocument;
  c.querySelectorAll('a.btn_tag, button, script, style, input').forEach(x => x.remove());
  c.querySelectorAll('img').forEach(im => im.replaceWith(d.createTextNode(' [صورة] ')));
  c.querySelectorAll('br').forEach(br => br.replaceWith(d.createTextNode('\n')));
  return clean(c.textContent).replace(/[ \t]*\n[ \t]*/g, '\n');
}
/* the page's text (div.nass), then its footnotes: what follows the dividing line (p.hamesh) */
const nassOf = doc => [...doc.querySelectorAll('div.nass[data-page-id]')].find(d => d.getAttribute('data-page-id'));
function pageText(doc) {
  const nass = nassOf(doc);
  if (!nass) return null;
  const label = toLatin(nass.getAttribute('data-page-num') || '').trim();
  const notes = !!nass.querySelector('.hamesh');
  const main = [], foot = []; let inFoot = false;
  for (const n of nass.childNodes) {
    if (n.nodeName === 'HR' && notes) { inFoot = true; continue; }
    const t = n.nodeType === 1 ? textOf(n) : n.nodeType === 3 ? clean(n.textContent) : '';
    if (t.trim()) (inFoot ? foot : main).push(t.trim());
  }
  const out = { b: tidy(main.join('\n')), r: '', f: tidy(foot.join('\n')), l: label === '0' ? '' : label, rv: RV };
  out.k = out.b || out.f ? 'text' : 'blank';
  return out;
}
/* a page's navigation: the book's first page, its last, and the «ج» menu (each volume's first page).
   The site's pager since December 2026: links titled «الصفحة الأولى» / «الصفحة الأخيرة»; before it: «<<» / «>>» buttons. */
function pageNav(doc) {
  const nav = { first: 0, last: 0, vols: [] };
  doc.querySelectorAll('a[href*="/book/"]').forEach(a => {
    const n = pageOfHref(a.getAttribute('href')); if (!n) return;
    const t = a.textContent.replace(/ /g, ' ').trim(), lab = (a.getAttribute('aria-label') || a.getAttribute('title') || '').trim();
    if ((lab === 'الصفحة الأولى' || (t === '<<' && a.classList.contains('btn-3d'))) && !nav.first) nav.first = n;
    if ((lab === 'الصفحة الأخيرة' || (t === '>>' && a.classList.contains('btn-3d'))) && !nav.last) nav.last = n;
  });
  const menus = [...doc.querySelectorAll('ul.dropdown-menu')].filter(m => m.querySelector('a[href*="/book/"]'));
  const menu = menus.find(m => /رقم الجزء/.test((m.querySelector('.dropdown-header') || {}).textContent || '') || m.closest('.pager')) || menus[0];
  if (menu) menu.querySelectorAll('a[href]').forEach(a => { const n = pageOfHref(a.getAttribute('href')); if (n && !nav.vols.some(v => v[1] === n)) nav.vols.push([oneLine(a.textContent), n]); });
  return nav;
}

/* ───────── books: one number per book; its volumes are ranges of the site's running page numbers ───────── */
/* the card's «فهرس الموضوعات»: { t, p (page), x (a closed branch the site sends when asked), k: [entries under it] } */
function tocList(ul) {
  const out = [];
  for (const li of ul.children) {
    if (li.tagName !== 'LI') continue;
    const e = { t: '', p: 0, x: null, k: [] };
    for (const c of li.children) {
      if (c.classList.contains('exp_bu')) e.x = c.getAttribute('data-id');             // <button> since December 2026, <a> before
      else if (c.tagName === 'A' && !e.t) { const p = pageOfHref(c.getAttribute('href')); if (p) { e.t = oneLine(c.textContent); e.p = p; } }
      else if (c.tagName === 'UL') e.k.push(...tocList(c));
    }
    if (e.t) out.push(e);
  }
  return out;
}
/* the book card, one detail a line («الناشر: …») */
function cardInfo(lines) {
  const c = { title: '', author: '', editors: [], pub: '', edition: '', year: '', parts: 0, pages: 0, rest: [] };
  for (const l of lines) {
    const i = l.indexOf(':'), k = i > 0 ? l.slice(0, i).trim() : '', v = i > 0 ? l.slice(i + 1).trim() : '';
    if (!k || k.split(/\s+/).length > 4 || k.startsWith('[')) { c.rest.push(l); continue; }
    if (k === 'الكتاب') c.title = v;
    else if (k === 'المؤلف') { c.author = v; c.rest.push(l); }
    else if (k === 'الناشر') c.pub = v;
    else if (k === 'الطبعة') c.edition = v;
    else if (/^(عام|سنة|تاريخ) (النشر|الطبع)$/.test(k)) c.year = v;
    else if (k === 'عدد الأجزاء') c.parts = firstNum(v);
    else if (k === 'عدد الصفحات') c.pages = firstNum(v);
    else if (k.startsWith('الطبعة ')) c.edition = k.slice(7).trim() + '، ' + v;
    else if (/المحقق|تحقيق|حققه|ضبط/.test(k)) c.editors.push(v);
    else c.rest.push(l);
  }
  return c;
}
const cardLines = el => textOf(el).split('\n').map(oneLine).filter(Boolean);
const BOOKC = {};                                          // book number → what its card and first page say
async function apiBook(id, retries = S.retries) {
  if (BOOKC[id]) return BOOKC[id];
  const doc = await getDoc(`${SITE}/book/${id}`, retries);
  if (!doc) return null;
  const head = doc.querySelector('section.page-head, section.page-header'), h1 = head && head.querySelector('h1'), nass = doc.querySelector('div.nass');
  if (!h1 || !nass) throw new Error('وصلت صفحة غير مفهومة من الموقع');
  const det = nass.querySelector('div[style*="line-height"]');
  const c = cardInfo(det ? cardLines(det) : []);
  let title = oneLine(h1.textContent);
  if (title.startsWith('كتاب ') && !c.title.startsWith('كتاب')) title = title.slice(5);   // the page heading adds «كتاب»
  const au = head.querySelector('a[href*="/author/"]'), cats = [...head.querySelectorAll('.breadcrumb a[href*="/category/"]')];
  const idx = nass.querySelector('.betaka-index > ul'), toc = idx ? tocList(idx) : [];
  const start = toc.length ? toc[0].p : 1;
  const pg = await getDoc(`${SITE}/book/${id}/${start}`, retries);
  if (!pg) throw new Error('لم يرسل الموقع أول صفحات الكتاب');
  const nav = pageNav(pg), here = nassOf(pg), pid = (here && +here.getAttribute('data-page-id')) || start;
  const first = Math.max(1, nav.first || Math.min(pid, start)), last = Math.max(nav.last || pid, pid, first);
  let vols = nav.vols.slice().sort((a, b) => a[1] - b[1]);
  if (!vols.length) vols = [['1', first]];
  vols[0][1] = Math.min(vols[0][1], first);
  const seen = new Set();
  const volumes = vols.map(([l, a], i) => {
    let lab = toLatin(l) || String(i + 1);
    if (seen.has(lab)) lab = `${lab} (${i + 1})`;
    seen.add(lab);
    const z = i + 1 < vols.length ? vols[i + 1][1] - 1 : last;
    return { l: lab, first: a, n: Math.max(1, z - a + 1) };
  });
  return (BOOKC[id] = {
    id: String(id), title: title || c.title, author: au ? oneLine(au.textContent) : c.author, pub: c.pub,
    print: c.edition ? 'الطبعة ' + c.edition : c.year ? 'سنة ' + c.year : '', editors: c.editors, rest: c.rest,
    cat: cats.length ? oneLine(cats[cats.length - 1].textContent) : '', toc, volumes,
  });
}
const goodRec = r => !!r && !r.e && r.rv === RV && (r.k === 'text' || (r.k === 'blank' && r.ok === 1));
/* a volume's «id»: the book number and the site's number of the volume's first page («1028@14») */
const vidOf = (b, vol) => (b.vids && b.vids[vol]) || `${b.id}@1`;
const splitVid = vid => { const [id, f] = String(vid).split('@'); return [id, +f || 1]; };
function workOf(d) {
  const vids = {}, vpages = {};
  d.volumes.forEach(v => { vids[v.l] = `${d.id}@${v.first}`; vpages[v.l] = v.n; });
  return { id: d.id, title: d.title || ('كتاب ' + d.id), author: d.author || '', pub: d.pub || '', print: d.print || '', cats: d.cat ? [d.cat] : [], src: 1,
    editors: d.editors, rest: d.rest, volumes: d.volumes.map(v => v.l), vids, vpages };
}
const WORKS = {};                                  // book number → book object, for the session (and from the queue)
async function bookWork(id, retries) {
  const d = await apiBook(id, retries);
  if (!d) return null;
  return (WORKS[d.id] = workOf(d));
}
async function volRange(id, vol) {
  const b = WORKS[id] || (state.book && state.book.id === id ? state.book : null) || await bookWork(id);
  if (!b) throw new Error('بيانات الكتاب غير متاحة، افتحه من جديد');
  return [1, Math.max(1, b.vpages[vol] || 1)];
}
/* pages of one volume (1 … n inside the volume), one request each (the site serves one page per request) */
async function fetchPages(vid, nums, retries = S.retries) {
  const [id, first] = splitVid(vid), out = new Map();
  for (const n of nums) {
    const doc = await getDoc(`${SITE}/book/${id}/${first + n - 1}`, retries);
    if (!doc) continue;
    const rec = pageText(doc);
    if (!rec) throw new Error('وصل رد غير مفهوم من الموقع');
    out.set(n, rec);
  }
  return out;
}
async function rawPage(vid, n) {
  const [id, first] = splitVid(vid);
  const r = await getRaw(`${SITE}/book/${id}/${first + n - 1}`, { credentials: 'same-origin' }, S.retries);
  return r ? UTF8.decode(r.u8) : null;
}
/* printed page numbers, learned from the pages themselves */
const LABELS = {};
async function getLabels(vid) {
  if (LABELS[vid]) return LABELS[vid];
  const saved = await IDB.get('kv', 'labels:' + vid);
  return (LABELS[vid] = saved || []);
}
const learnLabel = (vid, n, l) => { if (l) (LABELS[vid] = LABELS[vid] || [])[n] = l; };
const plab = (vid, n) => { const L = LABELS[vid]; return (L && L[n]) || String(n); };
const prng = (vid, a, z) => { const x = plab(vid, a), y = plab(vid, z); return x === y ? x : `${x}-${y}`; };
const pr = p => p.lf ? (p.lf === p.lt ? p.lf : `${p.lf}-${p.lt}`) : (p.from === p.to ? String(p.from) : `${p.from}-${p.to}`);
const withLabels = (b, p) => Object.assign(p, { lf: plab(vidOf(b, p.vol), p.from), lt: plab(vidOf(b, p.vol), p.to) });

/* a book number, or a link: shamela.ws/book/1028, …/book/1028/14 (a page), the old …/browse.php/book-1028/page-14 */
function parseRef(s) {
  s = toLatin((s || '').trim());
  if (/^\d+$/.test(s)) return { id: s };
  let u;
  try { u = new URL(s.includes('://') ? s : 'https://' + s); } catch (e) { return null; }
  if (!/(^|\.)shamela\.ws$/.test(u.hostname) && u.hostname !== location.hostname) return null;
  const m = decodeURIComponent(u.pathname).match(/\/book[-/](\d+)(?:\/(?:page-)?(\d+))?/);
  return m ? { id: m[1], pid: m[2] ? +m[2] : null } : null;
}
const TOC = {};

/* ───────── text formatting (o = a settings snapshot) ───────── */
const TASHKEEL = /[\u064B-\u065F\u0670\u06D6-\u06ED]/g;
const procBody = (t, o) => o.stripTashkeel ? t.replace(TASHKEEL, '') : t;
const procFoot = procBody;
const fill = (tpl, v) => String(tpl || '').replace(/\{(\w+)\}/g, (m, k) => (v[k] != null ? v[k] : m));
function formatPage(vol, page, rec, o, label) {
  const parts = [];
  if (o.markers) parts.push(fill(o.markerTpl, { vol, page: (rec && rec.l) || label || page, n: page }));
  if (!rec || rec.e || rec.k === 'broken') parts.push('[تعذّر جلب هذه الصفحة — الملف ناقص]');
  else if (rec.k === 'blank') parts.push('[صفحة فارغة في الأصل]');
  else {
    const b = procBody(rec.b || '', o);
    if (b) parts.push(b);
    if (o.remMode === 'page' && rec.r) { if (o.remSep) parts.push(o.remSep); parts.push(procBody(rec.r, o)); }
    if (o.footMode === 'page' && rec.f) { if (o.footSep) parts.push(o.footSep); parts.push(procFoot(rec.f, o)); }
  }
  return parts.join('\n');
}
const safeName = s => (s || 'book').replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ').replace(/\s+/g, ' ').trim().replace(/[. ]+$/, '').slice(0, 150) || 'book';
function scopeText(spec, o) {
  if (spec.scope === 'vols' && spec.vols.length && o.split !== 'perVol') return ' - ج' + spec.vols.join('،');
  if (spec.scope === 'subjects') {
    const n = (spec.subjects || []).length;
    if (!n || o.subjSplit === 'perSubject') return '';
    return n === 1 ? ' - ' + spec.subjects[0].label.slice(0, 90) : ` - ${n} مواضيع`;
  }
  if (spec.scope === 'range') return spec.range.label ? ' - ' + spec.range.label.slice(0, 90) : ` - ج${spec.range.vol} ص${pr(spec.range)}`;
  return '';
}
function scopeDesc(spec, book) {
  if (spec.scope === 'vols') return spec.vols.length === book.volumes.length ? 'كل الأجزاء' : (spec.vols.length === 1 ? 'الجزء ' : 'الأجزاء ') + spec.vols.join('، ');
  if (spec.scope === 'subjects') {
    const L = spec.subjects || [];
    return L.length === 1 ? `«${L[0].label}»، الجزء ${L[0].vol}، الصفحات ${pr(L[0])}` : `${L.length} مواضيع من الفهرس`;
  }
  if (spec.scope === 'range') return (spec.range.label ? `«${spec.range.label}»، ` : '') + `الجزء ${spec.range.vol}، الصفحات ${pr(spec.range)}`;
  const n = book.volumes.length;
  return n > 1 ? `الكتاب كاملاً (${n === 2 ? 'جزءان' : n <= 10 ? n + ' أجزاء' : n + ' جزءاً'})` : 'الكتاب كاملاً';
}
const capName = (s, n) => safeName(String(s || '').slice(0, n)).replace(/[\s.\-–—،,]+$/, '') || 'book';
const subjFileName = (base, sbj, k, n) => capName(`${base} - ${n > 1 ? String(k + 1).padStart(2, '0') + ' ' : ''}${sbj.label}`, 110) + '.txt';
const baseNameFor = (book, spec, o) => safeName(fill(o.nameTpl, { title: book.title || '', author: book.author || '', id: book.id || '', scope: scopeText(spec, o) }));
function targetVols(book, spec) {
  if (spec.scope === 'vols') return book.volumes.filter(v => spec.vols.includes(v));
  if (spec.scope === 'range') return [spec.range.vol];
  if (spec.scope === 'subjects') return book.volumes.filter(v => (spec.subjects || []).some(x => x.vol === v));
  return book.volumes.slice();
}

/* ───────── state ───────── */
const state = {
  book: null, selVols: new Set(), rangeVol: null, rangeFrom: 1, rangeTo: 1,
  preview: null, dirHandle: null, log: [],
  queue: [], history: [], runner: false, paused: false, cancelJid: null, current: null,
  crawling: false, stopCrawl: false, subj: new Map(), subjects: [], tocLast: null,
};
const curSpec = () => {
  const b = state.book, range = { vol: state.rangeVol, from: state.rangeFrom, to: state.rangeTo };
  if (b && range.vol) withLabels(b, range);
  return { scope: S.scope, vols: b ? b.volumes.filter(v => state.selVols.has(v)) : [], range, subjects: (state.subjects || []).map(x => ({ vol: x.vol, from: x.from, to: x.to, label: x.label, lf: x.lf, lt: x.lt })) };
};

/* ───────── UI ───────── */
const ICON = `<svg viewBox="0 0 128 128" aria-hidden="true"><rect x="2" y="2" width="124" height="124" rx="26" fill="#2c3e4e" stroke="#1a2531" stroke-width="4"/><rect x="18" y="20" width="84" height="80" rx="5" fill="#5dc1d0" stroke="#017d90" stroke-width="5"/><rect x="27" y="30" width="29" height="46" fill="#eef3f6"/><rect x="64" y="30" width="29" height="46" fill="#eef3f6"/><g fill="#557a80"><rect x="31" y="36" width="21" height="5"/><rect x="31" y="46" width="21" height="5"/><rect x="31" y="56" width="21" height="5"/><rect x="31" y="66" width="21" height="5"/><rect x="68" y="36" width="21" height="5"/><rect x="68" y="46" width="21" height="5"/><rect x="68" y="56" width="21" height="5"/><rect x="68" y="66" width="21" height="5"/><path d="M27 82h29v9H27zM64 82h29v9H64z"/></g><circle cx="96" cy="96" r="27" fill="#ff6c13" stroke="#2c3e4e" stroke-width="6"/><path d="M96 79v24M86 94l10 10 10-10" fill="none" stroke="#fff" stroke-width="6" stroke-linecap="round" stroke-linejoin="round"/><path d="M84 111h24" stroke="#fff" stroke-width="5" stroke-linecap="round"/></svg>`;

const host = document.createElement('div');
host.id = 'shamela-tool-host';
host.style.cssText = 'all:initial;position:fixed;inset:0 0 0 auto;z-index:2147483647;';
document.documentElement.appendChild(host);

/* ───────── theme: the panel takes the colours of the site it runs on, and follows its light/dark mode ───────── */
const THEME_SITE = 'shamela';
/* a palette is a few base colours; everything else is mixed from them */
const derive = p => Object.assign({
  chrome2: 'color-mix(in srgb, var(--chrome) 84%, #000)', chromeFg2: 'color-mix(in srgb, var(--chromeFg) 84%, var(--chrome))',
  chromeMuted: 'color-mix(in srgb, var(--chromeFg) 62%, var(--chrome))', chromeLine: 'color-mix(in srgb, var(--chromeFg) 24%, var(--chrome))',
  chromeLine2: 'color-mix(in srgb, var(--chromeFg) 13%, var(--chrome))', strip: 'color-mix(in srgb, var(--accent) 75%, var(--chrome))',
  accentHi: 'color-mix(in srgb, var(--accent) 82%, #fff)', link: 'var(--accent)', orange: 'var(--lbl)', red: '#e5484d',
  card2: 'color-mix(in srgb, var(--card) 95%, var(--ink))', line: 'color-mix(in srgb, var(--ink) 12%, var(--card))', lineS: 'color-mix(in srgb, var(--ink) 24%, var(--card))',
  soft: 'color-mix(in srgb, var(--ink) 8%, var(--card))', secHead: 'color-mix(in srgb, var(--accent) 22%, var(--card))', secHeadFg: 'var(--ink)', sumFg: 'var(--secHeadFg)',
  btnP: 'var(--accent)', btnPFg: 'var(--onAccent)', btnPHi: 'var(--accentHi)',
  sel: 'color-mix(in srgb, var(--accent) 17%, var(--card))', hover: 'color-mix(in srgb, var(--accent) 8%, var(--card))', tint: 'color-mix(in srgb, var(--accent) 12%, var(--card))',
  tintB: 'color-mix(in srgb, var(--accent) 38%, var(--card))', zebra: 'color-mix(in srgb, var(--ink) 6%, var(--card))',
  grp: 'color-mix(in srgb, var(--ink) 5%, var(--card))', grpHi: 'color-mix(in srgb, var(--accent) 12%, var(--card))', grpSel: 'color-mix(in srgb, var(--accent) 22%, var(--card))',
  grp2: 'color-mix(in srgb, var(--ink) 3%, var(--card))', ser: 'color-mix(in srgb, var(--accent) 6%, var(--card))',
  okS: '#2e9b57', okBg: 'color-mix(in srgb, #2e9b57 18%, var(--card))', ok: 'color-mix(in srgb, #2e9b57 62%, var(--ink))',
  errBg: 'color-mix(in srgb, #e0592a 18%, var(--card))', err: 'color-mix(in srgb, #e0592a 72%, var(--ink))',
  warnBg: 'color-mix(in srgb, #e0a32e 20%, var(--card))', warn: 'color-mix(in srgb, #e0a32e 55%, var(--ink))',
  off: 'color-mix(in srgb, var(--ink) 9%, var(--card))', flash: 'color-mix(in srgb, #ffd54a 35%, var(--card))', btnWarnB: 'color-mix(in srgb, var(--red) 40%, var(--card))',
  barBg: 'color-mix(in srgb, var(--chromeFg) 18%, var(--chrome2))',
}, p);
const PALETTES = {
  sistani: { light: derive({ chrome: '#dcedf7', chrome2: '#cbe4f2', chromeFg: '#0f3d5e', strip: '#5fc0e3', accent: '#2a8bc4', onAccent: '#ffffff', link: '#1f5d8f', lbl: '#1b7a36', orange: '#cc2b2b',
    bg: '#e6eef3', card: '#f7f8f9', ink: '#1f2a30', muted: '#5d6a72', secHead: '#1f5d8f', secHeadFg: '#ffffff', sumFg: '#dbeaf5', btnP: '#1f5d8f', btnPFg: '#ffffff', btnPHi: '#2a73ad' }) },
  ablib: {   /* used until the site's own colours are read */
    dark: derive({ chrome: '#030707', chromeFg: '#e2ecea', accent: '#4fb0aa', onAccent: '#04201f', lbl: '#d1a868', bg: '#0a1112', card: '#0f1a1b', ink: '#e2ecea', muted: '#8fa5a2' }),
    light: derive({ chrome: '#f1f6f6', chrome2: 'color-mix(in srgb, var(--chrome) 93%, #000)', chromeFg: '#0f2a2b', accent: '#1b7a7b', onAccent: '#ffffff', lbl: '#a07032', bg: '#e6efef', card: '#ffffff', ink: '#0f2526', muted: '#58706f' }) },
  shamela: {
    dark: derive({ chrome: '#000000', chromeFg: '#ece6dc', accent: '#c9a77f', onAccent: '#1b1309', link: '#d9bb94', lbl: '#9fc7a0', bg: '#0b0b0b', card: '#161514', ink: '#ece6dc', muted: '#a49b8f', secHead: '#211d18', secHeadFg: '#e2c9a5', sumFg: '#cfc6b9' }),
    light: derive({ chrome: '#ffffff', chrome2: '#f4efe7', chromeFg: '#3a2a17', accent: '#76542e', onAccent: '#ffffff', link: '#76542e', lbl: '#2f6f3e', bg: '#f3efe8', card: '#ffffff', ink: '#1f1a14', muted: '#6b6156', secHead: '#f1e8db', secHeadFg: '#3a2a17', sumFg: '#5b4e40' }) },
  rafed: {
    dark: derive({ chrome: '#1f2937', chromeFg: '#f3f4f6', accent: '#2f8cff', onAccent: '#ffffff', link: '#6aa8ff', lbl: '#c9a86a', bg: '#111827', card: '#1e2533', ink: '#f3f4f6', muted: '#9ca3af', secHead: '#273142', secHeadFg: '#e9cf9a', sumFg: '#cbd5e1' }),
    light: derive({ chrome: '#ffffff', chrome2: '#f1f3f6', chromeFg: '#1f2937', accent: '#007cff', onAccent: '#ffffff', link: '#1d6fd6', lbl: '#a8884f', bg: '#f3f4f6', card: '#ffffff', ink: '#111827', muted: '#6b7280', secHead: '#eef2f7', secHeadFg: '#1f2937', sumFg: '#4b5563' }) },
};
const siteIsDark = () => {
  const h = document.documentElement, b = document.body;
  if (h.classList.contains('dark') || (b && (b.classList.contains('dark') || b.classList.contains('night'))) || h.getAttribute('data-theme') === 'dark') return true;
  if (h.classList.contains('light') || h.getAttribute('data-theme') === 'light') return false;
  return /dark/.test(h.style.colorScheme || getComputedStyle(h).colorScheme || '') && !/light/.test(h.style.colorScheme || '');
};
/* the colour a class of the site's own stylesheet gives (empty if the class does not exist there) */
function siteColor(cls, prop) {
  if (!document.body) return '';
  const d = document.createElement('div');
  d.className = cls; d.style.cssText = 'position:absolute;width:0;height:0;overflow:hidden;visibility:hidden;pointer-events:none';
  document.body.appendChild(d);
  const v = getComputedStyle(d)[prop]; d.remove();
  return v && !/^(rgba\(0, 0, 0, 0\)|transparent)$/.test(v) ? v : '';
}
let themeSig = '';
function applyTheme() {
  const pal = PALETTES[THEME_SITE];
  if (!pal) return;
  const dark = !!pal.dark && siteIsDark();
  const p = Object.assign({}, dark ? pal.dark : pal.light);
  if (THEME_SITE === 'ablib') {        // the site's palette menu changes these; read them as they are now
    const base = getComputedStyle(document.body || document.documentElement).color;
    const pick = (k, cls, prop, inheritOk) => { const v = siteColor(cls, prop); if (v && (inheritOk || v !== base)) p[k] = v; };
    pick('accent', 'bg-accent', 'backgroundColor'); pick('onAccent', 'text-accent-foreground', 'color');
    pick('chrome', 'bg-background', 'backgroundColor'); pick('card', 'bg-surface', 'backgroundColor');
    pick('ink', 'text-foreground', 'color', true); pick('muted', 'text-muted', 'color');
    p.chromeFg = p.ink; p.bg = 'color-mix(in srgb, var(--chrome) 55%, var(--card))';
  }
  const sig = (dark ? 'd' : 'l') + JSON.stringify(p);
  if (sig === themeSig) return;
  themeSig = sig;
  for (const k in p) host.style.setProperty('--' + k, p[k]);
  host.style.colorScheme = dark ? 'dark' : 'light';
}
let themeRaf = 0;
const themeSoon = () => { cancelAnimationFrame(themeRaf); themeRaf = requestAnimationFrame(applyTheme); };
applyTheme();
if (PALETTES[THEME_SITE]) {
  const mo = new MutationObserver(themeSoon);
  mo.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'style', 'data-theme', 'data-system-theme'] });
  if (document.body) mo.observe(document.body, { attributes: true, attributeFilter: ['class', 'style'] });
  try { matchMedia('(prefers-color-scheme: dark)').addEventListener('change', themeSoon); } catch (e) {}
  setTimeout(applyTheme, 1500);         // after the site has finished applying its saved theme
}
const root = host.attachShadow({ mode: 'open' });

const CSS = `
:host{all:initial}
:host{--chrome:#2c3e4e;--chrome2:#1a2531;--chromeFg:#fff;--chromeFg2:#d3dce4;--chromeMuted:#b0c2d0;--chromeLine:#4a5d6e;--chromeLine2:#3c5062;--strip:#748b9c;--accent:#45c3c4;--accentHi:#5dc1d0;--onAccent:#1a2531;--link:#017d90;--lbl:#ff6c13;--orange:#ff6c13;--red:#dd0400;--bg:#2c3e4e;--card:#fff;--card2:#fbfcfd;--ink:#1f2b36;--muted:#5a6b7a;--line:#d3dce4;--lineS:#b0c2d0;--soft:#d3dce4;--secHead:#7d98ae;--secHeadFg:#fff;--sumFg:#eef3f7;--btnP:#2c3e4e;--btnPFg:#fff;--btnPHi:#3a5163;--sel:#e3f5f5;--hover:#f1f6f8;--tint:#e9f6f6;--tintB:#bfe3e4;--zebra:#eef2f5;--grp:#f1f5f8;--grpHi:#e7eff4;--grpSel:#d9f0f0;--grp2:#f8fafb;--ser:#f6f9fb;--okBg:#d8f0e0;--ok:#1e6b3a;--okS:#2e9b57;--errBg:#fde3d4;--err:#b04a0e;--warnBg:#fff6e5;--warn:#8a5a12;--off:#eceff2;--flash:#fff1c9;--btnWarnB:#e7b3ae;--barBg:#34485a;--slate:var(--chrome);--deep:var(--chrome2);--steel:var(--secHead);--steel2:var(--strip);--steelL:var(--lineS);--mist:var(--line);--teal:var(--accent);--tealL:var(--accentHi);--tealD:var(--link);}
*{box-sizing:border-box}
.fq{
 font:14px/1.6 "Segoe UI",Tahoma,"Noto Sans Arabic",Arial,sans-serif;color:var(--ink);direction:rtl;
 position:fixed;top:0;right:0;height:100vh;width:min(560px,100vw);background:var(--chrome);
 border-left:1px solid var(--chrome2);box-shadow:-14px 0 40px rgba(10,20,30,.45);display:flex;flex-direction:column}
.fq[hidden]{display:none}
header{background:var(--chrome);color:var(--chromeFg);padding:12px 16px;display:flex;align-items:center;gap:10px}
header svg{width:34px;height:34px;flex:none}
header .brand{font:700 18px/1.25 "Noto Naskh Arabic","Traditional Arabic","Amiri","Times New Roman",serif;flex:1}
header .brand small{display:block;font:12px "Segoe UI",Tahoma,sans-serif;color:var(--chromeMuted)}
.icon{background:transparent;border:1px solid var(--chromeLine);color:var(--chromeFg2);width:30px;height:30px;border-radius:4px;cursor:pointer;font-size:16px;line-height:1}
.icon:hover{border-color:var(--accent);color:var(--accent)}
.strip{height:7px;background:var(--strip) repeating-linear-gradient(90deg,transparent 0 10px,rgba(255,255,255,.18) 10px 12px,transparent 12px 18px)}
.sites{display:flex;flex-wrap:wrap;align-items:center;gap:5px 6px;padding:6px 12px;background:var(--chrome);border-bottom:1px solid var(--chromeLine2);font:12px "Segoe UI",Tahoma,sans-serif}
.sites .sl{color:var(--chromeMuted);margin-left:2px}
.sites a{color:var(--chromeFg2);text-decoration:none;border:1px solid var(--chromeLine);border-radius:11px;padding:1px 9px;line-height:18px}
.sites a:hover{border-color:var(--accent);color:var(--chromeFg)}
.sites a.cur{background:var(--accent);border-color:var(--accent);color:var(--onAccent);font-weight:700}
.sign{margin-top:8px;text-align:center;font:11.5px "Segoe UI",Tahoma,sans-serif;color:var(--chromeMuted);letter-spacing:.3px;direction:ltr}
nav{display:flex;background:var(--chrome);padding:0 6px;border-bottom:1px solid var(--chromeLine2)}
nav button{flex:1;position:relative;background:none;border:0;color:var(--chromeMuted);padding:9px 4px 12px;font:600 13.5px inherit;font-family:inherit;cursor:pointer}
nav button:hover{color:var(--chromeFg)}
nav button[aria-selected=true]{color:var(--accent)}
nav button[aria-selected=true]::after{content:"";position:absolute;bottom:2px;left:50%;margin-left:-5px;border:5px solid transparent;border-top-color:var(--accent)}
nav .count{display:inline-block;min-width:18px;padding:0 5px;margin-right:4px;border-radius:9px;background:var(--orange);color:#fff;font-size:11.5px;line-height:18px}
nav .count:empty{display:none}
main{flex:1;overflow:auto;padding:12px 12px 18px;background:var(--bg)}
section{background:var(--card);border:1px solid var(--lineS);margin:0 0 12px}
section>h3{margin:0;background:var(--secHead);color:var(--secHeadFg);font:700 13.5px/1.4 inherit;font-family:inherit;padding:7px 12px}
section>.in{padding:10px 12px}
label{display:flex;align-items:center;gap:8px;margin:6px 0;cursor:pointer}
.row{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
.row>input.grow{flex:1;min-width:120px}
input[type=text],input[type=number],input:not([type]),select{font:inherit;border:1px solid var(--lineS);background:var(--card);color:var(--ink);border-radius:2px;padding:6px 9px;min-width:0}
input[type=number]{width:84px}
input:focus-visible,select:focus-visible,button:focus-visible,a:focus-visible{outline:2px solid var(--accent);outline-offset:1px}
input[type=checkbox],input[type=radio]{accent-color:var(--link);width:16px;height:16px;margin:0}
.btn{font:600 13.5px inherit;font-family:inherit;border-radius:2px;padding:7px 14px;cursor:pointer;border:1px solid var(--lineS);background:var(--card);color:var(--ink)}
.btn:hover{border-color:var(--link)}
.btn.primary{background:var(--btnP);border-color:var(--btnP);color:var(--btnPFg)}
.btn.primary:hover{background:var(--btnPHi)}
#libStart{font-size:15px;padding:10px 22px}
.btn.warn{color:var(--red);border-color:var(--btnWarnB)}
.btn:disabled{opacity:.45;cursor:not-allowed}
.btn.small{padding:3px 10px;font-size:12.5px}
.hint{color:var(--muted);font-size:12.5px;margin:2px 0 0}
.msg{font-size:13px;margin-top:8px;color:var(--muted)}
.msg b{color:var(--ink)}
.lbl{color:var(--lbl);font-weight:600}
.book{border:1px solid var(--lineS);border-right:4px solid var(--accent);padding:10px 12px;margin-top:10px;background:var(--card2)}
.book .t{font:700 21px/1.4 "Noto Naskh Arabic","Traditional Arabic","Amiri","Times New Roman",serif;color:var(--ink)}
.book .a{font:16px/1.5 "Noto Naskh Arabic","Traditional Arabic","Amiri",serif}
.book .m{color:var(--muted);font-size:12.5px;margin-top:4px}
.book a,.linkish{color:var(--link);cursor:pointer;text-decoration:underline;background:none;border:0;font:inherit;padding:0}
.done-note{margin-top:8px;padding:6px 10px;background:var(--tint);border:1px solid var(--tintB);font-size:13px}
.empty{color:var(--muted);font-size:13px;border:1px dashed var(--lineS);padding:10px 12px;margin-top:10px}
.vols{display:grid;grid-template-columns:repeat(auto-fill,minmax(42px,1fr));gap:4px;margin:8px 0}
.vols button{font:600 13px inherit;font-family:inherit;border:1px solid var(--lineS);background:var(--card);border-radius:2px;padding:5px 0;cursor:pointer;color:var(--ink)}
.vols button[aria-pressed=true]{background:var(--accent);border-color:var(--link);color:var(--onAccent)}
.sub{padding:4px 24px 2px 0}
.sub[hidden]{display:none}
details{border-top:1px solid var(--line);margin-top:6px;padding-top:4px}
summary{cursor:pointer;font-weight:700;color:var(--ink);font-size:13px;padding:4px 0}
pre.preview{white-space:pre-wrap;word-break:break-word;background:var(--card2);color:var(--ink);border:1px solid var(--line);padding:12px;max-height:240px;overflow:auto;margin:0;
 font:16px/1.9 "Noto Naskh Arabic","Traditional Arabic","Amiri","Times New Roman",serif;direction:rtl}
.fname{background:var(--soft);padding:3px 8px;display:inline-block;margin-top:4px;word-break:break-all;unicode-bidi:plaintext;direction:rtl}
footer{background:var(--chrome2);color:var(--chromeFg2);padding:10px 14px 12px;border-top:3px solid var(--strip)}
.bar{height:8px;background:var(--barBg);overflow:hidden;margin:2px 0 6px}
.bar>div{height:100%;width:0;background:var(--accent);transition:width .3s}
.status{font-size:12.5px;min-height:20px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.status b{color:var(--chromeFg)}
.actions{display:flex;gap:8px;margin-top:6px;flex-wrap:wrap;align-items:center}
footer .btn{background:transparent;color:var(--chromeFg2);border-color:var(--chromeLine)}
footer .btn:hover{border-color:var(--accent);color:var(--chromeFg)}
footer .btn.primary{background:var(--accent);border-color:var(--accent);color:var(--onAccent)}
footer .btn.primary:hover{background:var(--accentHi)}
footer .qinfo{font-size:12.5px;color:var(--chromeMuted);margin-right:auto}
.job{border-bottom:1px solid var(--line);padding:9px 12px}
.job:last-child{border-bottom:0}
.job .t{font:700 16px/1.4 "Noto Naskh Arabic","Traditional Arabic","Amiri",serif}
.job .m{font-size:12.5px;color:var(--muted)}
.job .row{margin-top:5px}
.chip{display:inline-block;font-size:11.5px;font-weight:700;padding:1px 8px;border-radius:2px;margin-left:6px;vertical-align:2px}
.chip.waiting{background:var(--soft);color:var(--ink)}
.chip.running{background:var(--accent);color:var(--onAccent)}
.chip.done{background:var(--okBg);color:var(--ok)}
.chip.incomplete,.chip.failed{background:var(--errBg);color:var(--err)}
.chip.cancelled{background:var(--off);color:var(--muted)}
.toc{max-height:300px;overflow:auto;border:1px solid var(--line);margin-top:8px}
.toc button{display:flex;gap:10px;width:100%;text-align:right;align-items:baseline;background:var(--card);border:0;border-bottom:1px solid var(--zebra);padding:5px 10px;cursor:pointer;color:var(--ink);
 font:15px/1.6 "Noto Naskh Arabic","Traditional Arabic","Amiri","Times New Roman",serif}
.toc button:hover{background:var(--hover)}
.toc button[aria-checked=true]{background:var(--sel)}
.toc .box{flex:none;width:16px;height:16px;border:2px solid var(--lineS);border-radius:2px;background:var(--card);align-self:center;position:relative}
.toc button[aria-checked=true] .box{background:var(--link);border-color:var(--link)}
.toc button[aria-checked=true] .box::after{content:"";position:absolute;left:4px;top:0;width:4px;height:8px;border:solid var(--card);border-width:0 2px 2px 0;transform:rotate(45deg)}
.subj{font-size:13.5px;margin-top:3px}
.cats{display:grid;grid-template-columns:1fr 1fr;gap:0 12px}
.cats label{margin:3px 0}
.dash{display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-top:10px}
.dash>div{border:1px solid var(--line);padding:6px 10px;background:var(--card2)}
.dash span{display:block;font-size:12px;color:var(--lbl);font-weight:600}
.dash b{display:block;font-size:18px}
.dash i{display:block;font-style:normal;font-size:12px;color:var(--muted)}
.toc{user-select:none}
.tvh{position:sticky;top:0;z-index:1;background:var(--soft);color:var(--ink);font:700 12.5px "Segoe UI",Tahoma,sans-serif;padding:4px 10px;display:flex;justify-content:space-between}
.tvh span{background:var(--btnP);color:var(--btnPFg);border-radius:9px;padding:0 7px;font-size:11.5px}
.tvh.loading{background:var(--warnBg);color:var(--warn)}
section.fold>h3.foldh{display:flex;align-items:center;gap:10px;cursor:pointer;user-select:none}
section.fold>h3 .ft{flex:none}
section.fold>h3 .sum{flex:1;min-width:0;font-weight:400;font-size:12.5px;color:var(--sumFg);opacity:.9;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
section.fold>h3 .chev{flex:none;transition:transform .15s}
section.fold.closed>h3 .chev{transform:rotate(90deg)}
section.fold.closed>.in{display:none}
section.fold:not(.closed)>h3 .sum{visibility:hidden}
.qh{background:var(--soft);color:var(--ink);font:700 13px "Segoe UI",Tahoma,sans-serif;padding:6px 12px;display:flex;justify-content:space-between;align-items:center}
.qh span{background:var(--btnP);color:var(--btnPFg);border-radius:9px;padding:0 8px;font-size:11.5px}
.job.run{background:var(--sel);border-right:4px solid var(--accent)}
.toast{display:flex;gap:8px;align-items:flex-start;background:var(--card);color:var(--ink);border-right:5px solid var(--accent);padding:8px 10px;margin:0 0 8px;font-size:13px;box-shadow:0 4px 14px rgba(0,0,0,.35);animation:tin .2s ease-out}
.toast[hidden]{display:none}
.toast.ok{border-right-color:var(--okS)}.toast.err{border-right-color:var(--red)}.toast.warn{border-right-color:var(--orange)}.toast.info{border-right-color:var(--accent)}
.toast .tx{flex:1;min-width:0;word-break:break-word}
.toast .btn{background:var(--card);color:var(--ink);border-color:var(--lineS);flex:none}
.toast .btn:hover{border-color:var(--link);color:var(--ink)}
.toast .tclose{background:none;border:0;color:var(--muted);font-size:18px;line-height:1;cursor:pointer;padding:0 2px}
@keyframes tin{from{transform:translateY(8px);opacity:0}to{transform:none;opacity:1}}
footer .btn.primary.added{background:var(--okS);border-color:var(--okS);color:#fff}
.count.pulse{animation:pl .9s ease-out 2}
@keyframes pl{50%{transform:scale(1.45)}}
.bar.flash>div{background:var(--okS)}
.dlg{position:absolute;inset:0;background:rgba(15,25,35,.55);display:flex;align-items:center;justify-content:center;z-index:5;padding:20px}
.dlg[hidden]{display:none}
.dbox{background:var(--card);color:var(--ink);max-width:380px;width:100%;border-top:4px solid var(--orange);padding:16px 18px;box-shadow:0 10px 40px rgba(0,0,0,.4)}
.dtx{white-space:pre-line;font-size:14px;margin-bottom:12px}
.dbox .btn.primary.danger{background:var(--red);border-color:var(--red)}
@media (prefers-reduced-motion:reduce){.toast,.count.pulse{animation:none}}
.toc button .t{flex:1}
.toc button .pg{font:12px "Segoe UI",Tahoma,sans-serif;color:var(--muted);white-space:nowrap}
.tocsel{margin-top:8px;font-size:13px}
.mini{height:5px;background:var(--soft);margin-top:5px}
.mini>div{height:100%;background:var(--accent)}
.log{font:12.5px/1.7 Consolas,"Courier New",monospace;white-space:pre-wrap;margin:0;max-height:40vh;overflow:auto;direction:rtl}
.log .e{color:var(--red)} .log .s{color:var(--ok)}
.hist{padding:9px 12px;border-bottom:1px solid var(--line)}
.hist:last-child{border-bottom:0}
.hist.flash{animation:fl 1.6s ease-out}
@keyframes fl{from{background:var(--flash)}to{background:var(--card)}}
.hist .t{font:700 16px/1.4 "Noto Naskh Arabic","Traditional Arabic","Amiri",serif}
.hist .m{font-size:12.5px;color:var(--muted)}
.hist .f{font-size:12.5px;margin-top:4px;display:flex;gap:6px;align-items:center;flex-wrap:wrap}
.hist .f code{background:var(--soft);padding:1px 6px;unicode-bidi:plaintext;font-family:inherit}
.results{max-height:52vh;overflow:auto}
.res{display:flex;gap:10px;align-items:flex-start;padding:8px 12px;border-bottom:1px solid var(--line)}
.res:last-child{border-bottom:0}
.res .info{flex:1;min-width:0}
.res .t{font:700 16px/1.4 "Noto Naskh Arabic","Traditional Arabic","Amiri",serif;color:var(--ink)}
.res .m{font-size:12px;color:var(--muted)}
.res a{color:var(--link);font-size:12.5px}
.badge{font-size:11.5px;font-weight:700;color:var(--ok);background:var(--okBg);padding:0 6px;border:0;cursor:pointer;font-family:inherit}
.stat{font-size:12.5px;color:var(--muted);margin-top:6px}
.pill{position:fixed;bottom:18px;left:18px;display:flex;align-items:center;gap:8px;background:var(--chrome);color:var(--chromeFg);border:2px solid var(--accent);border-radius:24px;padding:5px 14px 5px 6px;font:700 14px "Segoe UI",Tahoma,sans-serif;cursor:pointer;box-shadow:0 6px 20px rgba(0,0,0,.3);direction:rtl}
.pill svg{width:28px;height:28px}
.pill[hidden]{display:none}
.grid2{display:grid;grid-template-columns:1fr 1fr;gap:2px 14px}
@media (max-width:480px){.grid2{grid-template-columns:1fr}}
@media (prefers-reduced-motion:reduce){.bar>div{transition:none}.hist.flash{animation:none}}
`;

root.innerHTML = `<style>${CSS}</style>
<button class="pill" hidden id="pill">${ICON}<span id="pillTxt">${APP}</span></button>
<div class="fq" id="panel" role="dialog" aria-label="${APP}">
 <header>${ICON}
  <div class="brand">${APP}<small>الإصدار ${VERSION}${EXT ? ' — إضافة Chrome' : ''}</small></div>
  <button class="icon" id="min" title="تصغير" aria-label="تصغير">–</button>
  <button class="icon" id="close" title="إغلاق" aria-label="إغلاق">×</button>
 </header>
 <div class="strip"></div>
 <div class="sites" aria-label="المواقع المدعومة"><span class="sl">المواقع المدعومة:</span><a href="https://ar.lib.eshia.ir/" target="_blank" class="" title="افتح مكتبة الفقاهة">مكتبة الفقاهة</a><a href="https://www.sistani.org/arabic/book/fatwa/" target="_blank" class="" title="افتح موقع السيد السيستاني">موقع السيد السيستاني</a><a href="https://ablibrary.net/" target="_blank" class="" title="افتح مكتبة أهل البيت">مكتبة أهل البيت</a><a href="https://books.rafed.net/" target="_blank" class="" title="افتح مكتبة رافد">مكتبة رافد</a><a href="https://shamela.ws/" target="_blank" class="cur" aria-current="page" title="أنت هنا">● المكتبة الشاملة</a></div>
 <nav role="tablist">
  <button role="tab" data-tab="ex" aria-selected="true">الاستخراج</button>
  <button role="tab" data-tab="cat" aria-selected="false">فهرس المكتبة</button>
  <button role="tab" data-tab="q" aria-selected="false">قائمة الانتظار<span class="count" id="qCount"></span></button>
  <button role="tab" data-tab="log" aria-selected="false">السجل</button>
 </nav>
 <main>
  <div data-pane="ex">
   <section><h3>الكتاب</h3><div class="in">
    <div class="row"><input id="ref" class="grow" placeholder="رابط أي صفحة من الكتاب أو رقمه، مثل 1028" dir="ltr" style="text-align:right">
     <button class="btn primary" id="load">تحميل</button></div>
    <div class="row" style="margin-top:6px"><button class="btn small" id="useCur">الكتاب المفتوح في هذه الصفحة</button></div>
    <div id="bookBox"><div class="empty">اكتب رابط الكتاب أو رقمه، أو اختره من «فهرس المكتبة».</div></div>
    <div class="msg" id="msg"></div>
   </div></section>

   <section><h3>ما الذي يُستخرج</h3><div class="in">
    <label><input type="radio" name="scope" data-k="scope" value="all"> الكتاب كاملاً (كل الأجزاء)</label>
    <label><input type="radio" name="scope" data-k="scope" value="vols"> أجزاء محددة</label>
    <div class="sub" id="volsSub">
     <div class="row"><button class="btn small" id="vAll">تحديد الكل</button><button class="btn small" id="vNone">إلغاء التحديد</button>
      <input id="vSpec" placeholder="أو اكتب: 1-3,5" style="width:120px"></div>
     <div class="vols" id="vols"></div>
    </div>
    <label><input type="radio" name="scope" data-k="scope" value="subjects"> مواضيع أختارها من فهرس الكتاب</label>
    <div class="sub" id="subjSub"><p class="hint" id="subjHint">علّم المواضيع في قسم «فهرس الكتاب» أدناه.</p></div>
    <label><input type="radio" name="scope" data-k="scope" value="range"> صفحات من جزء واحد</label>
    <div class="sub" id="rangeSub">
     <div class="row">الجزء <select id="rVol"></select> من <input type="number" id="rFrom" min="1"> إلى <input type="number" id="rTo" min="1"></div>
     <p class="hint">أرقام الصفحات هنا هي ترتيبها في الموقع (1، 2، 3…)، وما يقابلها في الكتاب المطبوع يظهر تحتها.</p>
     <p class="hint" id="rHint"></p>
    </div>
   </div></section>

   <section id="tocSec"><h3>فهرس الكتاب</h3><div class="in">
    <div class="row">الجزء <select id="tVol"></select><input id="tq" class="grow" placeholder="ابحث في عناوين الكتاب كله"></div>
    <div class="row" style="margin-top:6px"><button class="btn small" id="tAll">تحديد كل الظاهر</button><button class="btn small" id="tNone">إلغاء الظاهر</button><span class="hint" id="tocCount"></span></div>
    <div id="tocBox"><div class="empty">اختر كتاباً ليظهر فهرسه هنا.</div></div>
    <p class="hint">اضغط عنواناً لتعليمه، أو اضغط واسحب فوق العناوين لتعليم كثير منها دفعة واحدة (والسحب من عنوان معلَّم يلغي). الضغط مع Shift يعلّم كل ما بين آخر عنوان ضغطته وهذا العنوان. ابحث ثم اضغط «تحديد كل الظاهر» لتعليم كل النتائج. العناوين المتتالية المعلَّمة تُعامَل موضوعاً واحداً، والعنوان الذي تحته عناوين فرعية يأخذها معه.</p>
    <div class="tocsel" id="tocSel"></div>
   </div></section>

   <section class="fold" data-fold="save"><h3 class="foldh" role="button" tabindex="0"><span class="ft">اسم الملف ومكان الحفظ</span><span class="sum" id="sum-save"></span><span class="chev">▾</span></h3><div class="in">
    <div class="row"><input data-k="nameTpl" class="grow"></div>
    <p class="hint">الرموز: {title} العنوان، {author} المؤلف، {id} رقم الكتاب (رقم جزئه الأول في الموقع)، {scope} النطاق المختار.</p>
    <div id="splitVol">
    <label><input type="radio" name="split" data-k="split" value="single"> ملف واحد لكل ما يُستخرج</label>
    <label><input type="radio" name="split" data-k="split" value="perVol"> ملف مستقل لكل جزء</label>
    <label id="splitAutoL"><input type="radio" name="split" data-k="split" value="perSubjAuto"> ملف لكل موضوع رئيسي من فهرس الكتاب</label>
    <label id="subjMarksL"><input type="checkbox" data-k="subjMarks"> إدراج عناوين الفهرس داخل النص في مواضعها</label>
    </div>
    <div id="splitSubj">
    <label><input type="radio" name="subjSplit" data-k="subjSplit" value="single"> ملف واحد يجمع المواضيع، كلٌّ تحت عنوانه</label>
    <label><input type="radio" name="subjSplit" data-k="subjSplit" value="perSubject"> ملف مستقل لكل موضوع</label>
    </div>
    <div class="sub" id="suffixSub"><div class="row">لاحقة اسم الجزء <input data-k="volSuffix" style="width:130px"></div></div>
    <div><span class="lbl">سيُحفظ باسم :</span> <span class="fname" id="fnamePrev">—</span></div>
    <div style="margin-top:10px">
     <label><input type="radio" name="dest" data-k="dest" value="download"> مجلد التنزيلات في المتصفح</label>
     <label id="destFolderL"><input type="radio" name="dest" data-k="dest" value="folder"> مجلد أختاره على جهازي</label>
     <div class="sub" id="folderSub">
      <div class="row"><button class="btn small" id="pickDir">اختيار المجلد…</button><span id="dirName" class="hint">لم يُختر مجلد بعد</span></div>
     </div>
     <label id="subL"><input type="checkbox" data-k="subfolder"> إنشاء مجلد فرعي باسم الكتاب</label>
     <p class="hint" id="noFsHint" hidden>اختيار المجلد متاح في Chrome و Edge فقط. في هذا المتصفح تُحفظ الملفات في مجلد التنزيلات.</p>
    </div>
   </div></section>

    <section class="fold" data-fold="fmt"><h3 class="foldh" role="button" tabindex="0"><span class="ft">تنسيق النص</span><span class="sum" id="sum-fmt"></span><span class="chev">▾</span></h3><div class="in">
     <label><input type="checkbox" data-k="markers"> علامة في بداية كل صفحة</label>
     <div class="sub" id="markerSub"><div class="row"><input data-k="markerTpl" class="grow"></div><p class="hint">الرموز: {vol} الجزء، {page} رقم الصفحة في الكتاب المطبوع، {n} رقم الصفحة في الموقع.</p></div>
     <div class="row" style="margin:6px 0">الهوامش
      <select data-k="footMode"><option value="page">في آخر كل صفحة</option><option value="volume">مجموعة في آخر كل جزء</option><option value="none">بدون هوامش</option></select>
      <span>الفاصل</span><input data-k="footSep" style="width:110px"></div>
     <p class="hint" style="margin-top:0">الهوامش: الفقرات المعلَّمة هوامشَ في صفحة الموقع، وما بعد الخط الفاصل فيها.</p>
     <div class="grid2">
      <label><input type="checkbox" data-k="stripTashkeel"> حذف التشكيل</label>
      <label><input type="checkbox" data-k="header"> معلومات الكتاب في أول الملف</label>
      <label><input type="checkbox" data-k="blankLine"> سطر فارغ بين الصفحات</label>
      <label><input type="checkbox" data-k="bom"> ترميز UTF-8 مع BOM</label>
      <label>نهاية السطر <select data-k="eol"><option value="lf">LF</option><option value="crlf">CRLF (ويندوز)</option></select></label>
     </div>
    </div></section>

   <section><h3>معاينة صفحة</h3><div class="in">
    <pre class="preview" id="preview">ستظهر هنا صفحة من الكتاب بالتنسيق الذي اخترته.</pre>
     <div class="row" style="margin-top:6px"><button class="btn small" id="rawDl">حفظ بيانات هذه الصفحة كما وصلت من الموقع (للفحص)</button></div>
   </div></section>

   <section class="fold" data-fold="net"><h3 class="foldh" role="button" tabindex="0"><span class="ft">الشبكة والذاكرة</span><span class="sum" id="sum-net"></span><span class="chev">▾</span></h3><div class="in">
    <div class="grid2">
     <label>طلبات متزامنة <input type="number" data-k="workers" min="1" max="8"></label>
     <label>مهلة بين الطلبات (ms) <input type="number" data-k="delayMs" min="0" step="50"></label>
     <label>محاولات عند الفشل <input type="number" data-k="retries" min="1" max="10"></label>
     <label>صفحات في كل طلب <input type="number" data-k="batch" min="1" max="200"></label>
    </div>
    <p class="hint">الموقع يعطي صفحة واحدة في كل طلب؛ «صفحات في كل طلب» هنا عدد الصفحات المتتالية التي يتولاها كل طلب متزامن قبل أن يأخذ غيرها. كل صفحة تُجلب تُحفظ في ذاكرة المتصفح، فإذا انقطع العمل يكمل من حيث توقف ولا يعيد ما جُلب. الصفحات التي لم يُرجعها الموقع تُطلب من جديد في كل مرة.</p>
    <div class="row" style="margin-top:6px"><button class="btn small warn" id="clearBook">إعادة الجلب من الموقع لهذا الكتاب</button><span id="cacheInfo" class="hint"></span></div>
    <div class="row" style="margin-top:6px"><button class="btn small" id="resetSet">إعادة الإعدادات الافتراضية</button></div>
   </div></section>
  </div>

  <div data-pane="q" hidden>
   <section><h3>قائمة الانتظار</h3><div class="in" style="padding:0">
    <div id="qList"></div>
   </div></section>
   <div class="row"><button class="btn small" id="qRun" style="background:var(--card)">تشغيل القائمة</button><button class="btn small" id="qClear" style="background:var(--card)">إزالة المنتهية</button></div>
  </div>

   <div data-pane="cat" hidden>
   <section id="libSec"><h3>تنزيل المكتبة كاملة</h3><div class="in">
    <div class="row"><button class="btn primary" id="libStart">تنزيل المكتبة كاملة</button><span class="hint" id="libDirName"></span></div>
    <div class="row" style="margin-top:8px"><button class="btn" id="libPause" disabled>إيقاف مؤقت</button><button class="btn" id="libSkip" disabled title="ينتقل إلى الكتاب التالي فوراً؛ ويبقى هذا الكتاب في «إعادة المحاولة»">تخطي هذا الكتاب</button><button class="btn warn" id="libStop" disabled>إيقاف</button></div>
    <div class="msg" id="libSum"></div>
    <div id="libDash"></div>
    <div class="row" style="margin-top:6px"><button class="btn small" id="libRetry" hidden></button><button class="btn small warn" id="libReset" hidden>البدء من جديد</button></div>
    <details id="libOpts"><summary>خيارات</summary>
    <div class="lbl" style="margin:6px 0 4px">الأقسام</div>
    <div class="cats" id="libCats"></div>
    <div class="row" style="margin:4px 0 8px"><button class="btn small" id="libAllCats">كل الأقسام</button><button class="btn small" id="libNoCats">لا شيء</button></div>
    <div class="grid2">
     <div><div class="lbl">تنظيم المجلدات</div>
      <label><input type="radio" name="libFolders" data-libk="folders" value="section"> مجلد لكل قسم</label>
      <label><input type="radio" name="libFolders" data-libk="folders" value="author"> مجلد لكل مؤلف</label>
      <label><input type="radio" name="libFolders" data-libk="folders" value="none"> بلا مجلدات أقسام</label></div>
     <div><div class="lbl">ملفات كل كتاب</div>
      <label><input type="radio" name="libOut" data-libk="out" value="subjects"> ملف لكل موضوع رئيسي</label>
      <label><input type="radio" name="libOut" data-libk="out" value="perVol"> ملف لكل جزء</label>
      <label><input type="radio" name="libOut" data-libk="out" value="single"> ملف واحد للكتاب</label></div>
     <div><div class="lbl">الترتيب</div>
      <label><input type="radio" name="libOrder" data-libk="order" value="section"> حسب القسم</label>
      <label><input type="radio" name="libOrder" data-libk="order" value="id"> حسب رقم الكتاب</label></div>
     <div><div class="lbl">أخرى</div>
      <label><input type="checkbox" data-libk="skipLog"> تخطي الكتب الموجودة في السجل</label>
      <label>أقصى طلبات متزامنة <input type="number" data-libk="maxPar" min="1" max="24"></label></div>
    </div>
    <p class="hint">يُستعمل «تنسيق النص» من إعدادات الاستخراج. لا يُكتب كتاب إلا كاملاً، والناقص يُعاد تلقائياً بعد 30 ثانية ثم بعد 10 دقائق ثم بعد ساعة. ملف library-progress.csv في المجلد يحفظ حالة كل كتاب.</p>
    <div class="row" style="margin-top:6px"><button class="btn small" id="libPick">تغيير مجلد الحفظ…</button><button class="btn small" id="libSpeed">اختبار السرعة</button></div>
    </details>
   </div></section>
    <section><h3>بحث في كتب المكتبة</h3><div class="in">
     <div class="row"><input id="q" class="grow" placeholder="عنوان، مؤلف، ناشر، أو رقم"><select id="catSel"><option value="">كل الأقسام</option></select></div>
     <div class="stat" id="catStat"></div>
    </div>
    <div class="results" id="results"></div>
    <div class="in"><button class="btn small" id="more" hidden>عرض المزيد</button></div>
    </section>
    <section><h3>فهرس المكتبة</h3><div class="in">
     <p class="hint" style="margin:0 0 8px">يُجلب الفهرس من «أقسام المكتبة» في الموقع نفسه (40 قسماً، كل قسم بكتبه وعدد صفحاتها) ويُحفظ في المتصفح، ويُقارَن عدد كل قسم بالعدد الذي يذكره الموقع. الكتاب في الموقع رقم واحد بكل أجزائه. حدّثه متى شئت ليظهر ما أُضيف إلى المكتبة.</p>
     <div class="row"><button class="btn primary" id="catFetch">جلب الفهرس من الموقع</button><span class="hint" id="catInfo"></span></div>
     <details><summary>تصدير</summary>
      <div class="row" style="margin:6px 0"><button class="btn small" id="expCsv">تصدير CSV</button><button class="btn small" id="expJson">تصدير JSON</button></div>
     </details>
    </div></section>
   </div>

  <div data-pane="log" hidden>
   <section><h3>الكتب المستخرجة</h3><div id="histList"></div></section>
   <section><h3>سجل العمليات</h3><div class="in">
    <div class="row" style="margin-bottom:8px"><button class="btn small" id="copyLog">نسخ السجل</button><button class="btn small" id="clrLog">مسح</button></div>
    <pre class="log" id="log"></pre>
   </div></section>
  </div>
 </main>
 <footer>
  <div class="toast" id="toast" role="status" aria-live="polite" hidden><div class="tx" id="toastTx"></div><button class="btn small" id="toastAct" hidden></button><button class="tclose" id="toastX" aria-label="إغلاق">×</button></div>
  <div class="bar"><div id="barFill"></div></div>
  <div class="status" id="status">جاهز.</div>
  <div class="actions">
   <button class="btn primary" id="start">ابدأ الاستخراج</button>
   <button class="btn" id="pause" disabled>إيقاف مؤقت</button>
   <button class="btn" id="stop" disabled>إلغاء الكتاب الحالي</button>
   <span class="qinfo" id="qInfo"></span>
  </div>
  <div class="sign">Made by Ali Nawees</div>
 </footer>
 <div class="dlg" id="dlg" hidden><div class="dbox" role="alertdialog" aria-modal="true" aria-labelledby="dlgTx"><div class="dtx" id="dlgTx"></div>
  <div class="actions"><button class="btn primary" id="dlgOk">نعم</button><button class="btn" id="dlgNo">تراجع</button></div></div></div>
</div>`;

const $ = s => root.querySelector(s);
const $$ = s => Array.from(root.querySelectorAll(s));
const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const today = () => new Date().toISOString().slice(0, 10);
const fnd = n => String(n).replace(/^([\s\S]*?)(\.txt)$/, '\u2068$1\u2069\u2068$2\u2069');   // keeps «…ص90-100.txt» in the right order
const pagesTxt = n => n === 1 ? 'صفحة واحدة' : n === 2 ? 'صفحتان' : n <= 10 ? `${n} صفحات` : `${n} صفحة`;
const times = n => n === 2 ? 'مرتين' : n <= 10 ? `${n} مرات` : `${n} مرة`;

function log(msg, cls) {
  const t = new Date().toLocaleTimeString('en-GB');
  state.log.push({ t, msg });
  if (state.log.length > 3000) state.log.splice(0, 1000);
  const el = $('#log'); const line = document.createElement('div');
  if (cls) line.className = cls;
  line.textContent = `${t}  ${msg}`;
  el.appendChild(line);
  if (el.childNodes.length > 3000) el.removeChild(el.firstChild);
}
const status = (html, pct) => { $('#status').innerHTML = html; if (pct != null) $('#barFill').style.width = Math.max(0, Math.min(100, pct)) + '%'; };
const msg = html => { $('#msg').innerHTML = html; };
/* short notice above the buttons, with an optional action */
let toastTimer;
function toast(html, kind = 'info', action = null, ms = 7000) {
  const t = $('#toast');
  t.className = 'toast ' + kind; $('#toastTx').innerHTML = html;
  const a = $('#toastAct');
  if (action) { a.hidden = false; a.textContent = action.label; a.onclick = () => { action.fn(); }; } else a.hidden = true;
  t.hidden = false; t.style.animation = 'none'; void t.offsetWidth; t.style.animation = '';
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { t.hidden = true; }, ms);
}
/* confirmation inside the panel; resolves true / false */
function ask(text, okLabel = 'نعم', danger = true) {
  return new Promise(res => {
    const d = $('#dlg'); $('#dlgTx').textContent = text;
    const ok = $('#dlgOk'); ok.textContent = okLabel; ok.classList.toggle('danger', danger);
    const done = v => { d.hidden = true; ok.onclick = null; $('#dlgNo').onclick = null; d.onkeydown = null; res(v); };
    ok.onclick = () => done(true); $('#dlgNo').onclick = () => done(false);
    d.onkeydown = e => { if (e.key === 'Escape') done(false); };
    d.hidden = false; $('#dlgNo').focus();
  });
}

/* tabs */
$$('nav button').forEach(b => b.addEventListener('click', () => {
  $$('nav button').forEach(x => x.setAttribute('aria-selected', x === b));
  $$('[data-pane]').forEach(p => { p.hidden = p.dataset.pane !== b.dataset.tab; });
  if (b.dataset.tab === 'cat') { if (!$('#results').childNodes.length) renderResults(true); if (!Object.keys(CAT.works).length && !state.crawling) fetchCatalog(); }
}));
const showTab = name => root.querySelector(`nav button[data-tab="${name}"]`).click();

/* show / hide */
window.__shamelaTool = {
  version: VERSION,
  toggle() { if (host.style.display === 'none') { host.style.display = ''; $('#panel').hidden = false; $('#pill').hidden = true; } else host.style.display = 'none'; },
  destroy() { host.remove(); },
};
$('#min').onclick = () => { $('#panel').hidden = true; $('#pill').hidden = false; };
$('#pill').onclick = () => { $('#panel').hidden = false; $('#pill').hidden = true; };
$('#close').onclick = async () => {
  if (state.runner || state.crawling || LIB.running) {
    if (!(await ask('هناك عملية جارية. إغلاق الأداة يوقفها، ويبقى ما جُلب محفوظاً. هل تريد الإغلاق؟', 'إغلاق'))) return;
    state.cancelJid = state.current && state.current.jid; state.stopCrawl = true; state.stopAll = true; LIB.stop = true;
  }
  host.remove(); delete window.__shamelaTool;
};

/* settings binding */
function bindSettings() {
  $$('[data-k]').forEach(el => {
    const k = el.dataset.k;
    if (el.type === 'radio') el.checked = S[k] === el.value;
    else if (el.type === 'checkbox') el.checked = !!S[k];
    else el.value = S[k];
    if (el._bound) return;
    el._bound = true;
    el.addEventListener(el.type === 'checkbox' || el.type === 'radio' || el.tagName === 'SELECT' ? 'change' : 'input', () => {
      if (el.type === 'radio') { if (el.checked) S[k] = el.value; }
      else if (el.type === 'checkbox') S[k] = el.checked;
      else if (el.type === 'number') { const n = +el.value; if (!isNaN(n) && el.value !== '') S[k] = n; }
      else S[k] = el.value;
      saveSettings(); refreshUI();
    });
  });
}
$('#toastX').onclick = () => { $('#toast').hidden = true; };
/* collapsible settings, with a one-line summary when closed */
function applyFolds() {
  $$('section.fold').forEach(sec => sec.classList.toggle('closed', !(S.folds && S.folds[sec.dataset.fold])));
}
$$('section.fold>h3').forEach(h => {
  const t = () => { const k = h.parentNode.dataset.fold; S.folds = Object.assign({}, S.folds, { [k]: !(S.folds && S.folds[k]) }); saveSettings(); applyFolds(); };
  h.addEventListener('click', t);
  h.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); t(); } });
});
function updateSums() {
  const where = S.dest === 'folder' ? `المجلد «${state.dirHandle ? state.dirHandle.name : 'لم يُختر'}»` : 'التنزيلات';
  const split = S.scope === 'subjects' ? (S.subjSplit === 'perSubject' ? 'ملف لكل موضوع' : 'ملف واحد') : ({ perVol: 'ملف لكل جزء', perSubjAuto: 'ملف لكل موضوع رئيسي' }[S.split] || 'ملف واحد');
  $('#sum-save').textContent = `${where}${(S.dest === 'folder' || EXT) && S.subfolder ? ' / مجلد فرعي' : ''}، ${split}`;
  const fm = { page: 'الهوامش آخر كل صفحة', volume: 'الهوامش آخر الجزء', none: 'بلا هوامش' }[S.footMode];
  $('#sum-fmt').textContent = [S.markers ? 'علامات الصفحات' : 'بلا علامات صفحات', fm, S.stripTashkeel ? 'بلا تشكيل' : ''].filter(Boolean).join('، ');
  $('#sum-net').textContent = `${S.workers} طلبات متزامنة، ${S.batch} صفحة في الطلب، مهلة ${S.delayMs}ms`;
}
function refreshUI() {
  $('#volsSub').hidden = S.scope !== 'vols';
  $('#rangeSub').hidden = S.scope !== 'range';
  $('#subjSub').hidden = S.scope !== 'subjects';
  $('#splitVol').hidden = S.scope === 'subjects';
  $('#splitSubj').hidden = S.scope !== 'subjects';
  $('#suffixSub').hidden = S.split !== 'perVol' || S.scope === 'subjects';
  $('#splitAutoL').style.display = S.scope === 'range' ? 'none' : '';
  $('#subjMarksL').style.display = S.split === 'perSubjAuto' ? 'none' : '';
  $('#markerSub').hidden = !S.markers;
  const fsOK = 'showDirectoryPicker' in window;
  $('#noFsHint').hidden = fsOK;
  $('#destFolderL').style.display = fsOK ? '' : 'none';
  if (!fsOK && S.dest === 'folder') S.dest = 'download';
  $('#folderSub').hidden = S.dest !== 'folder';
  $('#subL').style.display = S.dest === 'folder' || EXT ? '' : 'none';
  if (state.book) {
    const spec = curSpec(), b = capName(baseNameFor(state.book, spec, S), 100);
    const v1 = targetVols(state.book, spec)[0] || '1';
    const subs = state.subjects || [];
    const names = S.scope === 'subjects' && S.subjSplit === 'perSubject' && subs.length
      ? [subjFileName(b, subs[0], 0, subs.length), ...(subs.length > 1 ? ['…'] : [])]
      : S.scope !== 'subjects' && S.scope !== 'range' && S.split === 'perSubjAuto' ? [capName(state.book.title, 60) + ' / ج01 - 001 - …', '…']
      : S.scope !== 'subjects' && S.split === 'perVol' ? [capName(capName(b, 90) + fill(S.volSuffix, { vol: v1 }), 110) + '.txt', '…'] : [b + '.txt'];
    $('#fnamePrev').textContent = ((S.dest === 'folder' || EXT) && S.subfolder ? capName(state.book.title, 60) + ' / ' : '') + names.map(fnd).join('  ');
  } else $('#fnamePrev').textContent = '—';
  updateSums(); renderPreview(); updateControls();
}
function renderPreview() {
  const p = state.preview; if (!p) return;
  let txt = formatPage(p.vol, p.page, p.rec, S, p.label);
  if (S.footMode === 'volume' && p.rec && p.rec.f) txt += `\n\n… (في آخر الجزء)\n(ص ${(p.rec && p.rec.l) || p.label || p.page})\n` + procFoot(p.rec.f, S);
  $('#preview').textContent = txt;
}

/* ───────── book loading ───────── */
async function loadBook(ref) {
  const r = parseRef(ref);
  if (!r) { msg('<b>الرابط غير مفهوم.</b> مثال صحيح: https://shamela.ws/book/1028 أو رقم الكتاب 1028'); return; }
  msg('جارٍ فتح الكتاب رقم ' + esc(r.id) + ' …');
  try {
    const w = await bookWork(r.id);
    if (!w) { msg(`<b>لا يوجد كتاب بالرقم ${esc(r.id)}.</b> تأكد من الرقم أو ابحث في فهرس المكتبة.`); return; }
    state.book = w;
    await IDB.set('kv', 'work:' + w.id, w);
    /* a link to one page opens its volume at that page */
    let myVol = w.volumes[0], pg = null;
    if (r.pid) for (const v of w.volumes) { const f = splitVid(w.vids[v])[1]; if (r.pid >= f && r.pid < f + (w.vpages[v] || 1)) { myVol = v; pg = r.pid - f + 1; } }
    state.preview = null;
    state.selVols = new Set(pg ? [myVol] : []);
    state.rangeVol = myVol;
    renderBook();
    state.subj = new Map(); state.subjects = []; state.tocLast = null; previewKey = ''; $('#tocSel').innerHTML = ''; $('#tq').value = ''; tocCur = null; allTocs = { id: null, loading: false, done: false, n: 0 };
    await setRangeVol(myVol, pg);
    showToc(myVol);
    loadPreview(myVol, pg || 1);
    log(`فُتح الكتاب: ${w.title} — ${w.author} (رقم ${w.id}، ${w.volumes.length === 1 ? 'جزء واحد' : w.volumes.length === 2 ? 'جزءان' : w.volumes.length + (w.volumes.length <= 10 ? ' أجزاء' : ' جزءاً')})`, 's');
    msg('');
    updateCacheInfo();
  } catch (e) { msg('<b>تعذّر فتح الكتاب:</b> ' + esc(e.message)); log('تعذّر فتح الكتاب: ' + e.message, 'e'); }
}
/* one page for the preview, saved like any fetched page */
async function getPage(b, vol, n) {
  const k = pageKey(b.id, vol, n);
  const have = await IDB.get('pages', k);
  if (have && !have.e) return have;
  const m = await fetchPages(vidOf(b, vol), [n]);
  const rec = m.get(n);
  if (rec) { await IDB.set('pages', k, rec); learnLabel(vidOf(b, vol), n, rec.l); }
  return rec || null;
}
async function loadPreview(vol, n) {
  const b = state.book; if (!b) return;
  const key = `${b.id}|${vol}|${n}`; previewKey = key;
  try {
    const rec = await getPage(b, vol, n);
    if (previewKey !== key || !state.book || state.book.id !== b.id) return;
    state.preview = { vol, page: n, rec, label: plab(vidOf(b, vol), n) };
    renderPreview();
  } catch (e) { $('#preview').textContent = 'تعذّر جلب صفحة المعاينة: ' + e.message; }
}
function renderBook() {
  const b = state.book; if (!b) return;
  const hist = state.history.filter(h => h.bookId === b.id);
  const last = hist[0];
  const note = last ? `<div class="done-note">✓ استُخرج من قبل${hist.length > 1 ? ` (${times(hist.length)})` : ''}، آخرها ${esc(last.date)}: ${esc(last.desc)}.
     <button class="linkish" data-hist="${esc(last.hid)}">عرض في السجل</button></div>` : '';
  const idTxt = `رقم الكتاب ${b.id}`;
  const pages = b.volumes.reduce((n, v) => n + (b.vpages[v] || 0), 0);
  $('#bookBox').innerHTML = `<div class="book"><div><span class="lbl">اسم الكتاب :</span></div><div class="t">${esc(b.title)}</div>
   <div><span class="lbl">المؤلف :</span> <span class="a">${esc(b.author)}</span></div>
   ${b.pub || b.print ? `<div class="m">${esc([b.pub, b.print].filter(Boolean).join('. '))}</div>` : ''}
   <div class="m">${esc(idTxt)}. عدد الأجزاء ${b.volumes.length}، ${pages > 10 ? pages.toLocaleString('en') + ' صفحة' : pagesTxt(pages)}.
   <a href="${SITE}/book/${esc(b.id)}" target="_blank">فتح في الموقع</a></div>${note}</div>`;
  $('#vols').innerHTML = b.volumes.map(v => `<button aria-pressed="${state.selVols.has(v)}" data-v="${esc(v)}">${esc(v)}</button>`).join('');
  $('#rVol').innerHTML = b.volumes.map(v => `<option value="${esc(v)}">${esc(v)}</option>`).join('');
  $('#tVol').innerHTML = $('#rVol').innerHTML;
  $('#rVol').value = state.rangeVol;
  refreshUI();
}
function rangeHint() {
  const b = state.book; if (!b) return;
  const vid = vidOf(b, state.rangeVol), n = b.vpages[state.rangeVol] || 1;
  const a = state.rangeFrom, z = state.rangeTo;
  const sel = a >= 1 && z >= a && z <= n ? ` المختار: الصفحات المطبوعة ${prng(vid, a, z)}.` : '';
  $('#rHint').textContent = `الجزء ${state.rangeVol}: ${n} صفحة في الموقع (المطبوعة ${prng(vid, 1, n)}).${sel}`;
}
async function setRangeVol(vol, page) {
  state.rangeVol = vol;
  $('#rHint').textContent = 'جارٍ معرفة صفحات الجزء…';
  try {
    const [f, l] = await volRange(state.book.id, vol);
    state.rangeFrom = page || f; state.rangeTo = page ? Math.min(l, page + 49) : l;
    $('#rFrom').value = state.rangeFrom; $('#rTo').value = state.rangeTo; $('#rFrom').max = l; $('#rTo').max = l;
    try { await getLabels(vidOf(state.book, vol)); } catch (e) {}
    rangeHint();
  } catch (e) { $('#rHint').textContent = e.message; }
  refreshUI();
}
$('#load').onclick = () => loadBook($('#ref').value);
$('#ref').addEventListener('keydown', e => { if (e.key === 'Enter') loadBook($('#ref').value); });
$('#useCur').onclick = () => { $('#ref').value = location.href; loadBook(location.href); };
$('#bookBox').addEventListener('click', e => { const h = e.target.closest('[data-hist]'); if (h) showHist(h.dataset.hist); });
$('#vols').addEventListener('click', e => {
  const btn = e.target.closest('button[data-v]'); if (!btn) return;
  const v = btn.dataset.v; state.selVols.has(v) ? state.selVols.delete(v) : state.selVols.add(v);
  btn.setAttribute('aria-pressed', state.selVols.has(v)); refreshUI();
});
$('#vAll').onclick = () => { if (state.book) { state.selVols = new Set(state.book.volumes); renderBook(); } };
$('#vNone').onclick = () => { state.selVols = new Set(); renderBook(); };
$('#vSpec').addEventListener('change', () => {
  if (!state.book) return;
  const set = new Set();
  $('#vSpec').value.replace(/،/g, ',').split(',').forEach(part => {
    part = part.trim(); if (!part) return;
    const m = part.match(/^(\d+)\s*-\s*(\d+)$/);
    if (m) for (let i = +m[1]; i <= +m[2]; i++) set.add(String(i)); else set.add(part);
  });
  state.selVols = new Set(state.book.volumes.filter(v => set.has(v))); renderBook();
});
$('#rVol').onchange = () => { setRangeVol($('#rVol').value); loadPreview($('#rVol').value, 1); };
$('#rFrom').oninput = () => { state.rangeFrom = +$('#rFrom').value; rangeHint(); refreshUI(); };
$('#rTo').oninput = () => { state.rangeTo = +$('#rTo').value; rangeHint(); refreshUI(); };
$('#rFrom').onchange = () => { if (state.book && state.rangeFrom >= 1) loadPreview(state.rangeVol, state.rangeFrom); };

/* ───────── book index (فهرس الكتاب) ───────── */
/* in a work of several volumes the card's first level is «الجزء الأول …»: the volumes themselves, which give their place to their entries */
const isVolHead = t => /^(الجزء|المجلد|ج )/.test(norm(t));
async function tocBranch(id, x) {
  const r = await getRaw(`${SITE}/ajax/titlechilds/${id}/${x}`, { credentials: 'same-origin' }, S.retries);
  if (!r) return [];
  const ul = new DOMParser().parseFromString(UTF8.decode(r.u8), 'text/html').querySelector('ul');
  return ul ? tocList(ul) : [];
}
async function loadToc(id, vol) {
  const key = id + '|' + vol;
  if (TOC[key]) return TOC[key];
  const b = WORKS[id] || state.book || await bookWork(id); const vid = vidOf(b, vol);
  const saved = await IDB.get('kv', 'toc:' + vid);
  if (saved) return (TOC[key] = Object.assign({}, saved, { entries: saved.entries.map(e => Object.assign({}, e, { vol })) }));
  const d = await apiBook(id);
  const first = splitVid(vid)[1], last = first + (b.vpages[vol] || 1) - 1, multi = b.volumes.length > 1, entries = [];
  const walk = async (list, end, lv, top) => {
    const need = list.filter((e, i) => !e.k.length && e.x && (i + 1 < list.length ? list[i + 1].p : end) > first && e.p <= last);
    for (let j = 0; j < need.length; j += 4) await Promise.all(need.slice(j, j + 4).map(async e => { e.k = await tocBranch(id, e.x); }));
    for (let i = 0; i < list.length; i++) {
      const e = list[i], stop = i + 1 < list.length ? list[i + 1].p : end;
      if (stop <= first || e.p > last) continue;              // nothing of this branch is in the volume
      const skip = multi && top && isVolHead(e.t);
      if (!skip && e.p >= first && e.p <= last) entries.push({ t: e.t, vol, page: e.p - first + 1, pl: '', lv: Math.min(lv, 6) });
      await walk(e.k, stop, skip ? lv : lv + 1, false);
    }
  };
  await walk(d ? d.toc : [], Infinity, 1, true);
  const res = { entries };
  await IDB.set('kv', 'toc:' + vid, res);
  return (TOC[key] = res);
}
let tocCur = null;            // the volume being browsed
let tocRows = [];             // rows on screen, in order: [{ tv, i }]
const subjKey = (tv, i) => tv + '|' + i;
const tocOf = tv => state.book && TOC[state.book.id + '|' + tv];
let allTocs = { id: null, loading: false, done: false, n: 0 };

async function showToc(vol) {
  const b = state.book; if (!b) return;
  $('#tVol').value = vol;
  tocCur = { vol };
  if (!tocOf(vol)) $('#tocBox').innerHTML = '<div class="empty">جارٍ قراءة الفهرس…</div>';
  try {
    await loadToc(b.id, vol);
    if (!state.book || state.book.id !== b.id) return;
    renderToc(false);
  } catch (e) { $('#tocBox').innerHTML = `<div class="empty">تعذّرت قراءة الفهرس: ${esc(e.message)}</div>`; }
}
/* reads every volume's index once (cached afterwards), so search covers the whole book */
async function loadAllTocs() {
  const b = state.book; if (!b) return;
  if (allTocs.id === b.id && (allTocs.loading || allTocs.done)) return;
  allTocs = { id: b.id, loading: true, done: false, n: 0 };
  for (const v of b.volumes) {
    if (!state.book || state.book.id !== b.id) return;
    try { await loadToc(b.id, v); } catch (e) { log(`تعذّرت قراءة فهرس الجزء ${v}: ${e.message}`, 'e'); }
    allTocs.n++;
    if ($('#tq').value.trim()) renderToc(true);
  }
  allTocs.loading = false; allTocs.done = true;
  if ($('#tq').value.trim()) renderToc(true);
}
function rowHtml(tv, i, e, showVol) {
  const on = state.subj.has(subjKey(tv, i));
  return `<button role="checkbox" data-tv="${esc(tv)}" data-ti="${i}" aria-checked="${on}" style="padding-right:${10 + (e.lv - 1) * 16}px"><span class="box"></span><span class="t">${esc(e.t)}</span><span class="pg">${showVol ? 'ج' + esc(e.vol) + ' ' : ''}ص ${esc(e.pl || e.page)}</span></button>`;
}
function renderToc(keepScroll) {
  const b = state.book; if (!b || !tocCur) return;
  const box = $('#tocBox');
  const prev = box.querySelector('.toc'); const top = prev ? prev.scrollTop : 0;
  const words = norm($('#tq').value).split(/\s+/).filter(Boolean);
  tocRows = [];
  let html = '';
  if (!words.length) {
    const toc = tocOf(tocCur.vol);
    if (!toc) { box.innerHTML = '<div class="empty">جارٍ قراءة الفهرس…</div>'; return; }
    const E = toc.entries;
    if (!E.length) { box.innerHTML = '<div class="empty">لا يوجد فهرس لهذا الجزء في الموقع. اختر الصفحات يدوياً من «صفحات من جزء واحد».</div>'; $('#tocCount').textContent = ''; return; }
    const multi = E.some(e => e.vol !== tocCur.vol);
    E.forEach((e, i) => { tocRows.push({ tv: tocCur.vol, i }); html += rowHtml(tocCur.vol, i, e, multi); });
    $('#tocCount').textContent = `${E.length} عنواناً في الجزء ${tocCur.vol}`;
  } else {
    const seen = new Set();
    for (const v of b.volumes) {
      const toc = tocOf(v); if (!toc || !toc.entries.length) continue;
      if (toc.link) { if (seen.has(toc.link)) continue; seen.add(toc.link); }
      const part = [];
      toc.entries.forEach((e, i) => { if (words.every(w => norm(e.t).includes(w))) { tocRows.push({ tv: v, i }); part.push(rowHtml(v, i, e, true)); } });
      if (part.length) html += `<div class="tvh">الجزء ${esc(v)}<span>${part.length}</span></div>` + part.join('');
    }
    const loading = allTocs.loading && allTocs.id === b.id;
    if (loading) html = `<div class="tvh loading">جارٍ قراءة فهارس الأجزاء ${allTocs.n} / ${b.volumes.length}…</div>` + html;
    if (!tocRows.length && !loading) html = '<div class="empty" style="margin:8px">لا عناوين مطابقة في فهارس الكتاب كله.</div>';
    $('#tocCount').textContent = `${tocRows.length} نتيجة في الكتاب كله`;
  }
  box.innerHTML = `<div class="toc">${html}</div>`;
  if (keepScroll) box.querySelector('.toc').scrollTop = top;
}
/* tick marks are updated in place, so the list never jumps */
function syncRows() {
  $$('#tocBox [data-ti]').forEach(r => r.setAttribute('aria-checked', state.subj.has(subjKey(r.dataset.tv, r.dataset.ti))));
}
const setSubj = (tv, i, on) => on ? state.subj.set(subjKey(tv, i), true) : state.subj.delete(subjKey(tv, i));
function setHeading(tv, i, on) {                // a heading takes its sub-headings with it
  const E = tocOf(tv).entries;
  setSubj(tv, i, on);
  for (let k = i + 1; E[k] && E[k].lv > E[i].lv && E[k].vol === E[i].vol; k++) setSubj(tv, k, on);
}
const rowPos = (tv, i) => tocRows.findIndex(r => r.tv === tv && r.i === i);
const cleanHead = t => t.replace(/^\s*\[|\]\s*$/g, '').replace(/\s+/g, ' ').trim();
async function computeSubjects() {
  const b = state.book, out = [], groups = {};
  for (const k of state.subj.keys()) { const c = k.lastIndexOf('|'); (groups[k.slice(0, c)] = groups[k.slice(0, c)] || []).push(+k.slice(c + 1)); }
  for (const tv of Object.keys(groups)) {
    const toc = tocOf(tv); if (!toc) continue;
    const E = toc.entries, idx = groups[tv].sort((x, y) => x - y);
    for (let s0 = 0; s0 < idx.length;) {
      let e = s0;
      while (e + 1 < idx.length && idx[e + 1] === idx[e] + 1 && E[idx[e + 1]].vol === E[idx[s0]].vol) e++;
      const a = idx[s0], z = idx[e], vol = E[a].vol;
      const [, last] = await volRange(b.id, vol);
      try { await getLabels(vidOf(b, vol)); } catch (e) {}
      const nxt = E[z + 1];
      const to = nxt && nxt.vol === vol ? Math.max(E[z].page, nxt.page)      // include the page where the next heading starts
        : toc.tocVol === vol ? Math.max(E[z].page, toc.tocPage - 1) : last;
      out.push({ tv, a, z, vol, from: E[a].page, to: Math.max(E[a].page, Math.min(to, last)), label: z > a ? `${cleanHead(E[a].t)} إلى ${cleanHead(E[z].t)}` : cleanHead(E[a].t) });
      s0 = e + 1;
    }
  }
  const vi = v => b.volumes.indexOf(v);
  out.forEach(x => withLabels(b, x));
  return out.sort((x, y) => vi(x.vol) - vi(y.vol) || x.from - y.from || x.a - y.a);
}
let previewKey = '';
async function subjectsChanged() {
  if (!state.book) return;
  state.subjects = await computeSubjects();
  if (state.subjects.length && S.scope !== 'subjects') { S.scope = 'subjects'; saveSettings(); bindSettings(); }
  const L = state.subjects;
  $('#subjHint').textContent = L.length ? `المعلَّم: ${L.length === 1 ? 'موضوع واحد' : L.length + ' مواضيع'}، ${pagesTxt(L.reduce((n, x) => n + x.to - x.from + 1, 0))} تقريباً.` : 'علّم المواضيع في قسم «فهرس الكتاب» أدناه.';
  $('#tocSel').innerHTML = L.length ? `<div><span class="lbl">المواضيع المختارة (${L.length}) :</span> <button class="linkish" id="tocClear">إلغاء الكل</button></div>` +
    L.map((x, k) => `<div class="subj"><button class="linkish" data-rm="${k}" title="إزالة" aria-label="إزالة">✕</button> ${esc(x.label)} <span class="hint">(ج ${esc(x.vol)}، ص ${esc(pr(x))})</span></div>`).join('') : '';
  refreshUI();
  const f = L[0];
  if (f && previewKey !== `${state.book.id}|${f.vol}|${f.from}`) loadPreview(f.vol, f.from);
}
/* press and drag over headings to tick (or untick) many at once; Shift-click ticks a range */
let drag = null;
$('#tocBox').addEventListener('pointerdown', e => {
  const r = e.target.closest('[data-ti]'); if (!r || e.button !== 0) return;
  e.preventDefault();
  const tv = r.dataset.tv, i = +r.dataset.ti;
  if (e.shiftKey && state.tocLast) {
    const a = rowPos(state.tocLast.tv, state.tocLast.i), z = rowPos(tv, i);
    if (a >= 0 && z >= 0) { for (let k = Math.min(a, z); k <= Math.max(a, z); k++) setSubj(tocRows[k].tv, tocRows[k].i, true); }
    else setHeading(tv, i, true);
    state.tocLast = { tv, i }; syncRows(); subjectsChanged(); return;
  }
  const on = !state.subj.has(subjKey(tv, i));
  setHeading(tv, i, on);
  drag = { on }; state.tocLast = { tv, i }; syncRows();
});
$('#tocBox').addEventListener('pointerover', e => {
  if (!drag) return;
  const r = e.target.closest('[data-ti]'); if (!r) return;
  setSubj(r.dataset.tv, +r.dataset.ti, drag.on); state.tocLast = { tv: r.dataset.tv, i: +r.dataset.ti }; syncRows();
});
$('#tocBox').addEventListener('pointermove', e => {
  if (!drag) return;
  const t = $('#tocBox .toc'); if (!t) return;
  const rc = t.getBoundingClientRect();
  if (e.clientY > rc.bottom - 28) t.scrollTop += 16; else if (e.clientY < rc.top + 28) t.scrollTop -= 16;
});
const endDrag = () => { if (drag) { drag = null; subjectsChanged(); } };
document.addEventListener('pointerup', endDrag, true);
$('#tocBox').addEventListener('click', e => {         // keyboard (Enter / Space)
  if (e.detail !== 0) return;
  const r = e.target.closest('[data-ti]'); if (!r) return;
  const tv = r.dataset.tv, i = +r.dataset.ti;
  setHeading(tv, i, !state.subj.has(subjKey(tv, i))); state.tocLast = { tv, i }; syncRows(); subjectsChanged();
});
$('#tAll').onclick = () => { tocRows.forEach(r => setSubj(r.tv, r.i, true)); syncRows(); subjectsChanged(); };
$('#tNone').onclick = () => { tocRows.forEach(r => setSubj(r.tv, r.i, false)); syncRows(); subjectsChanged(); };
$('#tocSel').addEventListener('click', async e => {
  if (e.target.id === 'tocClear') {
    if (!(await ask(`إلغاء اختيار المواضيع كلها (${state.subjects.length})؟`, 'إلغاء الكل'))) return;
    state.subj.clear(); syncRows(); subjectsChanged(); return;
  }
  const r = e.target.closest('[data-rm]'); if (!r) return;
  const x = state.subjects[+r.dataset.rm]; if (!x) return;
  for (let k = x.a; k <= x.z; k++) state.subj.delete(subjKey(x.tv, k));
  syncRows(); subjectsChanged();
});
$('#tVol').onchange = () => { $('#tq').value = ''; showToc($('#tVol').value); };
let tqTimer;
$('#tq').addEventListener('input', () => {
  clearTimeout(tqTimer);
  tqTimer = setTimeout(() => { if ($('#tq').value.trim()) loadAllTocs(); renderToc(false); }, 150);
});

/* main subjects of a volume, from its index: headings of the top level when the index has levels;
   in a flat index, headings that begin with كتاب / باب / فصل / مقدمة / خاتمة / تمهيد (the rest stay inside them) */
const MAIN_RE = /^(?:ال)?(?:كتاب|باب|فصل|مقدم|مقدّم|خاتم|تمهيد)/;
function mainSegments(vol, first, last, toc) {
  if (!toc || !toc.entries || !toc.entries.length) return null;
  const E = toc.entries.map((e, i) => Object.assign({ i }, e)).filter(e => e.vol === vol).sort((a, b) => a.page - b.page || a.i - b.i);
  if (!E.length) return null;
  const end = toc.tocVol === vol && toc.tocPage > first ? Math.min(last, toc.tocPage - 1) : last;
  const minLv = Math.min(...E.map(e => e.lv));
  let main = E.some(e => e.lv !== minLv) ? E.filter(e => e.lv === minLv) : E.filter(e => MAIN_RE.test(cleanHead(e.t).replace(/^[\s(\-–«"]+/, '')));
  if (!main.length) main = E;
  main = main.filter(e => e.page >= first && e.page <= end);
  if (!main.length) return null;
  const segs = [];
  if (main[0].page > first) segs.push({ vol, from: first, to: main[0].page - 1, label: 'مقدمة', subs: [] });
  main.forEach((m, k) => {
    const nx = main[k + 1];
    const to = nx ? Math.max(m.page, nx.page) : end;             // the page where the next subject starts is included
    const subs = E.filter(e => e !== m && e.i > m.i && (!nx || e.i < nx.i)).map(e => cleanHead(e.t));
    segs.push({ vol, from: m.page, to: Math.max(m.page, Math.min(to, end)), label: cleanHead(m.t), subs });
  });
  return segs;
}
/* index headings by page, for writing them into the text */
function marksFor(vol, toc) {
  const m = new Map();
  if (toc && toc.entries) toc.entries.forEach(e => { if (e.vol === vol) { if (!m.has(e.page)) m.set(e.page, []); m.get(e.page).push(e); } });
  return m;
}
const subjHeader = g => `الموضوع: ${g.label}\nالجزء ${g.vol}، الصفحات ${pr(g)}` + (g.subs && g.subs.length ? `\nيشمل: ${g.subs.join('، ')}` : '');
const JOBTOC = new WeakMap();

/* folder */
async function restoreDir() {
  try { const h = await IDB.get('kv', 'dirHandle'); if (h) { state.dirHandle = h; $('#dirName').textContent = 'المجلد: ' + h.name; } } catch (e) {}
}
$('#pickDir').onclick = async () => {
  try {
    const h = await window.showDirectoryPicker({ id: 'ablib', mode: 'readwrite' });
    state.dirHandle = h; await IDB.set('kv', 'dirHandle', h);
    $('#dirName').textContent = 'المجلد: ' + h.name;
    S.dest = 'folder'; saveSettings(); bindSettings(); refreshUI(); toast(`سيُحفظ في المجلد «${esc(h.name)}».`, 'ok');
  } catch (e) { if (e.name !== 'AbortError') log('تعذّر اختيار المجلد: ' + e.message, 'e'); }
};
async function ensurePerm(h) {
  try {
    let p = await h.queryPermission({ mode: 'readwrite' });
    if (p !== 'granted') p = await h.requestPermission({ mode: 'readwrite' });
    return p === 'granted';
  } catch (e) { return false; }
}
async function updateCacheInfo() {
  if (!state.book) { $('#cacheInfo').textContent = ''; return; }
  $('#cacheInfo').textContent = `محفوظ لهذا الكتاب: ${await IDB.countPrefix('pages', state.book.id + '|')} صفحة`;
}
$('#clearBook').onclick = async () => {
  if (!state.book) return;
  if (state.current && state.current.book.id === state.book.id) { alert('هذا الكتاب قيد الاستخراج الآن.'); return; }
  if (!(await ask(`ستُحذف الصفحات المحفوظة وفهرس الكتاب من «${state.book.title}»، وتُجلب من الموقع من جديد عند الاستخراج القادم. لا يمكن التراجع. متابعة؟`, 'احذف المحفوظ'))) return;
  await IDB.delPrefix('pages', state.book.id + '|');
  for (const v of state.book.volumes) { const vid = vidOf(state.book, v); await IDB.del('kv', 'toc:' + vid); await IDB.del('kv', 'labels:' + vid); delete LABELS[vid]; delete TOC[state.book.id + '|' + v]; }
  updateCacheInfo(); log('مُسحت الصفحات والفهارس المحفوظة للكتاب ' + state.book.id);
};
$('#resetSet').onclick = async () => {
  if (!(await ask('إعادة كل الإعدادات (الاسم، الحفظ، التنسيق، الشبكة) إلى قيمها الأولى؟', 'إعادة الإعدادات'))) return;
  S = Object.assign({}, DEFAULTS); saveSettings(); bindSettings(); applyFolds(); refreshUI();
};

/* ───────── queue ───────── */
const saveQueue = () => IDB.set('kv', 'queue', state.queue).catch(e => log('تعذّر حفظ قائمة الانتظار: ' + e.message, 'e'));
const STATUS_TXT = { waiting: 'في الانتظار', running: 'جارٍ', done: 'تم', incomplete: 'ناقص', failed: 'فشل', cancelled: 'أُلغي' };
const FINISHED = s => !['waiting', 'running'].includes(s);
function updateControls() {
  const waiting = state.queue.filter(j => j.status === 'waiting').length;
  $('#qCount').textContent = waiting + (state.runner ? 1 : 0) || '';
  $('#start').textContent = state.runner ? 'أضف إلى قائمة الانتظار' : 'ابدأ الاستخراج';
  $('#pause').disabled = !state.runner; $('#stop').disabled = !state.runner && !libBusy();
  $('#pause').textContent = state.paused ? 'متابعة' : 'إيقاف مؤقت';
  $('#qInfo').textContent = waiting ? `في الانتظار: ${waiting}` : '';
  $('#qRun').disabled = state.runner || !waiting;
}
function jobRow(j, kind, pos, nWait) {
  const pct = j.total ? Math.round(j.done / j.total * 100) : 0;
  let btns = '';
  if (kind === 'wait') btns = `<button class="btn small" data-qa="up" data-j="${j.jid}" ${pos === 0 ? 'disabled' : ''} title="أبكر">▲</button><button class="btn small" data-qa="down" data-j="${j.jid}" ${pos === nWait - 1 ? 'disabled' : ''} title="أبعد">▼</button><button class="btn small" data-qa="now" data-j="${j.jid}">ابدأه الآن</button><button class="btn small warn" data-qa="rm" data-j="${j.jid}">حذف</button>`;
  else if (j.status === 'incomplete' || j.status === 'failed' || j.status === 'cancelled') btns = `<button class="btn small" data-qa="retry" data-j="${j.jid}">إعادة المحاولة</button>${j.status === 'incomplete' ? `<button class="btn small" data-qa="save" data-j="${j.jid}">احفظ رغم النقص</button>` : ''}<button class="btn small" data-qa="rm" data-j="${j.jid}">إزالة</button>`;
  else if (j.status === 'done') btns = `<button class="btn small" data-qa="hist" data-j="${j.jid}">عرض في السجل</button><button class="btn small" data-qa="rm" data-j="${j.jid}">إزالة</button>`;
  const prog = kind === 'run' || (j.total && j.status !== 'done' && kind !== 'wait') ? `<div class="mini"><div style="width:${pct}%"></div></div>` : '';
  const when = kind === 'fin' && j.ended ? `${j.ended.slice(0, 10)} ${new Date(j.ended).toLocaleTimeString('en-GB').slice(0, 5)}. ` : '';
  const eta = kind === 'run' && j.eta ? `المتبقي ${j.eta}. ` : '';
  return `<div class="job ${kind}"><div><span class="chip ${j.status}">${kind === 'wait' ? (pos === 0 ? 'التالي' : 'رقم ' + (pos + 1)) : STATUS_TXT[j.status]}</span><span class="t">${esc(j.book.title)}</span></div>
   <div class="m">${esc(j.book.author)}. ${esc(j.desc)}. ${j.total ? `${j.done} / ${j.total} صفحة. ` : ''}${eta}${j.failed && j.failed.length ? `ناقص ${pagesTxt(j.failed.length)}. ` : ''}${when}${j.error ? esc(j.error) : ''}</div>
   <div class="m">${esc(fnd(capName(j.name, 100) + '.txt'))}${j.dest === 'folder' ? ` ← مجلد ${esc(j.dirName || '')}` : ' ← التنزيلات'}</div>${prog}
   <div class="row">${btns}</div></div>`;
}
function renderQueue() {
  const q = state.queue;
  const run = q.filter(j => j.status === 'running');
  const wait = q.filter(j => j.status === 'waiting');
  const fin = q.filter(j => FINISHED(j.status)).sort((a, b) => (b.ended || b.added).localeCompare(a.ended || a.added));
  const sec = (title, n, rows) => `<div class="qh">${title}${n != null ? `<span>${n}</span>` : ''}</div>${rows}`;
  $('#qList').innerHTML = q.length
    ? (run.length ? sec('جارٍ الآن', null, run.map(j => jobRow(j, 'run')).join('')) : '') +
      (wait.length ? sec('في الانتظار، بترتيب التشغيل', wait.length, wait.map((j, k) => jobRow(j, 'wait', k, wait.length)).join('')) : '') +
      (fin.length ? sec('المنتهية، الأحدث أولاً', fin.length, fin.map(j => jobRow(j, 'fin')).join('')) : '')
    : '<div class="empty" style="margin:10px">القائمة فارغة. اختر كتاباً واضغط «ابدأ الاستخراج»، وأثناء العمل يتحول الزر إلى «أضف إلى قائمة الانتظار».</div>';
  updateControls();
}
function moveWaiting(j, dir) {             // swap with the neighbouring waiting book in run order
  const q = state.queue, wait = q.filter(x => x.status === 'waiting');
  const k = wait.indexOf(j), other = wait[k + dir]; if (!other) return;
  const a = q.indexOf(j), b = q.indexOf(other); [q[a], q[b]] = [q[b], q[a]];
}
function putFirstWaiting(j) {
  const q = state.queue; q.splice(q.indexOf(j), 1);
  const at = q.findIndex(x => x.status === 'waiting'); q.splice(at < 0 ? q.length : at, 0, j);
}
$('#qList').addEventListener('click', async e => {
  const b = e.target.closest('[data-qa]'); if (!b) return;
  const q = state.queue, i = q.findIndex(j => j.jid === b.dataset.j); if (i < 0) return;
  const j = q[i], a = b.dataset.qa;
  if (a === 'up') moveWaiting(j, -1);
  else if (a === 'down') moveWaiting(j, 1);
  else if (a === 'now') {
    if (j.dest === 'folder' && j.dirHandle) await ensurePerm(j.dirHandle);
    putFirstWaiting(j);
    if (state.current) { state.preempt = state.current.jid; state.cancelJid = state.current.jid; state.paused = false; log(`يبدأ الآن: ${j.book.title}، ويعود «${state.current.book.title}» ليكمل بعده.`); }
    else runQueue();
  }
  else if (a === 'rm') {
    const what = j.status === 'waiting' ? 'حذف هذا الكتاب من قائمة الانتظار؟' : 'إزالة هذا السطر من القائمة؟ (لا يُحذف الملف ولا سجله)';
    if (!(await ask(`${what}\n«${j.book.title}» — ${j.desc}`, j.status === 'waiting' ? 'حذف' : 'إزالة'))) return;
    q.splice(q.indexOf(j), 1);
  }
  else if (a === 'retry') {
    if (j.dest === 'folder' && j.dirHandle) await ensurePerm(j.dirHandle);
    j.status = 'waiting'; j.error = ''; j.failed = []; j.ended = null;
    const at = q.findIndex(x => x.status === 'waiting' && x !== j); q.splice(q.indexOf(j), 1); q.splice(at < 0 ? q.length : (at > q.indexOf(j) ? at - 1 : at), 0, j);
    runQueue();
  }
  else if (a === 'save') { try { await finishJob(j, true); } catch (err) { log('خطأ في الحفظ: ' + friendlyError(err), 'e'); } }
  else if (a === 'hist') { if (j.hid) showHist(j.hid); return; }
  saveQueue(); renderQueue();
});
$('#qRun').onclick = async () => {
  for (const j of state.queue) if (j.status === 'waiting' && j.dest === 'folder' && j.dirHandle) await ensurePerm(j.dirHandle);
  runQueue();
};
$('#qClear').onclick = async () => {
  const n = state.queue.filter(j => FINISHED(j.status)).length; if (!n) return;
  if (!(await ask(`إزالة ${n} من الكتب المنتهية من القائمة؟ (لا تُحذف الملفات ولا سجلها)`, 'إزالة'))) return;
  state.queue = state.queue.filter(j => !FINISHED(j.status)); saveQueue(); renderQueue();
};

$('#start').onclick = async () => {
  const b = state.book;
  if (!b) { msg('<b>اختر كتاباً أولاً.</b>'); showTab('ex'); return; }
  const spec = curSpec();
  if (spec.scope === 'subjects' && !spec.subjects.length) { toast('<b>لم تعلّم أي موضوع</b> في «فهرس الكتاب».', 'err'); return; }
  if (!targetVols(b, spec).length) { toast('<b>لم تحدد أي جزء.</b>', 'err'); return; }
  if (spec.scope === 'range' && !(spec.range.from >= 1 && spec.range.to >= spec.range.from && spec.range.to <= (b.vpages[spec.range.vol] || Infinity))) { toast('<b>مدى الصفحات غير صحيح.</b>', 'err'); return; }
  if (S.dest === 'folder') {
    if (!state.dirHandle) { toast('<b>اختر مجلد الحفظ أولاً</b> أو اختر «مجلد التنزيلات».', 'err'); return; }
    if (!(await ensurePerm(state.dirHandle))) { toast('<b>لم يُسمح بالكتابة في المجلد.</b>', 'err'); return; }
  }
  const same = state.queue.find(j => (j.status === 'waiting' || j.status === 'running') && j.book.id === b.id && JSON.stringify(j.spec) === JSON.stringify(spec));
  if (same && !(await ask(`هذا الكتاب بالاختيار نفسه ${same.status === 'running' ? 'قيد الاستخراج الآن' : 'موجود في قائمة الانتظار'}. إضافته مرة أخرى؟`, 'أضف مرة أخرى', false))) return;
  const o = JSON.parse(JSON.stringify(S));
  const job = {
    jid: Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
    book: JSON.parse(JSON.stringify({ id: b.id, title: b.title, author: b.author, pub: b.pub || '', print: b.print || '', src: b.src, volumes: b.volumes, vids: b.vids, vpages: b.vpages })),
    spec, o, name: baseNameFor(b, spec, o), desc: scopeDesc(spec, b),
    dest: o.dest, dirHandle: o.dest === 'folder' ? state.dirHandle : null, dirName: o.dest === 'folder' ? state.dirHandle.name : '',
    status: 'waiting', done: 0, total: 0, failed: [], added: new Date().toISOString(),
  };
  state.queue.push(job); saveQueue(); renderQueue();
  const btn = $('#start');
  if (state.runner) {
    const n = state.queue.filter(j => j.status === 'waiting').length;
    log(`أُضيف إلى قائمة الانتظار: ${b.title} (${job.desc})`);
    toast(`✓ أُضيف إلى قائمة الانتظار: <b>${esc(b.title)}</b> (${esc(job.desc)}). ترتيبه ${n}.`, 'ok', { label: 'عرض القائمة', fn: () => showTab('q') });
    btn.classList.add('added'); btn.textContent = '✓ أُضيف';
    setTimeout(() => { btn.classList.remove('added'); updateControls(); }, 1300);
    $('#qCount').classList.remove('pulse'); void $('#qCount').offsetWidth; $('#qCount').classList.add('pulse');
  } else toast(`بدأ الاستخراج: <b>${esc(b.title)}</b> (${esc(job.desc)}).`, 'info');
  runQueue();
};
$('#pause').onclick = () => {
  state.paused = !state.paused; meter.reset();
  log(state.paused ? 'إيقاف مؤقت' : 'متابعة'); updateControls();
  if (state.paused && state.current) status(`<b>متوقف مؤقتاً</b>: ${esc(state.current.book.title)} — ${state.current.done} / ${state.current.total}`);
};
$('#stop').onclick = async () => {
  if (!state.current && libBusy()) { libSkip(); return; }   // during the whole-library download it skips the library's current book
  const c = state.current; if (!c) return;
  if (!(await ask(`إلغاء استخراج «${c.book.title}»؟\nما جُلب من صفحات يبقى محفوظاً، و«إعادة المحاولة» تكمل من حيث توقف.`, 'إلغاء الكتاب'))) return;
  if (state.current !== c) return;
  state.cancelJid = c.jid; state.paused = false; log('جارٍ إلغاء الكتاب الحالي…');
};

/* speed meter: recent pages only, so the estimate follows the real current speed */
const meter = {
  t: [],
  reset() { this.t = []; },
  tick() { const n = performance.now(); this.t.push(n); while (this.t.length > 40) this.t.shift(); while (this.t.length > 2 && n - this.t[0] > 90000) this.t.shift(); },
  rate() {
    if (this.t.length < 6) return null;
    const span = (performance.now() - this.t[0]) / 1000;
    return span > 0 ? (this.t.length - 1) / span : null;
  },
};
/* exact duration, for the log: 45 ث / 3 د 12 ث / 1 س 4 د */
function fmtElapsed(ms) {
  const s = Math.max(0, Math.round(ms / 1000)), h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60), x = s % 60;
  return h ? `${h} س ${m} د` : m ? `${m} د ${x} ث` : `${x} ث`;
}
const jobDur = job => (job.elapsed || 0) + (job.runT0 ? Date.now() - job.runT0 : 0);
function fmtTime(sec) {
  if (!isFinite(sec) || sec < 0) return '…';
  if (sec < 60) return 'أقل من دقيقة';
  const h = Math.floor(sec / 3600), m = Math.round(sec % 3600 / 60);
  return h ? `${h} س ${m} د` : `${m} د`;
}
function friendlyError(e) {
  const m = (e && (e.name + ' ' + e.message)) || String(e);
  if (/NotFoundError|could not be found/i.test(m)) return 'لم يُعثر على مسار الحفظ: ربما نُقل المجلد أو حُذف، أو أن المسار أطول مما يسمح به ويندوز.';
  if (/NotAllowedError|permission/i.test(m)) return 'لا يوجد إذن بالكتابة في المجلد.';
  if (/Quota|space/i.test(m)) return 'لا توجد مساحة كافية للحفظ.';
  return (e && e.message) || String(e);
}

async function runQueue() {
  if (state.runner) return;
  if (LIB.running) { toast('تنزيل المكتبة يعمل الآن؛ ستبدأ قائمة الانتظار عند إيقافه أو انتهائه.', 'info'); return; }
  state.runner = true; state.stopAll = false; updateControls();
  try {
    for (;;) {
      if (state.stopAll) break;
      const job = state.queue.find(j => j.status === 'waiting');
      if (!job) break;
      await runJob(job);
    }
  } finally {
    state.runner = false; state.current = null; state.paused = false; updateControls(); renderQueue();
    const left = state.queue.filter(j => j.status === 'waiting').length;
    if (!left && !state.stopAll && state.lastStatus === 'done') status('<b>انتهت قائمة الانتظار.</b>', 100);
    else if (state.lastStatus === 'cancelled') status('<b>أُلغي الاستخراج.</b> ما جُلب محفوظ، و«إعادة المحاولة» في قائمة الانتظار تكمل من حيث توقف.');
    else if (state.lastStatus === 'incomplete') status('<b>بقيت صفحات لم تُجلب.</b> افتح قائمة الانتظار لإعادة المحاولة أو الحفظ رغم النقص.');
    else if (state.lastStatus === 'failed') status('<b>تعذّر إكمال الكتاب الأخير.</b> السبب مكتوب في قائمة الانتظار.');
  }
}
async function runJob(job) {
  const b = job.book, o = job.o;
  WORKS[b.id] = WORKS[b.id] || b;
  state.current = job; state.cancelJid = null; state.paused = false; meter.reset();
  job.runT0 = Date.now(); job.status = 'running'; job.error = ''; job.failed = []; job.eta = ''; job.fetchedNow = 0; job.emptyNow = 0;
  saveQueue(); renderQueue();
  const cancelled = () => state.cancelJid === job.jid || state.stopAll;
  try {
    status(`<b>${esc(b.title)}</b>: جارٍ معرفة عدد الصفحات…`, 0);
    const vols = targetVols(b, job.spec);
    const plan = [];
    if (job.spec.scope === 'subjects') job.spec.subjects.forEach(x => plan.push({ vol: x.vol, from: x.from, to: x.to, label: x.label }));
    else if (job.spec.scope === 'range') plan.push({ vol: job.spec.range.vol, from: job.spec.range.from, to: job.spec.range.to });
    else {
      const ranges = {}; let i = 0;
      const w = async () => { while (i < vols.length && !cancelled()) { const v = vols[i++]; ranges[v] = await volRange(b.id, v); } };
      await Promise.all(Array.from({ length: Math.min(vols.length, Math.max(1, o.workers)) }, w));
      vols.forEach(v => ranges[v] && plan.push({ vol: v, from: ranges[v][0], to: ranges[v][1] }));
    }
    job.plan = plan;
    if ((o.split === 'perSubjAuto' && (job.spec.scope === 'all' || job.spec.scope === 'vols')) || (o.subjMarks && job.spec.scope !== 'subjects')) {
      status(`<b>${esc(b.title)}</b>: جارٍ قراءة فهارس الأجزاء…`, 0);
      const tocs = {};
      for (const p of plan) { if (cancelled()) break; try { tocs[p.vol] = await loadToc(b.id, p.vol); } catch (e) { log(`تعذّرت قراءة فهرس الجزء ${p.vol}: ${e.message}`, 'e'); } }
      JOBTOC.set(job, tocs);
    }
    const need = new Map(), cachedBy = {};
    for (const p of plan) for (let pg = p.from; pg <= p.to; pg++) need.set(pageKey(b.id, p.vol, pg), [p.vol, pg]);
    job.total = need.size;
    const todo = [];
    for (const [k, vp] of need) {
      if (!cachedBy[vp[0]]) cachedBy[vp[0]] = await IDB.prefix('pages', `${b.id}|${vp[0]}|`);
      const rec = cachedBy[vp[0]].get(k);
      if (!goodRec(rec)) todo.push(vp);                 // anything not fully confirmed is asked for again
    }
    job.done = job.total - todo.length;
    job.fromCache = job.done;
    log(`بدء: ${b.title} — ${job.desc} — ${job.total} صفحة${job.done ? `، منها ${job.done} محفوظة مسبقاً` : ''}.`);
    let lastSave = 0;
    const upd = (v, pg) => {
      const r = meter.rate();
      job.eta = r ? fmtTime((job.total - job.done) / r) : 'يُحسب بعد بضع صفحات';
      status(`<b>${esc(b.title)}</b>: ${job.done} / ${job.total} — الجزء ${esc(v)}${pg ? ' ص ' + esc(pg) : ''} — المتبقي ${job.eta}`, job.done / job.total * 100);
      if (Date.now() - lastSave > 3000) { lastSave = Date.now(); renderQueue(); }
    };
    upd('', '');
    /* consecutive pages of a volume are asked for together */
    const chunks = [], bs = Math.max(1, Math.min(200, o.batch || 25));
    for (const [v, pg] of todo) {
      const c = chunks[chunks.length - 1];
      if (c && c.v === v && c.pages.length < bs && pg === c.pages[c.pages.length - 1] + 1) c.pages.push(pg); else chunks.push({ v, pages: [pg] });
    }
    let idx = 0;
    const worker = async () => {
      while (!cancelled()) {
        while (state.paused && !cancelled()) await sleep(300);
        const ch = chunks[idx++]; if (!ch) return;
        const { v, pages } = ch, vid = vidOf(b, v);
        try {
          const got = await fetchPages(vid, pages, o.retries);
          const put = [];
          for (const pg of pages) {
            const rec = got.get(pg);
            if (rec) { put.push([pageKey(b.id, v, pg), rec]); learnLabel(vid, pg, rec.l); }
            else { put.push([pageKey(b.id, v, pg), { b: '', r: '', f: '', e: 1 }]); job.emptyNow++; }
          }
          await IDB.setMany('pages', put);
          for (let k = 0; k < pages.length; k++) { job.done++; job.fetchedNow++; meter.tick(); }
          upd(v, plab(vid, pages[pages.length - 1]));
        } catch (e) { pages.forEach(pg => job.failed.push([v, pg])); log(`✗ الجزء ${v} الصفحات ${pages[0]}-${pages[pages.length - 1]} (في الموقع): ${e.message}`, 'e'); }
        if (o.delayMs) await sleep(o.delayMs);
      }
    };
    await Promise.all(Array.from({ length: Math.max(1, Math.min(8, o.workers, chunks.length || 1)) }, worker));
    /* verification: every page must be text, or blank in the source — and a blank page counts only after
       the site gives it blank a second time when asked for on its own. Pages that did not come are asked for again */
    const check = async () => {
      const recs = {}, miss = [], blank = [], broken = [];
      for (const p of plan) if (!recs[p.vol]) recs[p.vol] = await IDB.prefix('pages', `${b.id}|${p.vol}|`);
      for (const [k, [v, pg]] of need) {
        const r = recs[v].get(k);
        if (goodRec(r)) continue;
        if (r && !r.e && r.rv === RV && r.k === 'blank') blank.push([v, pg]); else { miss.push([v, pg]); if (r && r.k === 'broken') broken.push([v, pg]); }
      }
      return { miss, blank, broken };
    };
    let chk = cancelled() ? null : await check();
    for (let round = 1; chk && (chk.miss.length || chk.blank.length) && round <= 4 && !cancelled(); round++) {
      const parts = [chk.miss.length ? `إعادة طلب ${pagesTxt(chk.miss.length)} لم تصل` : '', chk.blank.length ? `تأكيد ${pagesTxt(chk.blank.length)} وصلت فارغة` : ''].filter(Boolean).join('، و');
      status(`<b>${esc(b.title)}</b>: التحقق من اكتمال الكتاب — ${parts} (الجولة ${round})…`, 100);
      if (round > 1) await sleep(3000 * round);
      for (const [v, pg] of chk.miss.concat(chk.blank)) {
        if (cancelled()) break;
        const vid = vidOf(b, v), k = pageKey(b.id, v, pg);
        try {
          const rec = (await fetchPages(vid, [pg], o.retries)).get(pg);
          if (rec && rec.k === 'blank') rec.ok = 1;
          if (rec && rec.k !== 'broken') { await IDB.set('pages', k, rec); if (rec.l) (LABELS[vid] = LABELS[vid] || [])[pg] = rec.l; }
          else if (rec) log(`الجزء ${v} ص ${plab(vid, pg)}: وصلت الصفحة لكن نصّها لم يُقرأ (احفظ بياناتها من المعاينة وأرسلها لفحصها).`, 'e');
        } catch (e) { log(`✗ الجزء ${v} ص ${plab(vid, pg)}: ${e.message}`, 'e'); }
        if (o.delayMs) await sleep(o.delayMs);
      }
      chk = await check();
    }
    if (cancelled()) {
      if (state.preempt === job.jid) {                  // «ابدأه الآن» on another book: come back right after it
        state.preempt = null; job.status = 'waiting'; job.eta = '';
        const q = state.queue; q.splice(q.indexOf(job), 1);
        const first = q.findIndex(x => x.status === 'waiting'); q.splice(first < 0 ? q.length : first + 1, 0, job);
        log(`أُوقف مؤقتاً لصالح كتاب آخر: ${b.title}. سيكمل بعده من حيث توقف.`);
      } else { job.status = 'cancelled'; job.ended = new Date().toISOString(); log(`أُلغي: ${b.title}. ما جُلب محفوظ.`); }
      return;
    }
    job.failed = chk.miss.concat(chk.blank);
    if (job.failed.length) {
      job.status = 'incomplete'; job.ended = new Date().toISOString();
      const list = missList(b, job.failed);
      job.error = `ناقص ${pagesTxt(job.failed.length)}: ${list}`;
      log(`${b.title}: لم يكتمل — بعد ${times(4)} من إعادة الطلب بقيت ${pagesTxt(job.failed.length)} لم يُرجعها الموقع: ${list}. لم يُحفظ الملف.`, 'e');
      toast(`<b>${esc(b.title)}</b>: <b>لم يكتمل</b>، فلم يُحفظ. بقيت ${pagesTxt(job.failed.length)} لم يُرجعها الموقع (${esc(list)}). «إعادة المحاولة» في قائمة الانتظار تطلبها وحدها، أو «احفظ رغم النقص» فيُحفظ باسم يوضح أنه ناقص.`, 'err', { label: 'قائمة الانتظار', fn: () => showTab('q') }, 20000);
      return;
    }
    await finishJob(job, false);
  } catch (e) {
    job.status = 'failed'; job.error = friendlyError(e); job.ended = new Date().toISOString();
    log(`✗ ${b.title}: ${job.error}`, 'e');
    toast(`تعذّر إكمال <b>${esc(b.title)}</b>: ${esc(job.error)}`, 'err', { label: 'قائمة الانتظار', fn: () => showTab('q') });
  } finally { job.elapsed = (job.elapsed || 0) + (Date.now() - job.runT0); job.runT0 = 0; state.lastStatus = job.status; saveQueue(); renderQueue(); if (state.book && state.book.id === b.id) updateCacheInfo(); }
}

function missList(b, L) {
  const by = {};
  L.forEach(([v, pg]) => (by[v] = by[v] || []).push(pg));
  const multi = b.volumes.length > 1;
  return Object.entries(by).map(([v, a]) => {
    a.sort((x, y) => x - y);
    const vid = vidOf(b, v), runs = [];
    for (const n of a) { const r = runs[runs.length - 1]; if (r && n === r[1] + 1) r[1] = n; else runs.push([n, n]); }
    const t = runs.map(([x, y]) => x === y ? plab(vid, x) : `${plab(vid, x)}-${plab(vid, y)}`);
    return (multi ? `ج${v}: ` : '') + 'ص ' + (t.length > 25 ? t.slice(0, 25).join('، ') + ` … (${a.length})` : t.join('، '));
  }).join(' — ');
}
/* the state of every page of the plan: text, blank in the source, or missing */
async function completeness(bookId, P, recsIn) {
  const c = { total: 0, text: 0, blank: [], miss: [] };
  for (const p of P) {
    const recs = recsIn || await IDB.prefix('pages', `${bookId}|${p.vol}|`);
    for (let pg = p.from; pg <= p.to; pg++) {
      const r = recs.get(pageKey(bookId, p.vol, pg)); c.total++;
      if (r && r.l && WORKS[bookId]) learnLabel(vidOf(WORKS[bookId], p.vol), pg, r.l);
      if (goodRec(r)) { if (r.k === 'blank') c.blank.push([p.vol, pg]); else c.text++; } else c.miss.push([p.vol, pg]);
    }
  }
  return c;
}
const blankTxt = n => n === 1 ? 'صفحة واحدة فارغة' : n === 2 ? 'صفحتان فارغتان' : pagesTxt(n) + ' فارغة';
const compLine = (b, c) => c.miss.length
  ? `تنبيه: هذا الملف ناقص — ينقصه ${pagesTxt(c.miss.length)} من ${c.total}: ${missList(b, c.miss)}\n`
  : `اكتمال الاستخراج: ${c.total} / ${c.total} صفحة${c.blank.length ? `، منها ${blankTxt(c.blank.length)} في الأصل (${missList(b, c.blank)})` : ''}\n`;
async function buildVolumeText(bookId, p, o, footTitle, recsIn, marks) {
  const recs = recsIn || await IDB.prefix('pages', `${bookId}|${p.vol}|`);
  const vid = vidOf(WORKS[bookId] || {}, p.vol);
  const sep = o.blankLine ? '\n\n' : '\n';
  const out = [], foots = [];
  let empty = 0;
  for (let pg = p.from; pg <= p.to; pg++) {
    const rec = recs.get(pageKey(bookId, p.vol, pg));
    if (!goodRec(rec)) empty++;
    const hs = marks && marks.get(pg);
    out.push((hs ? hs.map(h => h.lv > 1 ? `##### ${cleanHead(h.t)} #####` : `########## ${cleanHead(h.t)} ##########`).join('\n') + '\n' : '') + formatPage(p.vol, pg, rec, o, plab(vid, pg)));
    if (o.footMode === 'volume' && rec && rec.f) foots.push(`(ص ${rec.l || plab(vid, pg)})\n` + procFoot(rec.f, o));
  }
  let text = out.join(sep);
  if (foots.length) text += `${sep}===== ${footTitle || 'هوامش الجزء ' + p.vol} =====\n` + foots.join(sep);
  return { text, empty };
}
const headerText = (b, o, desc, comp = '') => o.header ? `${b.title}\nالمؤلف: ${b.author}\n${b.pub ? `الناشر: ${b.pub}${b.print ? '، ' + b.print : ''}\n` : ''}${desc}\nالمصدر: ${SITE}/book/${b.id}\n${comp}تاريخ الاستخراج: ${today()}\n\n` : '';
function finalize(txt, o) {
  if (o.eol === 'crlf') txt = txt.replace(/\r?\n/g, '\r\n');
  return (o.bom ? '\uFEFF' : '') + txt + (o.eol === 'crlf' ? '\r\n' : '\n');
}
async function writeInDir(dir, name, blob) {
  const fh = await dir.getFileHandle(name, { create: true });
  const w = await fh.createWritable(); await w.write(blob); await w.close();
}
function anchorDl(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a'); a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}
async function finishJob(job, partial) {
  const b = job.book, o = job.o, P = job.plan;
  status(`<b>${esc(b.title)}</b>: جارٍ تجميع النص وحفظه…`, 100);
  // Windows refuses paths longer than about 260 characters, so names are kept short:
  // the sub-folder carries the book's title, file names are capped, and a very short name is the fallback.
  const comp = await completeness(b.id, P);
  if (comp.miss.length && !partial) { job.status = 'incomplete'; job.failed = comp.miss; job.error = `ناقص ${pagesTxt(comp.miss.length)}`; job.ended = new Date().toISOString(); log(`${b.title}: ظهر نقص عند التجميع (${missList(b, comp.miss)})، فلم يُحفظ.`, 'e'); return; }
  const NQ = comp.miss.length ? ' (ناقص)' : '';
  const base = capName(job.name, 92) + NQ;
  const cl = compLine(b, comp);
  for (const v of new Set(P.map(p => p.vol))) { try { await getLabels(vidOf(b, v)); } catch (e) {} }
  P.forEach(p => withLabels(b, p));
  const rng = p => `الجزء ${p.vol}، الصفحات ${pr(p)}`;
  const descOf = p => (job.spec.scope === 'range' ? (job.spec.range.label ? `الموضوع: ${job.spec.range.label}\n` : '') + rng(p) : `الجزء ${p.vol}`);
  const files = [];               // [name, text, shortName]
  let empty = 0;
  const tocs = JOBTOC.get(job) || {};
  const bvt = async (p, ft, withMarks) => { const r = await buildVolumeText(b.id, p, o, ft, null, withMarks && o.subjMarks ? marksFor(p.vol, tocs[p.vol]) : null); empty += r.empty; return r.text; };
  let forceSub = false;
  if (job.spec.scope === 'subjects') {
    const sep2 = o.blankLine ? '\n\n\n' : '\n\n';
    if (o.subjSplit === 'perSubject') {
      for (let k = 0; k < P.length; k++) {
        const p = P[k];
        files.push([subjFileName(capName(base, 60), p, k, P.length), finalize(headerText(b, o, `الموضوع: ${p.label}\n${rng(p)}`, cl) + await bvt(p, 'هوامش الموضوع'), o), `${b.id} - ${String(k + 1).padStart(2, '0')}.txt`]);
      }
    } else {
      const parts = [];
      for (const p of P) parts.push(`########## ${p.label} ##########\n(${rng(p)})\n\n` + await bvt(p, 'هوامش الموضوع'));
      const desc = P.length === 1 ? `الموضوع: ${P[0].label}\n${rng(P[0])}` : `المواضيع (${P.length}):\n` + P.map((p, k) => `${k + 1}. ${p.label} (${rng(p)})`).join('\n');
      files.push([base + '.txt', finalize(headerText(b, o, desc, cl) + parts.join(sep2), o), `${b.id} - مواضيع.txt`]);
    }
  } else if (o.split === 'perSubjAuto' && job.spec.scope !== 'range') {
    forceSub = true;
    const multi = b.volumes.length > 1, padV = String(Math.max(...b.volumes.map(v => +v || 0), 1)).length;
    for (const p of P) {
      const segs = mainSegments(p.vol, p.from, p.to, tocs[p.vol]);
      if (segs) segs.forEach(g => withLabels(b, g));
      const vname = `ج${String(p.vol).padStart(padV, '0')}`, vtag = multi ? vname + ' - ' : '';
      if (!segs) {
        log(`الجزء ${p.vol}: لا فهرس له في الموقع، فحُفظ ملفاً واحداً.`);
        files.push([multi ? vname + '.txt' : capName(base, 100) + '.txt', finalize(headerText(b, o, `الجزء ${p.vol}`, cl) + await bvt(p, null, true), o), `${b.id} - ${vname}.txt`]);
        continue;
      }
      for (let k = 0; k < segs.length; k++) {
        const g = segs[k], nn = String(k + 1).padStart(3, '0');
        files.push([capName(`${vtag}${nn} - ${g.label}`, 90) + '.txt', finalize(headerText(b, o, subjHeader(g), cl) + await bvt(g, 'هوامش الموضوع'), o), `${b.id} - ${vtag}${nn}.txt`]);
      }
    }
  } else if (o.split === 'perVol' && P.length > 1) {
    for (const p of P) files.push([capName(capName(base, 90) + fill(o.volSuffix, { vol: p.vol }), 110) + '.txt', finalize(headerText(b, o, descOf(p), cl) + await bvt(p, null, true), o), `${b.id} - ج${p.vol}.txt`]);
  } else {
    const parts = [];
    for (const p of P) parts.push(await bvt(p, null, true));
    const desc = P.length === 1 ? descOf(P[0]) : `الأجزاء: ${P.map(p => p.vol).join('، ')}`;
    files.push([base + '.txt', finalize(headerText(b, o, desc, cl) + parts.join(o.blankLine ? '\n\n' : '\n'), o), `${b.id} - ${P.length === 1 ? 'ج' + P[0].vol : 'نص'}.txt`]);
  }
  const subName = o.subfolder || forceSub ? capName(b.title, 60) + (forceSub ? NQ : '') : null;
  let dest = job.dest, dir = null, sub = null;
  if (dest === 'folder') {
    let ok = false;
    try { ok = job.dirHandle && (await job.dirHandle.queryPermission({ mode: 'readwrite' })) === 'granted'; } catch (e) {}
    if (!ok) { log('لا يوجد إذن بالكتابة في المجلد الآن، فسيُحفظ في مجلد التنزيلات بدلاً منه.', 'e'); dest = 'download'; }
    else {
      dir = job.dirHandle;
      if (subName) {
        try { dir = await dir.getDirectoryHandle(subName, { create: true }); sub = subName; }
        catch (e) { log('تعذّر إنشاء المجلد الفرعي (' + friendlyError(e) + ')، فسيُحفظ في المجلد نفسه.', 'e'); dir = job.dirHandle; }
      }
    }
  }
  if (dest === 'download' && EXT && subName) sub = subName;
  const saved = [], where = [], dls = [];
  for (const [name0, text, shortName] of files) {
    const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
    let name = name0, place = dest, dl = null;
    if (place === 'folder') {
      try { await writeInDir(dir, name, blob); }
      catch (e1) {
        try { await writeInDir(dir, shortName, blob); name = shortName; log(`تعذّر الحفظ بالاسم الطويل، فحُفظ باسم أقصر: ${shortName}`, 'e'); }
        catch (e2) { log('تعذّر الحفظ في المجلد المختار: ' + friendlyError(e2) + ' فسيُحفظ في التنزيلات.', 'e'); place = 'download'; }
      }
      if (place === 'folder') log(`✓ حُفظ: ${job.dirHandle.name}/${sub ? sub + '/' : ''}${name}`, 's');
    }
    if (place === 'download' && EXT) {
      const url = URL.createObjectURL(blob);
      let r = await extMsg({ type: 'download', url, filename: (sub ? sub + '/' : '') + name });
      if (!r.ok) { name = shortName; r = await extMsg({ type: 'download', url, filename: (sub ? sub + '/' : '') + name }); }
      setTimeout(() => URL.revokeObjectURL(url), 120000);
      if (r.ok) { dl = { id: r.id, path: r.path || '' }; log(`✓ نُزّل: ${r.path || name}`, 's'); }
      else { log(`تعذّر التنزيل عبر Chrome (${r.error})، فنُزّل بالطريقة العادية.`, 'e'); anchorDl(blob, name); await sleep(700); }
    } else if (place === 'download') { anchorDl(blob, name); log(`✓ نُزّل: ${name}`, 's'); await sleep(700); }
    saved.push(name); where.push(place); dls.push(dl);
  }
  const entry = {
    dur: jobDur(job),
    hid: 'h' + Date.now().toString(36), bookId: b.id, title: b.title, author: b.author,
    date: today(), time: new Date().toLocaleTimeString('en-GB').slice(0, 5),
    desc: job.desc + (partial ? ` (ناقص ${job.failed.length} صفحة)` : ''),
    files: saved, where, dl: dls.some(Boolean) ? dls : null, dest: where.includes('folder') ? 'folder' : 'download', sub,
    dirHandle: where.includes('folder') ? job.dirHandle : null, dirName: where.includes('folder') ? job.dirHandle.name : '',
    pages: job.total, chars: files.reduce((a, f) => a + f[1].length, 0), empty: comp.miss.length, blank: comp.blank.length,
  };
  state.history.unshift(entry); await IDB.set('kv', 'history', state.history);
  job.status = 'done'; job.hid = entry.hid; job.ended = new Date().toISOString(); job.eta = '';
  renderHistory(); if (state.book && state.book.id === b.id) renderBook();
  if ($('#results').childNodes.length) renderResults(true);
  const fetched = job.fetchedNow || 0, cached = job.fromCache || 0;
  const stats = fetched === 0 ? 'كل الصفحات كانت محفوظة مسبقاً، فلم يُجلب شيء من الموقع.' : `جُلب من الموقع ${pagesTxt(fetched)}${cached ? `، ومن المحفوظ ${pagesTxt(cached)}` : ''}.`;
  const emptyTxt = comp.miss.length ? ` محفوظ ناقصاً: ينقصه ${pagesTxt(comp.miss.length)}.` : ` كامل: ${comp.total} / ${comp.total}${comp.blank.length ? `، منها ${blankTxt(comp.blank.length)} في الأصل` : ''}.`;
  log(`✓ تم: ${b.title} — ${stats}${emptyTxt} المدة: ${fmtElapsed(jobDur(job))}.`, 's');
  status(`<b>تم: ${esc(b.title)}</b>. ${files.length === 1 ? 'ملف واحد' : files.length + ' ملفات'}.`, 100);
  $('#barFill').parentNode.classList.remove('flash'); void $('#barFill').offsetWidth; $('#barFill').parentNode.classList.add('flash');
  const act = EXT && dls[0] ? { label: 'إظهار في المجلد', fn: () => extMsg({ type: 'show', id: dls[0].id }) } : { label: 'عرض في السجل', fn: () => showHist(entry.hid) };
  toast(`${comp.miss.length ? '⚠ حُفظ ناقصاً' : '✓ تم'}: <b>${esc(b.title)}</b> — ${esc(job.desc)}. ${files.length === 1 ? esc(fnd(saved[0])) : files.length + ' ملفات'}<br>${stats}${emptyTxt}`, comp.miss.length ? 'warn' : 'ok', act, 14000);
}

/* ───────── history ───────── */
function renderHistory() {
  const H = state.history;
  $('#histList').innerHTML = H.length ? H.map(h => `<div class="hist" id="hist-${esc(h.hid)}">
    <div class="t">${esc(h.title)}</div>
    <div class="m">${esc(h.author)}. ${esc(h.desc)}. ${esc(h.date)} ${esc(h.time || '')}. ${h.pages} صفحة.${h.dur ? ` المدة: ${fmtElapsed(h.dur)}.` : ''}${h.empty ? ` <span class="lbl">ناقص ${pagesTxt(h.empty)}.</span>` : ' كامل.'}${h.blank ? ` منها ${blankTxt(h.blank)} في الأصل.` : ''}</div>
    <div class="m">حُفظ في: ${h.dest === 'folder' ? `المجلد «${esc(h.dirName)}»${h.sub ? ' / ' + esc(h.sub) : ''}` : 'مجلد التنزيلات' + (h.sub ? ' / ' + esc(h.sub) : '')}</div>
    ${h.files.map((f, i) => `<div class="f"><code>${esc(fnd(h.dl && h.dl[i] && h.dl[i].path ? h.dl[i].path : f))}</code>
      ${((h.where && h.where[i]) || h.dest) === 'folder' ? `<button class="btn small" data-ha="open" data-h="${esc(h.hid)}" data-i="${i}">فتح الملف</button>` : ''}
      ${EXT && h.dl && h.dl[i] ? `<button class="btn small" data-ha="show" data-h="${esc(h.hid)}" data-i="${i}">إظهار في المجلد</button>` : ''}
      <button class="btn small" data-ha="copy" data-h="${esc(h.hid)}" data-i="${i}">نسخ الاسم</button><span class="hint" id="st-${esc(h.hid)}-${i}"></span></div>`).join('')}
    <div class="row" style="margin-top:6px"><button class="btn small" data-ha="again" data-h="${esc(h.hid)}">استخراج مرة أخرى</button><button class="btn small warn" data-ha="del" data-h="${esc(h.hid)}">حذف من السجل</button></div>
  </div>`).join('') : '<div class="empty" style="margin:10px">لم يُستخرج أي كتاب بعد.</div>';
}
function showHist(hid) {
  showTab('log');
  const el = root.getElementById('hist-' + hid);
  if (el) { el.scrollIntoView({ block: 'center' }); el.classList.remove('flash'); void el.offsetWidth; el.classList.add('flash'); }
}
$('#histList').addEventListener('click', async e => {
  const b = e.target.closest('[data-ha]'); if (!b) return;
  const h = state.history.find(x => x.hid === b.dataset.h); if (!h) return;
  const i = +b.dataset.i, name = h.files[i], st = root.getElementById(`st-${h.hid}-${i}`);
  if (b.dataset.ha === 'copy') {
    try { await navigator.clipboard.writeText(name); st.textContent = 'نُسخ — الصقه في بحث مستكشف الملفات'; } catch (err) { st.textContent = name; }
  } else if (b.dataset.ha === 'show') {
    const r = await extMsg({ type: 'show', id: h.dl[i].id });
    st.textContent = r.ok ? '' : r.reason === 'missing' ? 'الملف لم يعد في مكانه، ربما نُقل أو حُذف.' : r.reason === 'unknown' ? 'لم يعد هذا التنزيل في سجل تنزيلات Chrome (رُبما مُسح السجل).' : 'تعذّر: ' + (r.error || '');
  } else if (b.dataset.ha === 'open') {
    try {
      if (!(await ensurePerm(h.dirHandle))) { st.textContent = 'لم يُسمح بالوصول إلى المجلد.'; return; }
      let d = h.dirHandle; if (h.sub) d = await d.getDirectoryHandle(h.sub);
      const file = await (await d.getFileHandle(name)).getFile();
      const url = URL.createObjectURL(new Blob([await file.arrayBuffer()], { type: 'text/plain;charset=utf-8' }));
      window.open(url, '_blank'); setTimeout(() => URL.revokeObjectURL(url), 120000);
      st.textContent = '';
    } catch (err) {
      st.textContent = err.name === 'NotFoundError' ? 'الملف لم يعد في هذا المجلد، ربما نُقل أو حُذف.' : 'تعذّر الفتح: ' + err.message;
    }
  } else if (b.dataset.ha === 'again') {
    $('#ref').value = h.bookId; showTab('ex'); loadBook(String(h.bookId));
  } else if (b.dataset.ha === 'del') {
    if (!(await ask(`حذف «${h.title}» (${h.desc}) من سجل الكتب المستخرجة؟\nلا يُحذف الملف نفسه، لكن لن يظهر أنه استُخرج.`, 'حذف من السجل'))) return;
    state.history = state.history.filter(x => x !== h); await IDB.set('kv', 'history', state.history);
    renderHistory(); if (state.book) renderBook(); if ($('#results').childNodes.length) renderResults(true);
  }
});
$('#copyLog').onclick = () => { const t = state.log.map(l => `${l.t}  ${l.msg}`).join('\n'); navigator.clipboard && navigator.clipboard.writeText(t).catch(() => {}); };
$('#clrLog').onclick = () => { state.log = []; $('#log').innerHTML = ''; };

/* ───────── catalogue (read from the site's own book list, kept in the browser) ───────── */
const CAT = { works: {}, byVid: {}, cats: [], updated: null, vols: 0, avg: 350 };
const NORM = { 'أ': 'ا', 'إ': 'ا', 'آ': 'ا', 'ٱ': 'ا', 'ى': 'ي', 'ی': 'ي', 'ئ': 'ي', 'ؤ': 'و', 'ة': 'ه', 'ک': 'ك', 'ـ': '' };
const norm = s => (s || '').replace(TASHKEEL, '').replace(/[أإآٱىیئؤةکـ]/g, c => NORM[c]).replace(/\s+/g, ' ').trim().toLowerCase();
/* catalogue entry: { t, a, p, c: [sections], src, nv: number of volumes, v: [[book number, '', pages, 0]] } */
function indexCatalog() {
  CAT.byVid = {}; let vols = 0, pages = 0;
  for (const [id, w] of Object.entries(CAT.works)) for (const x of w.v) { CAT.byVid[x[0]] = id; vols++; pages += x[2] || 0; }
  CAT.vols = Object.values(CAT.works).reduce((s, w) => s + (w.nv || w.v.length), 0); const n = Object.values(CAT.works).filter(w => w.v.some(x => x[2])).length; CAT.avg = n ? pages / n : 350;
}
/* the tool's book object for a book of the catalogue (its volumes are read from the site when needed) */
const workFromCat = id => WORKS[id] || null;
const workPages = id => { const w = CAT.works[id]; return w ? w.v.reduce((n, x) => n + (x[2] || 0), 0) : 0; };
async function loadCatalog() {
  const st = await IDB.get('kv', 'catalog');
  if (st && st.works) { CAT.works = st.works; CAT.cats = st.cats || []; CAT.updated = st.updated || null; CAT.total = st.total || 0; CAT.got = st.got || 0; indexCatalog(); }
  fillCatSel(); renderCatInfo();
}
const saveCatalog = () => IDB.set('kv', 'catalog', { works: CAT.works, cats: CAT.cats, updated: CAT.updated, total: CAT.total, got: CAT.got });
function fillCatSel() {
  const cur = $('#catSel').value;
  $('#catSel').innerHTML = '<option value="">كل الأقسام</option>' + CAT.cats.map(c => `<option value="${esc(c)}">${esc(c)}</option>`).join('');
  $('#catSel').value = CAT.cats.includes(cur) ? cur : '';
}
function renderCatInfo() {
  const n = Object.keys(CAT.works).length;
  $('#catInfo').textContent = n ? `${n.toLocaleString('en')} كتاباً (${CAT.vols.toLocaleString('en')} مجلداً)${CAT.total ? `، ويذكر الموقع ${CAT.total.toLocaleString('en')}` : ''}، آخر جلب ${CAT.updated ? CAT.updated.slice(0, 10) : '—'}.${CAT.total && (CAT.got || 0) < CAT.total ? ' ⚠ الفهرس ناقص؛ حدّثه.' : ''}` : 'لم يُجلب الفهرس بعد.';
}
function setCrawling(on) {
  state.crawling = on;
  $('#catFetch').textContent = on ? 'إيقاف' : (Object.keys(CAT.works).length ? 'تحديث الفهرس من الموقع' : 'جلب الفهرس من الموقع');
}
/* «أقسام المكتبة» on the home page: [section number, name, how many books the site says it has] */
async function listSections() {
  const doc = await getDoc(`${SITE}/`, 4);
  if (!doc) return [];
  const out = [];
  doc.querySelectorAll('a[href*="/category/"]').forEach(a => {
    const m = (a.getAttribute('href') || '').match(/\/category\/(\d+)\/?$/); if (!m) return;
    if (out.some(x => x[0] === +m[1])) return;
    const nm = a.querySelector('.cat-name'), nu = a.querySelector('.cat-num');              // since December 2026
    if (nm) { out.push([+m[1], oneLine(nm.textContent), nu ? firstNum(nu.textContent) : 0]); return; }
    const t = oneLine(a.textContent), mm = toLatin(t).match(/^\s*(?:\d+\s*[.\-]\s*)?(.+?)\s*(\d+)\s*(?:كتابا?|كتب)?\s*$/);
    out.push([+m[1], mm ? mm[1] : t, mm ? +mm[2] : 0]);
  });
  return out;
}
/* one section: every book, with its card (p.des) */
async function listSection(n, name) {
  const doc = await getDoc(`${SITE}/category/${n}`, 6);
  if (!doc) return null;
  const out = [];
  doc.querySelectorAll('.book_item').forEach(it => {               // <li> since December 2026, <div> before
    const a = it.querySelector('a.book_title[href]'); if (!a) return;
    const m = (a.getAttribute('href') || '').match(/\/book\/(\d+)/); if (!m) return;
    const au = it.querySelector('a[href*="/author/"]'), des = it.querySelector('p.des');
    const c = cardInfo(des ? cardLines(des) : []);
    out.push({ id: m[1], t: oneLine(a.textContent), a: au ? oneLine(au.textContent) : '', p: c.pub, c: [name], nv: Math.max(1, c.parts), n: c.pages });
  });
  return out;
}
async function fetchCatalog() {
  if (state.crawling) { state.stopCrawl = true; return; }
  state.stopCrawl = false; setCrawling(true);
  log('بدء جلب فهرس المكتبة من الموقع…');
  try {
    const secs = await listSections();
    if (!secs.length) throw new Error('لم تصل أقسام المكتبة من الموقع');
    const total = secs.reduce((n, x) => n + x[2], 0), lists = new Map(), failed = [], tried = new Set();
    let empty = 0;
    const one = async sec => {
      try { const r = await listSection(sec[0], sec[1]); if (r && r.length) lists.set(sec[0], r); else { failed.push(sec); if (r) empty++; } }
      catch (e) { failed.push(sec); }
      tried.add(sec[0]);
      const got = [...lists.values()].reduce((n, l) => n + l.length, 0);
      const t = `جلب الفهرس: قسم ${tried.size} / ${secs.length} — ${got.toLocaleString('en')}${total ? ' / ' + total.toLocaleString('en') : ''} كتاباً`;
      status(t, tried.size / secs.length * 100); $('#catStat').textContent = t + '…';
      if (LIB.starting) $('#libSum').textContent = t + '…';
      if (S.delayMs) await sleep(S.delayMs);
    };
    let i = 0;
    await Promise.all(Array.from({ length: 3 }, async () => { while (i < secs.length && !state.stopCrawl) await one(secs[i++]); }));
    if (!lists.size && empty >= secs.length) throw new Error('وصلت صفحات الأقسام لكن لم يُفهم منها أي كتاب؛ ربما غيّر الموقع صفحاته، فحدّث الإضافة');
    for (let round = 1; failed.length && round <= 3 && !state.stopCrawl; round++) {      // sections that failed or came empty, again
      await sleep(2000 * round);
      const again = failed.splice(0);
      for (const sec of again) { if (state.stopCrawl) break; await one(sec); }
    }
    if (state.stopCrawl) { log('أُوقف جلب الفهرس، وبقي الفهرس السابق كما هو.'); status('أُوقف جلب الفهرس.'); return; }
    const works = {}; let listed = 0;
    for (const [n] of secs) for (const r of lists.get(n) || []) {
      listed++;
      if (works[r.id]) { if (!works[r.id].c.includes(r.c[0])) works[r.id].c.push(r.c[0]); continue; }
      works[r.id] = { t: r.t, a: r.a, p: r.p, c: r.c.slice(), src: 1, nv: r.nv, v: [[r.id, '', r.n, 0]] };
    }
    if (!Object.keys(works).length) throw new Error('لم يصل شيء من الموقع');
    CAT.works = works; CAT.cats = secs.map(x => x[1]).filter(c => Object.values(works).some(w => w.c.includes(c)));
    indexCatalog(); CAT.vols = Object.values(works).reduce((n, w) => n + (w.nv || 1), 0);
    CAT.updated = new Date().toISOString(); CAT.total = total; CAT.got = listed; await saveCatalog();
    fillCatSel();
    const short = total && listed < total ? total - listed : 0;
    log(`${short ? '⚠' : '✓'} الفهرس: ${Object.keys(works).length.toLocaleString('en')} كتاباً في ${CAT.cats.length} قسماً${total ? ` (يذكر الموقع ${total.toLocaleString('en')})` : ''}.${short ? ` ينقص ${short}؛ أعد «تحديث الفهرس» لاحقاً.` : ''}`, short ? 'e' : 's');
    status(`الفهرس: <b>${Object.keys(works).length.toLocaleString('en')}</b> كتاباً في ${CAT.cats.length} قسماً.`, 100);
  } catch (e) {
    log('تعذّر جلب الفهرس: ' + e.message, 'e');
    toast('تعذّر جلب الفهرس: ' + esc(e.message), 'err');
  } finally { setCrawling(false); renderCatInfo(); renderResults(true); renderLibSetup(); }
}
$('#catFetch').onclick = () => fetchCatalog();

const doneIds = () => new Set(state.history.map(h => String(h.bookId)));
let shown = 0, lastRes = [];
function renderResults(reset) {
  const words = norm($('#q').value).split(/\s+/).filter(Boolean);
  const cat = $('#catSel').value;
  const done = doneIds();
  if (reset) {
    lastRes = Object.entries(CAT.works).filter(([id, b]) => {
      if (cat && !b.c.includes(cat)) return false;
      if (!words.length) return true;
      const hay = norm(`${id} ${b.v.map(x => x[0]).join(' ')} ${b.t} ${b.a} ${b.p}`);
      return words.every(w => hay.includes(w));
    }).sort((x, y) => +x[0] - +y[0]);
    shown = 0; $('#results').innerHTML = '';
  }
  const n = Object.keys(CAT.works).length;
  $('#catStat').textContent = n ? `${lastRes.length.toLocaleString('en')} نتيجة من ${n.toLocaleString('en')} كتاباً${CAT.updated ? `، الفهرس بتاريخ ${CAT.updated.slice(0, 10)}` : ''}.` : (state.crawling ? $('#catStat').textContent : 'الفهرس لم يُجلب بعد. اضغط «جلب الفهرس من الموقع» في أسفل هذا التبويب.');
  const chunk = lastRes.slice(shown, shown + 150); shown += chunk.length;
  $('#results').insertAdjacentHTML('beforeend', chunk.map(([id, b]) => {
    const h = done.has(id) ? state.history.find(x => String(x.bookId) === id) : null;
    const nv = b.nv || b.v.length, pages = b.v.reduce((s, x) => s + (x[2] || 0), 0);
    return `<div class="res"><div class="info"><div class="t">${esc(b.t || 'كتاب ' + id)}</div>
     <div class="m">${b.a ? '<span class="lbl">المؤلف :</span> ' + esc(b.a) + '. ' : ''}${b.p ? esc(b.p) + '. ' : ''}رقم ${id}${nv > 1 ? `، ${nv} أجزاء` : ''}${pages ? `، ${pages.toLocaleString('en')} صفحة` : ''}${b.c.length ? '. ' + esc(b.c.join('، ')) : ''}</div>
     <a href="${SITE}/book/${id}" target="_blank">فتح في الموقع</a> ${h ? `<button class="badge" data-hist="${esc(h.hid)}">✓ استُخرج ${esc(h.date)}</button>` : ''}</div>
     <button class="btn small primary" data-pick="${id}">اختيار</button></div>`;
  }).join(''));
  $('#more').hidden = shown >= lastRes.length;
  if (!lastRes.length && n) $('#results').innerHTML = '<div class="res"><div class="info m">لا نتائج. جرّب كلمة أقصر أو جزءاً من اسم المؤلف.</div></div>';
}
let qTimer;
$('#q').addEventListener('input', () => { clearTimeout(qTimer); qTimer = setTimeout(() => renderResults(true), 150); });
$('#catSel').onchange = () => renderResults(true);
$('#more').onclick = () => renderResults(false);
$('#results').addEventListener('click', e => {
  const h = e.target.closest('[data-hist]'); if (h) { showHist(h.dataset.hist); return; }
  const b = e.target.closest('[data-pick]'); if (!b) return;
  $('#ref').value = b.dataset.pick; showTab('ex'); loadBook(b.dataset.pick);
});
function dl(name, text, type) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = document.createElement('a'); a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}
$('#expJson').onclick = () => dl('shamela-catalog.json', JSON.stringify({ updated: CAT.updated, cats: CAT.cats, works: CAT.works }), 'application/json');
$('#expCsv').onclick = () => {
  const q = s => '"' + String(s == null ? '' : s).replace(/"/g, '""') + '"';
  const rows = [['id', 'title', 'author', 'publisher', 'volumes', 'pages', 'categories', 'volume_ids', 'url'].join(',')];
  Object.entries(CAT.works).sort((a, b) => +a[0] - +b[0]).forEach(([id, b]) => rows.push([id, q(b.t), q(b.a), q(b.p), b.nv || b.v.length, workPages(id), q(b.c.join(' | ')), q(id), `${SITE}/book/${id}`].join(',')));
  dl('shamela-catalog.csv', '\uFEFF' + rows.join('\r\n'), 'text/csv;charset=utf-8');
};
$('#rawDl').onclick = async () => {
  const p = state.preview, b = state.book;
  if (!p || !b) { toast('افتح كتاباً أولاً لتظهر صفحة في المعاينة.', 'err'); return; }
  try {
    const raw = await rawPage(vidOf(b, p.vol), p.page);
    dl(`shamela-${b.id}-${p.vol}-p${p.page}.json`, JSON.stringify({ book: vidOf(b, p.vol), page: p.page, raw, text: p.rec }, null, 1), 'application/json');
  } catch (e) { toast('تعذّر: ' + esc(e.message), 'err'); }
};

/* ───────── whole-library download ───────── */
const LIB = { running: false, paused: false, stop: false, skip: null, st: null, dir: null, cur: null, P: null, timer: null, sessionStart: 0, sessionPages: 0 };
const NO_SECTION = 'بلا قسم';
const LIB_DEFAULTS = { cats: null, folders: 'section', out: 'subjects', order: 'section', skipLog: false, maxPar: 20 };
S.lib = Object.assign({}, LIB_DEFAULTS, S.lib || {});
if (!S.lib.par2) { if (S.lib.maxPar === 12) S.lib.maxPar = 20; S.lib.par2 = 1; saveSettings(); }
const sectionOf = id => { const b = CAT.works[id]; return (b && b.c && b.c[0]) || NO_SECTION; };
const libCatsAll = () => CAT.cats.concat(NO_SECTION);
const libAll = () => { const c = S.lib.cats; return !c || libCatsAll().every(x => c.includes(x)); };

/* adaptive speed: more parallel requests while the site answers quickly, fewer as soon as it slows down or errs */
function makePacer(max) {
  const P = { c: Math.min(4, max), min: 1, max, active: 0, lat: [], meds: [], hold: 0, rateT: [] };
  P.record = (ms, ok, n = 1) => {
    const now = performance.now();
    if (!ok) { P.c = Math.max(P.min, Math.floor(P.c * 0.6)); P.hold = now + 4000; P.lat = []; return; }
    for (let k = 0; k < n; k++) P.rateT.push(now);
    while (P.rateT.length > 2 && now - P.rateT[0] > 30000) P.rateT.shift();
    P.lat.push(ms / Math.max(1, n));      // per page: a check of one page must not look 4 times faster than a batch of 4
    if (P.lat.length >= 12) {
      const med = P.lat.slice().sort((a, b) => a - b)[6];
      P.meds.push(med); if (P.meds.length > 20) P.meds.shift();
      const base = Math.min(...P.meds);
      if (med <= base * 1.6) { if (P.c < P.max) P.c = P.c * 2 <= P.max / 2 ? P.c * 2 : P.c + 1; }   // doubles while low (back up quickly after a cut)
      else if (med > base * 2.5) P.c = Math.max(P.min, P.c - 1);
      P.lat = [];
    }
  };
  P.rate = () => P.rateT.length > 2 ? (P.rateT.length - 1) / Math.max(0.001, (P.rateT[P.rateT.length - 1] - P.rateT[0]) / 1000) : 0;
  P.acquire = async (halt = null) => {
    const off = () => LIB.stop || (halt && halt());
    while (P.active >= P.c || performance.now() < P.hold || LIB.paused) { if (off()) return false; await sleep(40); }
    if (off()) return false;
    P.active++; return true;
  };
  return P;
}
async function paced(P, fn, n = 1, halt = null) {
  if (!(await P.acquire(halt))) return { stopped: true };
  const t0 = performance.now();
  try { const v = await fn(); P.record(performance.now() - t0, true, n); return { v }; }
  catch (e) { P.record(0, false); return { err: e }; }
  finally { P.active--; }
}
async function pool(items, P, fn) {
  let i = 0;
  const w = async () => { while (i < items.length && !LIB.stop) { await fn(items[i++]); } };
  await Promise.all(Array.from({ length: Math.max(1, P.max) }, w));
}

/* step 1: volumes (known from the catalogue) and, if needed, their indexes */
async function prepareBook(id, P, needToc) {
  let b = workFromCat(id);
  if (!b) { const r = await paced(P, () => bookWork(id, 3)); if (r.err) throw r.err; b = r.v; }
  if (!b) throw new Error('الكتاب غير موجود في الموقع؛ حدّث الفهرس');
  const R = {}; b.volumes.forEach(v => { R[v] = [1, Math.max(1, b.vpages[v] || 1)]; });
  const tocs = {};
  if (needToc && !LIB.stop) await pool(b.volumes, P, async v => { const r = await paced(P, () => loadToc(b.id, v)); if (r.v) tocs[v] = r.v; });
  return { id: b.id, b, title: b.title, author: b.author, vols: b.volumes, R, mem: new Map(), tocs };
}

/* step 2: every page of the book, kept in memory (not in the browser's storage), a batch of pages per request */
async function fetchBookPages(prep, P, cur) {
  const id = prep.id, b = prep.b;
  const halt = () => LIB.stop || LIB.skip === id;     // «skip this book» pressed
  const plan = prep.vols.filter(v => prep.R[v]).map(v => ({ vol: v, from: prep.R[v][0], to: prep.R[v][1] }));
  const recs = new Map(prep.mem);
  for (const p of plan) (await IDB.prefix('pages', `${id}|${p.vol}|`)).forEach((v, k) => { if (goodRec(v) && !recs.has(k)) recs.set(k, v); });
  /* the site sends one page per request, so a batch is only pages asked one after another in one slot of the pacer:
     small batches let even a short book use every slot (a batch of 25 left a 150-page book with 6 requests at a time) */
  const bs = Math.max(1, Math.min(4, S.batch || 25)), chunks = [];
  for (const p of plan) for (let pg = p.from; pg <= p.to; pg++) {
    if (recs.has(pageKey(id, p.vol, pg))) continue;
    const c = chunks[chunks.length - 1];
    if (c && c.v === p.vol && c.pages.length < bs && pg === c.pages[c.pages.length - 1] + 1) c.pages.push(pg); else chunks.push({ v: p.vol, pages: [pg] });
  }
  cur.total = plan.reduce((a, p) => a + p.to - p.from + 1, 0); cur.done = cur.total - chunks.reduce((a, c) => a + c.pages.length, 0);
  const failed = [];
  const took = (ch, got) => {
    for (const pg of ch.pages) {
      const rec = got.get(pg);
      recs.set(pageKey(id, ch.v, pg), rec || { b: '', r: '', f: '', e: 1 }); cur.done++;
      if (rec) { LIB.sessionPages++; LIB.st.totals.pages++; LIB.st.totals.bytesIn += (rec.b || '').length + (rec.r || '').length + (rec.f || '').length; }
    }
  };
  await pool(chunks, P, async ch => {
    if (halt()) { failed.push(ch); return; }
    const r = await paced(P, () => fetchPages(vidOf(b, ch.v), ch.pages, 3), ch.pages.length, halt);
    if (r.stopped) return;
    if (r.err) { failed.push(ch); if (LIB.running) await libOutage(); return; }   // the internet or the site down: the rest waits for it
    took(ch, r.v);
  });
  if (failed.length && !halt()) {                       // one more round for batches that failed: first, if the internet or the site is down, wait for it
    if (LIB.running) await libOutage();
    await sleep(800);
    const again = failed.splice(0);
    await pool(again, P, async ch => {
      if (halt()) { failed.push(ch); return; }
      const r = await paced(P, () => fetchPages(vidOf(b, ch.v), ch.pages, 3), ch.pages.length, halt);
      if (r.v) took(ch, r.v); else failed.push(ch);
    });
  }
  /* verification, as in a single extraction: missing pages asked for again one by one, blank pages confirmed */
  for (let round = 1; round <= 3 && !halt(); round++) {
    const todo = [];
    for (const p of plan) for (let pg = p.from; pg <= p.to; pg++) { const k = pageKey(id, p.vol, pg); if (!goodRec(recs.get(k))) todo.push([p.vol, pg, k]); }
    if (!todo.length) break;
    cur.phase = `التحقق من الاكتمال: ${pagesTxt(todo.length)} (الجولة ${round})`;
    if (round > 1) { if (LIB.running) await libOutage(); await sleep(3000 * round); }
    await pool(todo, P, async ([v, pg, k]) => {          // several at a time (it was one by one: minutes for a book with many blank pages)
      if (halt()) return;
      const r = await paced(P, () => fetchPages(vidOf(b, v), [pg], 3), 1, halt);
      const rec = r.v && r.v.get(pg);
      if (rec && rec.k === 'blank') rec.ok = 1;
      if (rec && rec.k !== 'broken') recs.set(k, rec);
    });
  }
  const missing = [];
  for (const p of plan) for (let pg = p.from; pg <= p.to; pg++) if (!goodRec(recs.get(pageKey(id, p.vol, pg)))) missing.push([p.vol, pg]);
  failed.splice(0, failed.length);
  for (const [k, rec] of recs) if (rec.l) { const [, v, pg] = k.split('|'); learnLabel(vidOf(b, v), +pg, rec.l); }
  return { plan, recs, failed: missing };
}

/* step 3: write the book's files into the chosen folder layout */
async function libDir(parts) {
  let d = LIB.dir;
  for (const name of parts) if (name) d = await d.getDirectoryHandle(name, { create: true });
  return d;
}
async function writeBook(prep, plan, recs, opts, o, comp = '') {
  const b = prep.b;
  const hdr = (bb, oo, d) => headerText(bb, oo, d, comp);
  plan.forEach(p => withLabels(b, p));
  const group = opts.folders === 'section' ? capName(sectionOf(prep.id), 40) : opts.folders === 'author' ? capName(prep.author || 'مؤلف غير معروف', 50) : null;
  const bookName = capName(`${prep.id} - ${prep.title}`, 70);
  const multi = plan.length > 1, padV = String(Math.max(...plan.map(p => +p.vol || 0), 1)).length;
  const files = [];                          // [name, text, short]
  let inBookDir = false;
  const vt = async (p, ft, marks) => (await buildVolumeText(prep.id, p, o, ft, recs, marks)).text;
  const mk = v => o.subjMarks ? marksFor(v, prep.tocs[v]) : null;
  if (opts.out === 'subjects') {
    let any = false;
    for (const p of plan) {
      const segs = mainSegments(p.vol, p.from, p.to, prep.tocs[p.vol]);
      if (segs) segs.forEach(g => withLabels(b, g));
      const vname = `ج${String(p.vol).padStart(padV, '0')}`, vtag = multi ? vname + ' - ' : '';
      if (!segs) { files.push([multi ? vname + '.txt' : bookName + '.txt', finalize(hdr(b, o, `الجزء ${p.vol}`) + await vt(p, null, mk(p.vol)), o), `${prep.id} - ${vname}.txt`]); continue; }
      any = true;
      for (let k = 0; k < segs.length; k++) {
        const g = segs[k], nn = String(k + 1).padStart(3, '0');
        files.push([capName(`${vtag}${nn} - ${g.label}`, 80) + '.txt', finalize(hdr(b, o, subjHeader(g)) + await vt(g, 'هوامش الموضوع'), o), `${vtag}${nn}.txt`]);
      }
    }
    inBookDir = files.length > 1;
    if (!any && files.length === 1) files[0][0] = bookName + '.txt';
  } else if (opts.out === 'perVol' && multi) {
    inBookDir = true;
    for (const p of plan) files.push([`ج${String(p.vol).padStart(padV, '0')}.txt`, finalize(hdr(b, o, `الجزء ${p.vol}`) + await vt(p, null, mk(p.vol)), o), `ج${p.vol}.txt`]);
  } else {
    const parts = [];
    for (const p of plan) parts.push(await vt(p, null, mk(p.vol)));
    files.push([bookName + '.txt', finalize(hdr(b, o, multi ? `الأجزاء: ${plan.map(p => p.vol).join('، ')}` : `الجزء ${plan[0].vol}`) + parts.join(o.blankLine ? '\n\n' : '\n'), o), `${prep.id}.txt`]);
  }
  const dir = await libDir([group, inBookDir ? bookName : null]);
  let bytes = 0;
  for (const [name, text, short] of files) {
    const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
    try { await writeInDir(dir, name, blob); }
    catch (e) { await writeInDir(dir, short, blob); }
    bytes += blob.size;
  }
  LIB.st.totals.bytesOut += bytes;
  return { files: files.length, path: [group, inBookDir ? bookName : files[0][0]].filter(Boolean).join('/') };
}

/* progress file next to the books, so you can see (and resume) the state of every book */
async function writeLibCsv() {
  if (!LIB.dir || !LIB.st) return;
  const q = v => '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"';
  const rows = ['id,title,author,section,status,pages,blank_in_source,files,path,error'];
  for (const id of LIB.st.order) {
    const st = LIB.st.status[id]; if (!st) continue;
    const x = LIB.st.info[id] || {}, c = CAT.works[id] || {};
    rows.push([id, q(x.t || c.t), q(x.a || c.a), q(sectionOf(id)), st, x.n || '', x.bl || 0, x.f || '', q(x.p), q(x.e)].join(','));
  }
  try { await writeInDir(LIB.dir, 'library-progress.csv', new Blob(['\uFEFF' + rows.join('\r\n')], { type: 'text/csv;charset=utf-8' })); } catch (e) {}
}
async function readLibCsv(dir) {
  try {
    const f = await (await dir.getFileHandle('library-progress.csv')).getFile();
    const done = new Set();
    (await f.text()).split(/\r?\n/).slice(1).forEach(l => { const m = l.match(/^(\d+),.*?,(done),/); if (m) done.add(m[1]); });
    return done;
  } catch (e) { return null; }
}
const saveLib = () => IDB.set('kv', 'lib', LIB.st).catch(() => {});
const libBad = v => v === 'failed' || v === 'incomplete' || v === 'skipped';
function libBusy() { try { return LIB.running; } catch (e) { return false; } }

function libSelection() {
  const cats = new Set(S.lib.cats || libCatsAll());
  const hist = new Set(state.history.map(h => String(h.bookId)));
  let ids = Object.keys(CAT.works).filter(id => cats.has(sectionOf(id)) && !(S.lib.skipLog && hist.has(id)));
  if (S.lib.order === 'section') { const ci = c => { const i = CAT.cats.indexOf(c); return i < 0 ? 99999 : i; }; ids.sort((a, b) => ci(sectionOf(a)) - ci(sectionOf(b)) || +a - +b); }
  else ids.sort((a, b) => +a - +b);
  return ids;
}
function fmtDur(sec) {
  if (!isFinite(sec) || sec <= 0) return '…';
  const d = Math.floor(sec / 86400), h = Math.floor(sec % 86400 / 3600), m = Math.round(sec % 3600 / 60);
  return d ? `${d} يوم ${h} س` : h ? `${h} س ${m} د` : `${Math.max(1, m)} د`;
}
const fmtBytes = n => n > 1073741824 ? (n / 1073741824).toFixed(2) + ' GB' : n > 1048576 ? (n / 1048576).toFixed(1) + ' MB' : Math.round(n / 1024) + ' KB';

function renderLibSetup() {
  const counts = {};
  Object.keys(CAT.works).forEach(id => { const s = sectionOf(id); counts[s] = (counts[s] || 0) + 1; });
  const sel = new Set(S.lib.cats || libCatsAll());
  $('#libCats').innerHTML = libCatsAll().filter(c => counts[c]).map(c => `<label><input type="checkbox" data-libcat="${esc(c)}" ${sel.has(c) ? 'checked' : ''}> ${esc(c)} <span class="hint">${counts[c]}</span></label>`).join('');
  $$('[data-libk]').forEach(el => {
    const k = el.dataset.libk;
    if (el.type === 'radio') el.checked = S.lib[k] === el.value; else if (el.type === 'checkbox') el.checked = !!S.lib[k]; else el.value = S.lib[k];
  });
  renderLibSummary();
}
/* speed on a clock of active work only (pauses do not count), from pages actually received */
const libPagesOf = id => workPages(id) || CAT.avg * ((CAT.works[id] && CAT.works[id].nv) || 1);
const libAvgPages = () => CAT.avg;
const pagesShort = n => n >= 1e6 ? `${(n / 1e6).toFixed(2)} مليون` : Math.round(n).toLocaleString('en');
function libMeterReset() { LIB.meter = { active: 0, last: performance.now(), pushed: 0, s: [[0, 0]] }; }
function libTick() {
  const m = LIB.meter; if (!m) return;
  const now = performance.now(), on = LIB.running && !LIB.paused;
  if (on) m.active += now - m.last;
  m.last = now;
  if (on && now - m.pushed >= 900) {
    m.pushed = now; m.s.push([m.active, LIB.sessionPages]);
    while (m.s.length > 2 && m.active - m.s[0][0] > 900000) m.s.shift();      // keep the last 15 minutes
  }
}
function libRate(win) {                        // pages per second over the last `win` ms of active work
  const m = LIB.meter; if (!m || m.s.length < 2) return 0;
  const s = m.s, [t1, p1] = s[s.length - 1];
  let i = s.length - 1; while (i > 0 && t1 - s[i - 1][0] <= win) i--;
  const [t0, p0] = s[i];
  return t1 - t0 >= 5000 ? (p1 - p0) / ((t1 - t0) / 1000) : 0;
}
function libRemainingPages(st) {               // the real page count of every book still to do, as the catalogue gives it
  const cur = LIB.cur, avg = libAvgPages();
  let n = 0;
  for (const id of st.order) { if (st.status[id] || (cur && cur.id === id)) continue; n += libPagesOf(id) || avg; }
  if (cur && !st.status[cur.id]) n += cur.total ? Math.max(0, cur.total - cur.done) : (libPagesOf(cur.id) || avg);
  return n;
}
function libKeepSpeed() {                      // after a real run, its own average becomes the estimate shown before the next one
  const act = LIB.meter ? LIB.meter.active / 1000 : 0;
  if (act < 300 || !LIB.sessionPages) return;
  LIB.speed = LIB.sessionPages / act; LIB.speedSrc = 'run';
  IDB.set('kv', 'libSpeed', { r: LIB.speed, src: 'run', at: Date.now() }).catch(() => {});
}
function renderLibSummary() {
  const ids = libSelection();
  const r = LIB.speed;
  const st0 = LIB.st, resum0 = st0 && !st0.finished && Object.keys(st0.status).length;
  const restIds = resum0 ? st0.order.filter(id => !st0.status[id]) : null;
  const restP = restIds ? restIds.reduce((n, id) => n + (libPagesOf(id) || libAvgPages()), 0) : 0;
  const est = ids.reduce((n, id) => n + libPagesOf(id), 0);
  const estTxt = est >= 1e6 ? `${(est / 1e6).toFixed(2)} مليون صفحة` : `${Math.round(est).toLocaleString('en')} صفحة`;
  /* while starting, the catalogue's progress is shown in this line instead */
  if (!LIB.starting) $('#libSum').innerHTML = !Object.keys(CAT.works).length ? '' : `${libAll() ? 'المكتبة كاملة' : 'المختار'}: <b>${ids.length.toLocaleString('en')}</b> كتاباً، ${estTxt}.` +
    (restIds ? ` المتبقي منها: <b>${restIds.length.toLocaleString('en')}</b> كتاباً، ${pagesShort(restP)} صفحة.` : '') +
    (r && !LIB.running ? ` بسرعة ${r.toFixed(1)} صفحة/ث (${LIB.speedSrc === 'run' ? 'متوسط آخر تشغيل فعلي' : 'من اختبار السرعة'}): نحو <b>${fmtDur((restIds ? restP : est) / r)}</b> من التشغيل المتواصل.` : '');
  const st = LIB.st;
  const resumable = st && !st.finished && Object.keys(st.status).length;
  $('#libStart').textContent = LIB.running ? 'يعمل…' : LIB.starting ? 'جارٍ التحضير…' : resumable ? 'متابعة تنزيل المكتبة' : libAll() ? 'تنزيل المكتبة كاملة' : 'تنزيل الأقسام المختارة';
  $('#libStart').disabled = LIB.running || !!LIB.starting;
  $('#libReset').hidden = !resumable || LIB.running;
  $('#libPause').disabled = !LIB.running; $('#libStop').disabled = !LIB.running; $('#libSkip').disabled = !LIB.running;
  $('#stop').disabled = !state.runner && !LIB.running;
  $('#libPause').textContent = LIB.paused ? 'متابعة' : 'إيقاف مؤقت';
  const failed = st ? st.order.filter(id => libBad(st.status[id])) : [];
  $('#libRetry').hidden = !failed.length || LIB.running;
  $('#libRetry').textContent = `إعادة محاولة الكتب الناقصة والفاشلة والمتخطاة (${failed.length})`;
  $('#libDirName').textContent = LIB.dir ? 'المجلد: ' + LIB.dir.name : '';
}
function renderLibDash() {
  const st = LIB.st; if (!st) { $('#libDash').innerHTML = ''; return; }
  const n = st.order.length, vals = Object.values(st.status);
  const done = vals.filter(v => v === 'done').length, bad = vals.filter(libBad).length;
  const left = n - vals.length;
  libTick();
  if (LIB.running && performance.now() - (LIB.sumAt || 0) > 5000) { LIB.sumAt = performance.now(); renderLibSummary(); }   // keep the line above live too
  const act = LIB.meter ? LIB.meter.active / 1000 : 0;
  const rateNow = libRate(30000);                                  // the last 30 seconds
  const rateAvg = act > 5 ? LIB.sessionPages / act : 0;            // this session, pauses excluded
  const rateRecent = act >= 120 ? libRate(900000) : rateAvg;       // the last 15 minutes: steady, yet follows real changes
  const remP = libRemainingPages(st);
  const eta = rateRecent > 0 ? remP / rateRecent : NaN;
  const c = LIB.cur;
  $('#libDash').innerHTML = `
   <div class="dash">
    <div><span>الكتب</span><b>${(done + bad).toLocaleString('en')} / ${n.toLocaleString('en')}</b>${bad ? `<i>منها ${bad} ناقص أو فاشل أو متخطى</i>` : ''}</div>
    <div><span>السرعة الآن</span><b>${LIB.running ? rateNow.toFixed(1) : '—'}</b><i>${LIB.running ? `صفحة/ث في آخر 30 ث، ${LIB.P ? LIB.P.c : 0} طلبات متزامنة` : 'متوقف'}</i></div>
    <div><span>المتبقي تقريباً</span><b>${LIB.running ? fmtDur(eta) : '—'}</b><i>${pagesShort(remP)} صفحة، بمعدل آخر 15 د ${rateRecent.toFixed(1)} ص/ث (متوسط الجلسة ${rateAvg.toFixed(1)})</i></div>
    <div><span>كُتب على القرص</span><b>${fmtBytes(st.totals.bytesOut)}</b><i>${st.totals.pages.toLocaleString('en')} صفحة جُلبت</i></div>
   </div>
   ${c ? `<div class="msg">${LIB.paused ? '<b>متوقف مؤقتاً.</b> ' : ''}الآن: <b>${esc(c.title || ('كتاب ' + c.id))}</b> (${esc(sectionOf(c.id))}) — ${esc(c.phase)}${c.total ? ` ${c.done.toLocaleString('en')} / ${c.total.toLocaleString('en')} صفحة` : ''}</div>` : ''}
   ${LIB.note ? `<div class="msg"><b>${esc(typeof LIB.note === 'function' ? LIB.note() : LIB.note)}</b></div>` : ''}
   ${st.lastErr ? `<div class="msg">آخر خطأ: ${esc(st.lastErr)}</div>` : ''}`;
  if (LIB.running && c) status(`<b>تنزيل المكتبة</b>: ${done + bad} / ${n} كتاباً — ${esc(c.title || '')} ${c.total ? c.done + '/' + c.total : ''} — ${rateNow.toFixed(1)} ص/ث`, (done + bad) / n * 100);
}

$('#libCats').addEventListener('change', e => {
  const c = e.target.dataset.libcat; if (c == null) return;
  const sel = new Set(S.lib.cats || libCatsAll());
  e.target.checked ? sel.add(c) : sel.delete(c);
  S.lib.cats = libCatsAll().filter(x => sel.has(x)); saveSettings(); renderLibSummary();
});
$('#libAllCats').onclick = () => { S.lib.cats = null; saveSettings(); renderLibSetup(); };
$('#libNoCats').onclick = () => { S.lib.cats = []; saveSettings(); renderLibSetup(); };
$$('[data-libk]').forEach(el => el.addEventListener('change', () => {
  const k = el.dataset.libk;
  if (el.type === 'radio') { if (el.checked) S.lib[k] = el.value; } else if (el.type === 'checkbox') S.lib[k] = el.checked; else S.lib[k] = Math.max(1, Math.min(24, +el.value || 20));
  if (k === 'maxPar' && LIB.P) { LIB.P.max = S.lib.maxPar; LIB.P.c = Math.min(LIB.P.c, LIB.P.max); if (LIB.st) LIB.st.opts.maxPar = S.lib.maxPar; }
  saveSettings(); renderLibSummary();
}));
$('#libPick').onclick = async () => {
  try {
    const h = await window.showDirectoryPicker({ id: 'ablib-library', mode: 'readwrite' });
    LIB.dir = h; await IDB.set('kv', 'libDir', h); renderLibSummary();
    const prev = await readLibCsv(h);
    if (prev && prev.size) toast(`في هذا المجلد ${prev.size} كتاباً مكتملاً من تشغيل سابق، وستُتخطى عند المتابعة.`, 'info');
  } catch (e) { if (e.name !== 'AbortError') toast('تعذّر اختيار المجلد: ' + esc(e.message), 'err'); }
};
$('#libSpeed').onclick = async () => {
  if (LIB.running || state.runner) { toast('أوقف التنزيل الجاري قبل اختبار السرعة.', 'err'); return; }
  /* a real sample of the work for one minute: whole books picked at random from the selection, prepared and fetched
     exactly as in the download (contents, verification, moving from book to book); nothing is written to disk */
  const ids0 = libSelection().filter(id => !(LIB.st && LIB.st.status[id]));
  if (!ids0.length) { toast('لا كتب في الاختيار لاختبارها: اجلب فهرس المكتبة أو اختر أقساماً.', 'err'); return; }
  const btn = $('#libSpeed'); btn.disabled = true; $('#libStart').disabled = true;
  LIB.stop = false; LIB.paused = false; LIB.skip = null;
  const keep = { st: LIB.st, pages: LIB.sessionPages };
  LIB.st = { order: [], status: {}, info: {}, finished: true, totals: { pages: 0, books: 0, bytesIn: 0, bytesOut: 0 } }; LIB.sessionPages = 0;
  const P = makePacer(S.lib.maxPar), needToc = S.lib.out === 'subjects' || !!S.subjMarks;
  const pick = ids0.slice();
  for (let i = pick.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [pick[i], pick[j]] = [pick[j], pick[i]]; }
  const LIMIT = 60000, t0 = performance.now();
  let books = 0, cur = null;
  const tick = setInterval(() => {
    const el = (performance.now() - t0) / 1000;
    if (el * 1000 >= LIMIT && cur) LIB.skip = cur.id;               // time is up: end the book in hand
    $('#libSum').textContent = `اختبار السرعة (${Math.min(60, Math.round(el))} / 60 ث): ${LIB.sessionPages.toLocaleString('en')} صفحة من ${books + (cur ? 1 : 0)} كتب — ${(LIB.sessionPages / Math.max(1, el)).toFixed(1)} صفحة/ث، ${P.c} طلبات متزامنة…`;
  }, 400);
  try {
    const list = pick.slice(0, 300), prepOf = id => prepareBook(id, P, needToc).catch(() => null);
    let next = null;
    for (let k = 0; k < list.length; k++) {
      if (performance.now() - t0 >= LIMIT) break;
      const id = list[k];
      cur = { id, done: 0, total: 0, phase: '' };
      const prep = next && next.id === id ? await next.p : await prepOf(id);
      next = list[k + 1] ? { id: list[k + 1], p: prepOf(list[k + 1]) } : null;   // as in the download: the next book gets ready meanwhile
      if (prep && !prep.stopped && !prep.error && performance.now() - t0 < LIMIT) { await fetchBookPages(prep, P, cur); books++; }
      cur = null;
    }
    const secs = (performance.now() - t0) / 1000;
    if (!LIB.sessionPages) throw new Error('لم تصل أي صفحة خلال الاختبار');
    LIB.speed = LIB.sessionPages / secs; LIB.speedSrc = 'test';
    IDB.set('kv', 'libSpeed', { r: LIB.speed, src: 'test', at: Date.now() }).catch(() => {});
    log(`اختبار السرعة: ${LIB.speed.toFixed(1)} صفحة/ث — ${LIB.sessionPages.toLocaleString('en')} صفحة من ${books} كتب في ${Math.round(secs)} ث، بالتحضير والفهارس والتحقق كما في التنزيل الفعلي، ووصل التوازي إلى ${P.c} طلبات.`, 's');
  } catch (e) { toast('تعذّر اختبار السرعة: ' + esc(e.message), 'err'); }
  finally {
    clearInterval(tick);
    LIB.st = keep.st; LIB.sessionPages = keep.pages; LIB.skip = null;
    btn.disabled = false; renderLibSummary();
  }
};
$('#libPause').onclick = () => { LIB.paused = !LIB.paused; log(LIB.paused ? 'تنزيل المكتبة: إيقاف مؤقت' : 'تنزيل المكتبة: متابعة'); renderLibSummary(); renderLibDash(); };
function libSkip() {
  const c = LIB.cur; if (!LIB.running || !c) return;
  LIB.skip = c.id; LIB.paused = false; c.phase = 'جارٍ التخطي…';
  NET.penalty = 0;                          // the slowdown that book caused should not carry over to the next one
  log(`تخطي «${c.title || ('كتاب ' + c.id)}» بطلبك؛ يبقى في «إعادة المحاولة».`);
  renderLibSummary(); renderLibDash();
}
$('#libSkip').onclick = libSkip;
$('#libStop').onclick = async () => {
  if (!(await ask('إيقاف تنزيل المكتبة؟ ما اكتمل من الكتب محفوظ، والكتاب الجاري يُعاد من أوله عند المتابعة.', 'إيقاف'))) return;
  LIB.stop = true; LIB.userStop = true; LIB.paused = false;
};
$('#libReset').onclick = async () => {
  if (!(await ask('البدء من جديد ينسى تقدّم التنزيل الشامل السابق (الملفات المحفوظة تبقى في مكانها، لكن الكتب ستُنزَّل كلها مرة أخرى). متابعة؟', 'ابدأ من جديد'))) return;
  LIB.st = null; await IDB.set('kv', 'lib', null); renderLibSummary(); renderLibDash();
};
$('#libRetry').onclick = () => {
  const st = LIB.st; if (!st) return;
  st.order.forEach(id => { if (libBad(st.status[id])) delete st.status[id]; });
  st.finished = false; saveLib(); libStart();
};
$('#libStart').onclick = () => libOneClick();

/* one click: the folder (asked only the first time), the catalogue (read from the site when missing, incomplete or
   older than a week), then the download; an unfinished download continues where it stopped */
async function libOneClick() {
  if (LIB.running || LIB.starting) return;
  if (state.runner) { toast('قائمة الانتظار تعمل الآن. انتظر انتهاءها أو أوقفها، ثم ابدأ تنزيل المكتبة.', 'err'); return; }
  if (!('showDirectoryPicker' in window)) { toast('تنزيل المكتبة يحتاج Chrome أو Edge لاختيار مجلد الحفظ.', 'err'); return; }
  if (!(await libFolder())) return;
  LIB.starting = true; renderLibSummary();
  try {
    while (state.crawling) await sleep(300);              // a catalogue fetch already under way (opening this tab starts one)
    const st = LIB.st, resumable = st && !st.finished && Object.keys(st.status).length;
    const have = Object.keys(CAT.works).length, old = !CAT.updated || Date.now() - Date.parse(CAT.updated) > 7 * 86400000;
    if (!have || (!resumable && (old || (CAT.total && (CAT.got || 0) < CAT.total)))) await fetchCatalog();
  } finally { LIB.starting = false; renderLibSummary(); }
  if (!Object.keys(CAT.works).length) return;              // fetchCatalog has said why
  await libStart();
}
async function libFolder() {
  if (LIB.dir && await ensurePerm(LIB.dir)) return true;
  try {
    const h = await window.showDirectoryPicker({ id: 'ablib-library', mode: 'readwrite' });
    LIB.dir = h; await IDB.set('kv', 'libDir', h); renderLibSummary();
    return true;
  } catch (e) {
    if (e.name === 'AbortError') return false;
    if (e.name === 'SecurityError' || /gesture|activation/i.test(e.message)) toast('اضغط الزر مرة أخرى لاختيار مجلد الحفظ.', 'info');
    else toast('تعذّر اختيار المجلد: ' + esc(e.message), 'err');
    return false;
  }
}
/* keeps the computer from sleeping while the download runs (the extension asks Chrome; nothing outside the extension) */
const libAwake = on => { if (EXT) extMsg({ type: 'awake', on }); };
/* the site answers? (a short request for its home page) */
async function siteUp() {
  const ac = new AbortController(), tm = setTimeout(() => ac.abort(), 20000);
  try { const r = await fetch(`${SITE}/`, { credentials: 'same-origin', cache: 'no-store', signal: ac.signal }); return r.ok; }
  catch (e) { return false; }
  finally { clearTimeout(tm); }
}
/* waits up to ms, ending early on «إيقاف»; true if not stopped */
async function libWait(ms) {
  const end = Date.now() + ms;
  while (!LIB.stop && Date.now() < end) await sleep(Math.min(1000, end - Date.now()));
  return !LIB.stop;
}
/* the internet or the site is down: wait for it (checking every 30 s) instead of failing book after book.
   true if there was a cut and the site answers again. Callers at the same moment share one wait. */
function libOutage() { return LIB.outage || (LIB.outage = libOutageWait().finally(() => { LIB.outage = null; })); }
async function libOutageWait() {
  if (await siteUp()) return false;
  const t0 = Date.now();
  log('انقطع الاتصال بالموقع؛ يتابع التنزيل وحده عند عودته.', 'e');
  LIB.note = () => `انقطع الاتصال بالموقع منذ ${fmtElapsed(Date.now() - t0)}؛ يتابع وحده عند عودته.`;
  while (!LIB.stop) {
    if (!(await libWait(30000))) break;
    if (await siteUp()) break;
  }
  LIB.note = '';
  if (LIB.stop) return false;
  NET.penalty = 0; LIB.cutEnd = Date.now();
  const P = LIB.P; if (P) { P.c = Math.max(P.c, Math.min(P.max, 4)); P.hold = 0; P.lat = []; }
  log(`عاد الاتصال بالموقع بعد ${fmtElapsed(Date.now() - t0)}.`, 's');
  return true;
}

async function libStart() {
  if (LIB.running) return;
  if (state.runner) { toast('قائمة الانتظار تعمل الآن. انتظر انتهاءها أو أوقفها، ثم ابدأ تنزيل المكتبة.', 'err'); return; }
  if (!('showDirectoryPicker' in window)) { toast('تنزيل المكتبة يحتاج Chrome أو Edge لاختيار مجلد الحفظ.', 'err'); return; }
  if (!LIB.dir) { toast('<b>اختر مجلد الحفظ أولاً.</b>', 'err'); return; }
  if (!(await ensurePerm(LIB.dir))) { toast('<b>لم يُسمح بالكتابة في المجلد.</b>', 'err'); return; }
  /* one run at a time, even with the tool open in several tabs of the site */
  if (!navigator.locks) { await libRun(); return; }
  const ran = await navigator.locks.request('shamela-library-run', { ifAvailable: true }, async lock => { if (!lock) return false; await libRun(); return true; });
  if (!ran) toast('تنزيل المكتبة يعمل الآن في تبويب آخر من الموقع.', 'info');
}
const LIB_RETRY_WAITS = [30, 600, 3600];              // books that did not complete are tried again after 30 s, 10 min, then 1 h
async function libRun() {
  try {                                               // another tab may have carried the same run further meanwhile
    const f = await IDB.get('kv', 'lib');
    if (f && LIB.st && f.started === LIB.st.started && Object.keys(f.status).length > Object.keys(LIB.st.status).length) LIB.st = f;
  } catch (e) {}
  let st = LIB.st;
  if (!st || st.finished || !Object.keys(st.status).length) {
    const order = libSelection();
    if (!order.length) { toast(Object.keys(CAT.works).length ? 'لم يُختر أي قسم (في «خيارات»).' : 'لم يُجلب فهرس المكتبة.', 'err'); return; }
    const o = JSON.parse(JSON.stringify(S)); delete o.lib;
    st = LIB.st = { v: 1, opts: Object.assign({}, S.lib), fmt: o, order, status: {}, info: {}, totals: { pages: 0, books: 0, bytesIn: 0, bytesOut: 0 }, started: new Date().toISOString(), finished: false };
    const prev = await readLibCsv(LIB.dir);              // books already complete in this folder (an earlier run): not again
    if (prev) { const inOrder = new Set(order); prev.forEach(id => { if (inOrder.has(id)) st.status[id] = 'done'; }); }
    log(`تنزيل ${order.length.toLocaleString('en')} كتاباً إلى المجلد «${LIB.dir.name}»${prev && prev.size ? `، منها ${prev.size.toLocaleString('en')} مكتملة فيه من قبل` : ''}.`);
  }
  LIB.running = true; LIB.stop = false; LIB.userStop = false; LIB.paused = false; LIB.note = ''; LIB.sessionStart = performance.now(); LIB.sessionPages = 0; libMeterReset();
  st.live = true; await saveLib();                     // «live»: if the tab or Chrome closes now, the tool continues by itself when opened again
  libAwake(true); clearInterval(LIB.awakeT); LIB.awakeT = setInterval(() => libAwake(true), 60000);
  const P = LIB.P = makePacer(S.lib.maxPar || st.opts.maxPar);
  const needToc = st.opts.out === 'subjects' || st.fmt.subjMarks;
  renderLibSummary();
  clearInterval(LIB.timer); LIB.timer = setInterval(renderLibDash, 1000);
  log(`بدء تنزيل المكتبة: ${st.order.length} كتاباً، المتبقي ${st.order.length - Object.keys(st.status).length}.`);
  const pending = () => st.order.filter(id => !st.status[id]);
  let nextPrep = null;
  const startPrep = id => ({ id, t: Date.now(), p: prepareBook(id, P, needToc).then(x => x, e => ({ id, error: e })) });
  try {
    for (let pass = 0; pass <= LIB_RETRY_WAITS.length && !LIB.stop; pass++) {
    if (pass) {
      const bad = st.order.filter(x => st.status[x] === 'incomplete' || st.status[x] === 'failed');
      if (!bad.length) break;
      const w = LIB_RETRY_WAITS[pass - 1];
      log(`إعادة محاولة تلقائية (${pass} من ${LIB_RETRY_WAITS.length}) لـ ${bad.length} كتاباً لم تكتمل، بعد ${fmtDur(w)}…`);
      LIB.note = `${bad.length} كتاباً لم تكتمل، وتُعاد تلقائياً بعد ${fmtDur(w)} (المحاولة ${pass} من ${LIB_RETRY_WAITS.length}).`;
      const ok = await libWait(w * 1000);
      LIB.note = '';
      if (!ok) break;
      bad.forEach(x => { delete st.status[x]; });
      nextPrep = null;
    }
    let list = pending(), k = 0, cuts = 0, kept = null;
    while (k < list.length && !LIB.stop) {
      const id = list[k];
      const bookT0 = Date.now();
      LIB.skip = null;
      LIB.cur = { id, title: (CAT.works[id] && CAT.works[id].t) || '', phase: 'تحضير الأجزاء والفهارس…', done: 0, total: 0 };
      const pp = nextPrep && nextPrep.id === id ? nextPrep : startPrep(id), prep = await pp.p;
      nextPrep = list[k + 1] ? startPrep(list[k + 1]) : null;   // the next book gets ready while this one downloads
      if (LIB.stop || prep.stopped) break;
      if (kept && kept.id === id && !prep.error) prep.mem = kept.recs;    // the pages that came before the cut are not asked again
      kept = null;
      const skipNote = () => { st.status[id] = 'skipped'; st.info[id] = { t: prep.title || LIB.cur.title, a: prep.author, n: LIB.cur.total, e: 'تُخطّي بطلبك، فلم يُكتب' }; log(`↷ ${prep.title || LIB.cur.title || id}: تُخطّي.`, 'e'); NET.penalty = 0; };
      /* a failure while the internet or the site is (or was, since this book began) down: wait for it, then the same
         book again, at most 5 times in a row */
      const cut = async () => {
        if (cuts >= 5) return false;
        if (!(await libOutage()) && !(LIB.cutEnd && LIB.cutEnd >= pp.t)) return false;
        cuts++; nextPrep = null; return true;
      };
      if (LIB.skip === id) skipNote();
      else if (prep.error) {
        if (await cut()) continue;
        if (LIB.stop) break;
        st.status[id] = 'failed'; st.info[id] = { e: friendlyError(prep.error) }; st.lastErr = `${id}: ${st.info[id].e}`;
        log(`✗ الكتاب ${id}: ${st.info[id].e}`, 'e');
      } else {
        LIB.cur.title = prep.title; LIB.cur.phase = 'جلب الصفحات';
        const { plan, recs, failed } = await fetchBookPages(prep, P, LIB.cur);
        if (LIB.stop) break;
        if (LIB.skip === id) skipNote();
        else if (failed.length) {                               // an incomplete book is never written
          if (await cut()) { kept = { id, recs: new Map([...recs].filter(([, v]) => goodRec(v))) }; continue; }
          if (LIB.stop) break;
          st.status[id] = 'incomplete'; st.info[id] = { t: prep.title, a: prep.author, n: LIB.cur.total, e: `ناقص ${pagesTxt(failed.length)} (${missList(prep.b, failed)})، فلم يُكتب` };
          st.lastErr = `${prep.title}: ${st.info[id].e}`; log(`✗ ${prep.title}: ${st.info[id].e}`, 'e');
        } else try {
          LIB.cur.phase = 'كتابة الملفات';
          const c = await completeness(prep.id, plan, recs);
          const w = await writeBook(prep, plan, recs, st.opts, st.fmt, compLine(prep.b, c));
          st.status[id] = 'done';
          st.info[id] = { t: prep.title, a: prep.author, n: LIB.cur.total, bl: c.blank.length, f: w.files, p: w.path, e: '' };
          st.totals.books++;
          log(`✓ ${prep.title}: ${(LIB.cur.total || 0).toLocaleString('en')} صفحة، ${w.files} ملف — المدة: ${fmtElapsed(Date.now() - bookT0)}.`, 's');
        } catch (e) {
          st.status[id] = 'failed'; st.info[id] = { t: prep.title, a: prep.author, e: friendlyError(e) }; st.lastErr = `${prep.title}: ${st.info[id].e}`;
          log(`✗ ${prep.title}: ${st.info[id].e}`, 'e');
        }
      }
      cuts = 0;
      await saveLib();
      if (Object.keys(st.status).length % 10 === 0) await writeLibCsv();
      k++;
    }
    }
    const nBad = st.order.filter(x => st.status[x] === 'incomplete' || st.status[x] === 'failed').length;
    if (!LIB.stop && !pending().length && nBad) {
      log(`انتهى المرور على الكتب وإعاداته التلقائية، وبقي ${nBad} كتاباً لم يكتمل ولم يُكتب. اضغط «إعادة محاولة الكتب الناقصة والفاشلة» لاحقاً.`, 'e');
      toast(`انتهى تنزيل المكتبة، وبقي <b>${nBad}</b> كتاباً لم يكتمل فلم يُكتب. أعد المحاولة لاحقاً.`, 'warn', null, 20000);
    } else if (!LIB.stop && !pending().length) {
      st.finished = true; log('✓ اكتمل تنزيل المكتبة.', 's');
      toast(`✓ اكتمل تنزيل المكتبة: ${st.order.length.toLocaleString('en')} كتاباً في «${esc(LIB.dir.name)}».`, 'ok', null, 20000);
    } else if (LIB.stop) { log('أُوقف تنزيل المكتبة. اضغط «متابعة تنزيل المكتبة» للإكمال.'); toast('أُوقف تنزيل المكتبة. ما اكتمل محفوظ، و«متابعة» تكمل من حيث توقف.', 'info'); }
  } catch (e) {
    st.lastErr = friendlyError(e); log('توقف تنزيل المكتبة بسبب خطأ: ' + st.lastErr, 'e');
    toast('توقف تنزيل المكتبة: ' + esc(st.lastErr), 'err');
  } finally {
    const user = LIB.userStop;
    LIB.stop = true;                          // ends the next book's preparation too
    st.live = !st.finished && !user && pending().length > 0;     // only an unexpected end continues by itself later
    await saveLib(); await writeLibCsv();
    clearInterval(LIB.awakeT); libAwake(false);
    LIB.running = false; LIB.cur = null; LIB.note = ''; clearInterval(LIB.timer);
    libKeepSpeed();
    renderLibSummary(); renderLibDash();
    const nDone = Object.keys(st.status).length;
    status(st.finished ? `<b>اكتمل تنزيل المكتبة</b>: ${nDone} / ${st.order.length} كتاباً.` : `<b>أُوقف تنزيل المكتبة</b> عند ${nDone} / ${st.order.length} كتاباً.`, nDone / st.order.length * 100);
    if (state.queue.some(j => j.status === 'waiting')) runQueue();
  }
}
async function libInit() {
  try { LIB.st = await IDB.get('kv', 'lib'); } catch (e) {}
  try { const h = await IDB.get('kv', 'libDir'); if (h) LIB.dir = h; } catch (e) {}
  try { const sp = await IDB.get('kv', 'libSpeed'); if (sp && sp.r) { LIB.speed = sp.r; LIB.speedSrc = sp.src; } } catch (e) {}
  renderLibSetup(); renderLibDash();
  /* a download that was running when the tab or Chrome closed (not stopped by you) continues by itself */
  const st = LIB.st;
  if (st && st.live && !st.finished && LIB.dir) {
    let p = 'prompt'; try { p = await LIB.dir.queryPermission({ mode: 'readwrite' }); } catch (e) {}
    if (p === 'granted') { log('يتابع تنزيل المكتبة من حيث انقطع.'); toast('يتابع تنزيل المكتبة من حيث انقطع.', 'info'); sleep(1500).then(() => libStart()); }
    else toast('انقطع تنزيل المكتبة قبل أن يكتمل.', 'warn', { label: 'متابعة', fn: () => { showTab('cat'); libOneClick(); } }, 60000);
  }
}

/* ───────── init ───────── */
bindSettings(); applyFolds(); refreshUI(); restoreDir().then(updateSums); renderQueue();
(async () => {
  try {
    state.history = (await IDB.get('kv', 'history')) || [];
    const q = (await IDB.get('kv', 'queue')) || [];
    q.forEach(j => { if (j.status === 'running') j.status = 'waiting'; if (j.book && j.book.vids) WORKS[j.book.id] = WORKS[j.book.id] || j.book; });
    state.queue = q;
  } catch (e) { log('تعذّر قراءة البيانات المحفوظة: ' + e.message, 'e'); }
  renderHistory(); renderQueue();
  const waiting = state.queue.filter(j => j.status === 'waiting').length;
  status(waiting ? `في قائمة الانتظار ${waiting} من المرة السابقة. اضغط «تشغيل القائمة» في تبويب قائمة الانتظار.` : 'جاهز.');
  try { await loadCatalog(); } catch (e) { log('تعذّر تحميل الفهرس المحفوظ: ' + e.message, 'e'); }
  setCrawling(false);
  try { await libInit(); } catch (e) { log('تعذّر تهيئة تنزيل المكتبة: ' + e.message, 'e'); }
  if (parseRef(location.href)) { $('#ref').value = location.href; await loadBook(location.href); }
  else msg('افتح صفحة أي كتاب في الموقع، أو اكتب رقمه، أو اختره من «فهرس المكتبة».');
})();
log('الأداة جاهزة — الإصدار ' + VERSION + (EXT ? ' (إضافة Chrome)' : ''));
sleep(10).then(() => { if (TIMER.mode !== 'worker') log('تنبيه: مؤقت الخلفية غير متاح هنا، فقد يبطؤ العمل إذا كان التبويب في الخلفية.', 'e'); });
})();
