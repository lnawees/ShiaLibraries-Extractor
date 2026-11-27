(() => {
'use strict';
const VERSION = (() => { try { return chrome.runtime.getManifest().version; } catch (e) { return '3.5.2'; } })();
const APP = 'مستخرج النصوص (موقع السيد السيستاني)';

/* ───────── single instance / upgrade over an older version ───────── */
if (window.__sistaniTool) {
  if (window.__sistaniTool.version === VERSION) { window.__sistaniTool.toggle(); return; }
  try { window.__sistaniTool.destroy && window.__sistaniTool.destroy(); } catch (e) {}
  const old = document.getElementById('sistani-tool-host'); if (old) old.remove();
  delete window.__sistaniTool;
}
const HOST_OK = /(^|\.)sistani\.(org|com)$/.test(location.hostname) || /^(localhost|127\.0\.0\.1)$/.test(location.hostname);
const EXT = !!(typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.id);
const extMsg = m => new Promise(res => {
  try { chrome.runtime.sendMessage(m, r => { const err = chrome.runtime.lastError; res(err ? { ok: false, error: err.message } : (r || { ok: false, error: 'no reply' })); }); }
  catch (e) { res({ ok: false, error: e.message }); }
});
if (!HOST_OK) { alert('افتح أي صفحة من موقع السيد السيستاني (sistani.org) أولاً، ثم اضغط زر الأداة مرة أخرى.'); return; }

/* ───────── the site ─────────
   catalogue : /{lang}/book/fatwa/      table rows → /{lang}/book/{id}/ (+ pdf link; rows without a book link are PDF only)
   book index: /{lang}/book/{id}/       ul.baz > li > a → /{lang}/book/{id}/{section}/
   section   : /{lang}/book/{id}/{sid}/ h1.c title, div.book-text body, div.book-footnote notes */
const LANGS = [['arabic', 'العربية'], ['persian', 'فارسی'], ['urdu', 'اردو'], ['english', 'English'], ['azari', 'Azərbaycan'], ['turkish', 'Türkçe'], ['french', 'Français']];
const LANG_NAME = Object.fromEntries(LANGS);
const RTL = new Set(['arabic', 'persian', 'urdu']);
const AUTHOR = {
  arabic: 'السيد علي الحسيني السيستاني', persian: 'سید علی حسینی سیستانی', urdu: 'سید علی حسینی سیستانی',
  english: 'Sayyid Ali al-Husseini al-Sistani', azari: 'Seyid Əli Hüseyni Sistani', turkish: 'Seyyid Ali Hüseyni Sistani', french: 'Sayed Ali al-Hossaini al-Sistani',
};
const BOOK_RE = /^\/([a-z]+)\/book\/(\d+)\/?$/;
const SEC_RE = /^\/([a-z]+)\/book\/(\d+)\/(\d+)\/?$/;
const pathOf = h => { try { return decodeURIComponent(new URL(h, location.origin).pathname); } catch (e) { return ''; } };
const pageLang = () => { const l = location.pathname.split('/')[1]; return LANG_NAME[l] ? l : null; };
const tocPath = (lang, id) => `/${lang}/book/${id}/`;
const secPath = (lang, id, sid) => `/${lang}/book/${id}/${sid}/`;
const bkey = (lang, id) => `${lang}/${id}`;

/* ───────── storage ───────── */
const IDB = {
  _db: null,
  open() {
    return this._db || (this._db = new Promise((res, rej) => {
      const r = indexedDB.open('sistani-tool', 1);
      r.onupgradeneeded = () => { const d = r.result; d.createObjectStore('secs'); d.createObjectStore('kv'); };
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
  del(s, k) { return this._req(s, 'readwrite', st => st.delete(k)); },
  async prefix(s, p) {
    const range = IDBKeyRange.bound(p, p + '\uffff');
    const [keys, vals] = await Promise.all([
      this._req(s, 'readonly', st => st.getAllKeys(range)),
      this._req(s, 'readonly', st => st.getAll(range)),
    ]);
    const m = new Map(); keys.forEach((k, i) => m.set(k, vals[i])); return m;
  },
  countPrefix(s, p) { return this._req(s, 'readonly', st => st.count(IDBKeyRange.bound(p, p + '\uffff'))); },
  delPrefix(s, p) { return this._req(s, 'readwrite', st => st.delete(IDBKeyRange.bound(p, p + '\uffff'))); },
};
const secKey = (lang, id, sid) => `${lang}|${id}|${sid}`;

const DEFAULTS = {
  nameTpl: '{title}{scope}', scope: 'all', split: 'single', subjSplit: 'single', dest: 'download', subfolder: true, seriesFolder: true,
  headTpl: '===== {title} =====', footMode: 'section', footSep: '__________', notePrefix: '> ', keepMarks: true,
  cleanInvis: true, stripTashkeel: false, imgAlt: true, header: true, blankLine: true, bom: false, eol: 'lf',
  workers: 6, delayMs: 50, retries: 4, catLang: '', _v: 2,
  qaSplit: 'perCat', qaNumber: true, qaIds: true, qaDedupe: true, qaJsonl: false, qaLang: '',
  folds: { save: false, fmt: false, net: false },
};
let S;
try { S = Object.assign({}, DEFAULTS, JSON.parse(localStorage.getItem('sistani-tool-settings') || '{}')); } catch (e) { S = Object.assign({}, DEFAULTS); }
if (!(S._v >= 2)) { if (S.workers === 3) S.workers = 6; if (S.delayMs === 200) S.delayMs = 50; S._v = 2; try { localStorage.setItem('sistani-tool-settings', JSON.stringify(S)); } catch (e) {} }   // new defaults reach old saved settings
const saveSettings = () => { try { localStorage.setItem('sistani-tool-settings', JSON.stringify(S)); } catch (e) {} };

/* ───────── timers that keep running in a background tab ───────── */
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

/* ───────── page parsing (deterministic) ───────── */
const IMG_O = '\uE002', IMG_C = '\uE003';
const BLOCK = new Set(['DIV', 'P', 'CENTER', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'LI', 'UL', 'OL', 'TR', 'TABLE', 'BLOCKQUOTE']);
const SKIP = new Set(['SCRIPT', 'STYLE', 'BUTTON', 'FORM', 'INPUT', 'SELECT', 'NOSCRIPT', 'TEXTAREA']);
const oneLine = s => String(s || '').replace(/\s+/g, ' ').trim();
function cleanText(t) {
  const out = []; let blank = false;
  for (let line of t.split('\n')) {
    line = line.trim();
    if (!line) { if (out.length && !blank) { out.push(''); blank = true; } }
    else { out.push(line); blank = false; }
  }
  while (out.length && out[out.length - 1] === '') out.pop();
  return out.join('\n');
}
function nodesToText(nodes) {
  const out = [];
  const walk = n => {
    if (n.nodeType === 3) { out.push(n.nodeValue.replace(/\s+/g, ' ')); return; }
    if (n.nodeType !== 1) return;
    const tag = n.tagName;
    if (SKIP.has(tag)) return;
    if (tag === 'BR' || tag === 'HR') { out.push('\n'); return; }
    if (tag === 'IMG') { const alt = oneLine(n.getAttribute('alt')); if (alt) out.push(IMG_O + alt + IMG_C); return; }
    if (tag === 'TD' || tag === 'TH') { n.childNodes.forEach(walk); out.push(' | '); return; }
    const blk = BLOCK.has(tag);
    if (blk) out.push('\n');
    n.childNodes.forEach(walk);
    if (blk) out.push('\n');
  };
  nodes.forEach(walk);
  return cleanText(out.join('').replace(/ \| (?=\n|$)/g, ''));
}
/* one section page → { h, b, f }; null when the page has no book text (a busy or broken reply) */
function parseSection(html) {
  let doc = null;
  const i = html.indexOf('<h1 class="c"');
  if (i >= 0) {                              // only the text area is parsed, not the whole ~230 KB page
    const j = html.indexOf('socialShare', i);
    const chunk = html.slice(i, j > i ? html.lastIndexOf('<', j) : undefined);
    doc = new DOMParser().parseFromString('<div>' + chunk + '</div>', 'text/html');
    if (!doc.querySelector('.book-text')) doc = null;
  }
  if (!doc) doc = typeof html === 'string' ? new DOMParser().parseFromString(html, 'text/html') : html;
  return sectionFrom(doc);
}
function sectionFrom(doc) {
  const scope = doc.querySelector('#main-book-content') || doc;
  const bt = scope.querySelector('.book-text'); if (!bt) return null;
  const h1 = scope.querySelector('h1.c') || scope.querySelector('h1');
  const fn = scope.querySelector('.book-footnote');
  return { h: h1 ? oneLine(h1.textContent) : '', b: nodesToText(Array.from(bt.childNodes)), f: fn ? nodesToText(Array.from(fn.childNodes)) : '' };
}
/* a book's index page → { title, pdf, secs:[{sid,t}] } */
function parseTocDoc(doc) {
  const scope = doc.querySelector('#main-book-content') || doc;
  const seen = new Set(), secs = [];
  scope.querySelectorAll('ul.baz a[href]').forEach(a => {
    const m = pathOf(a.getAttribute('href')).match(SEC_RE); if (!m || seen.has(m[3])) return;
    seen.add(m[3]); secs.push({ sid: +m[3], t: oneLine(a.textContent) });
  });
  let title = '';
  const md = doc.querySelector('meta[name="description"]');
  if (md && md.getAttribute('content')) title = oneLine(md.getAttribute('content'));
  if (!title) { const h3 = doc.querySelector('#main-rtl > h3, #main-ltr > h3, h3'); if (h3) title = oneLine(h3.textContent.split('»').pop()); }
  if (!title && doc.title) title = oneLine(doc.title.split(' - ').slice(0, -1).join(' - '));
  const p = scope.querySelector('a[href$=".pdf"]');
  return { title, pdf: p ? new URL(p.getAttribute('href'), location.origin).href : '', secs };
}
/* the books list of one language → [{ id|null, t, pdf }] */
function parseCatalogDoc(doc) {
  const scope = doc.querySelector('#main-book-content') || doc;
  const out = [];
  scope.querySelectorAll('table tr').forEach(tr => {
    const tds = tr.querySelectorAll('td'); if (tds.length < 2) return;
    let id = null;
    for (const a of tr.querySelectorAll('a[href]')) { const m = pathOf(a.getAttribute('href')).match(BOOK_RE); if (m) { id = +m[2]; break; } }
    const t = oneLine(tds[1].textContent); if (!t) return;
    const p = tr.querySelector('a[href$=".pdf"]');
    out.push({ id, t, pdf: p ? new URL(p.getAttribute('href'), location.origin).href : '' });
  });
  return out;
}

/* headings: the site writes a section's place in the book into its index title,
   «كتاب الطهارة » الفصل الأول» (Arabic, every title repeats its parents) or
   «ازدواج / فضیلت ازدواج» (Persian, only the first section under a parent names it) */
const SEP_RE = /\s*»\s*|\s+\/\s+|\s*>>>\s*/;
const splitTitle = t => { const p = String(t).split(SEP_RE).map(s => s.trim()).filter(Boolean); return p.length ? p : [String(t)]; };
const KITAB_RE = /^(?:كتاب|کتاب|book of|kitab)\s/i;
const BOOKINFO = new WeakMap();
function prep(book) {                 // derived, never stored: leaf / path / groups for the index tree
  if (BOOKINFO.has(book)) return BOOKINFO.get(book);
  const ct = t => { t = t.replace(/[\u200E\u200F\u202A-\u202E\uFEFF]/g, '').replace(/\u200C{2,}/g, '\u200C'); return book.lang === 'arabic' ? t.replace(/[\u200C\u200D]/g, '') : t; };
  const secs = book.secs.map((s, i) => { const p = splitTitle(ct(s.t)); return { i, sid: s.sid, t: s.t, path: p.slice(0, -1), leaf: p[p.length - 1], full: p.join(' » ') }; });
  const groups = [];
  const single = i => groups.push({ a: i, z: i, label: secs[i].full, head: false });
  const pref = secs.filter(s => s.path.length);
  if (pref.length) {
    let same = 0;
    for (let i = 1; i < secs.length; i++) if (secs[i].path.length && secs[i - 1].path.length && secs[i].path[0] === secs[i - 1].path[0]) same++;
    if (same >= pref.length / 3) {                       // repeating style: a group is a run of the same first part
      for (let i = 0; i < secs.length;) {
        const s = secs[i];
        const intro = !s.path.length && secs[i + 1] && secs[i + 1].path[0] === s.leaf;   // «كتاب الزكاة» right before «كتاب الزكاة » …» opens that group
        if (!s.path.length && !intro) { single(i); i++; continue; }
        const key = intro ? s.leaf : s.path[0];
        let z = i; while (secs[z + 1] && secs[z + 1].path[0] === key) z++;
        groups.push({ a: i, z, label: key, head: true });
        for (let k = i; k <= z; k++) { secs[k].disp = secs[k].path.slice(1).concat(secs[k].leaf).join(' › '); secs[k].ind = Math.max(1, secs[k].path.length); }
        i = z + 1;
      }
    } else {                                             // marking style: a titled parent opens a group that runs to the next one
      for (let i = 0; i < secs.length;) {
        const s = secs[i];
        if (!s.path.length) { single(i); i++; continue; }
        let z = i; while (secs[z + 1] && !secs[z + 1].path.length) z++;
        groups.push({ a: i, z, label: s.path.join(' › '), head: true });
        for (let k = i; k <= z; k++) { secs[k].disp = secs[k].leaf; secs[k].ind = 1; }
        i = z + 1;
      }
    }
  } else {
    const heads = secs.filter(s => KITAB_RE.test(s.t)).map(s => s.i);
    if (heads.length >= 2) {                             // flat index with «كتاب …» sections: each opens a group
      for (let i = 0; i < heads[0]; i++) single(i);
      heads.forEach((a, k) => {
        const z = k + 1 < heads.length ? heads[k + 1] - 1 : secs.length - 1;
        groups.push({ a, z, label: secs[a].t, head: z > a });
        for (let x = a; x <= z; x++) { secs[x].disp = secs[x].t; secs[x].ind = x === a || z === a ? 0 : 1; }
      });
    } else secs.forEach(s => single(s.i));
  }
  secs.forEach(s => { if (s.disp == null) { s.disp = s.full; s.ind = 0; } });
  const info = { secs, groups };
  BOOKINFO.set(book, info);
  return info;
}

/* ───────── network ───────── */
/* adaptive pacing: the short default delay is safe because every failed request slows all workers down,
   and the pause shrinks again as requests succeed */
const NET = { penalty: 0 };
async function getHTML(path, retries = S.retries) {
  let err;
  for (let a = 0; a < Math.max(1, retries); a++) {
    if (NET.penalty) await sleep(NET.penalty);
    try {
      const r = await fetch(path, { credentials: 'same-origin' });
      if (r.status === 404) { NET.penalty = Math.max(0, NET.penalty - 100); return null; }
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const t = new TextDecoder('utf-8').decode(await r.arrayBuffer());
      NET.penalty = Math.max(0, NET.penalty - 100);
      return t;
    } catch (e) { err = e; NET.penalty = Math.min(8000, NET.penalty ? NET.penalty * 2 : 500); await sleep(1500 * (a + 1)); }
  }
  throw new Error(err ? err.message : 'فشل الجلب');
}
function parseRef(s) {
  s = (s || '').trim();
  const l0 = pageLang() || S.catLang || 'arabic';
  if (/^\d+$/.test(s)) return { lang: l0, id: +s };
  let m = s.match(/^([a-z]+)\s*\/\s*(\d+)$/i);
  if (m && LANG_NAME[m[1].toLowerCase()]) return { lang: m[1].toLowerCase(), id: +m[2] };
  let u;
  try { u = new URL(s.includes('://') ? s : 'https://' + s); } catch (e) { return null; }
  if (!/(^|\.)sistani\.(org|com)$/.test(u.hostname) && u.hostname !== location.hostname) return null;
  m = decodeURIComponent(u.pathname).match(/^\/([a-z]+)\/book\/(\d+)(?:\/(\d+))?\/?$/);
  return m && LANG_NAME[m[1]] ? { lang: m[1], id: +m[2], sid: m[3] ? +m[3] : null } : null;
}
const TOCS = {};
async function loadTocFor(lang, id, fresh) {
  const k = bkey(lang, id);
  if (!fresh && TOCS[k]) return TOCS[k];
  if (!fresh) { const saved = await IDB.get('kv', 'toc:' + k); if (saved && saved.secs && saved.secs.length) return (TOCS[k] = saved); }
  const html = await getHTML(tocPath(lang, id));
  if (!html) throw new Error(`لا يوجد كتاب بالرقم ${id} في قسم ${LANG_NAME[lang] || lang}`);
  const r = parseTocDoc(new DOMParser().parseFromString(html, 'text/html'));
  r.lang = lang; r.id = id; r.date = new Date().toISOString().slice(0, 10);
  if (r.secs.length) await IDB.set('kv', 'toc:' + k, r);
  return (TOCS[k] = r);
}

/* ───────── text formatting (o = a settings snapshot) ───────── */
const TASHKEEL = /[\u064B-\u065F\u0670\u06D6-\u06ED]/g;
function cleanStr(t, lang, o) {
  t = t.replace(new RegExp(IMG_O + '([^' + IMG_C + ']*)' + IMG_C, 'g'), (m, alt) => o.imgAlt ? `[صورة: ${alt}]` : '');
  if (o.cleanInvis) {
    t = t.replace(/[\u200E\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, '');
    if (lang === 'persian' || lang === 'urdu') t = t.replace(/[\u00AC\u00AD] ?/g, '\u200C').replace(/\u200C{2,}/g, '\u200C');
    else if (lang === 'arabic') t = t.replace(/[\u200C\u200D]/g, '');
    else t = t.replace(/\u00AD/g, '');
    t = t.replace(/[ \u00A0]{2,}/g, ' ').replace(/ +\n/g, '\n').replace(/\n +/g, '\n');
  }
  if (o.stripTashkeel) t = t.replace(TASHKEEL, '');
  return t.trim();
}
/* footnotes: «(281) …», «(**) …», «[1] …»; a line that does not open a note continues the one before it */
const NOTE_RE = /^\s*(?:\((\d+|\*+)\)|\[(\d+|\*+)\])/;
function splitNotes(f) {
  const notes = [];
  for (const line of f.split('\n')) {
    if (!line.trim()) continue;
    const m = line.match(NOTE_RE);
    if (m || !notes.length) notes.push({ k: m ? (m[1] || m[2]) : null, t: line.trim() });
    else notes[notes.length - 1].t += '\n' + line.trim();
  }
  return notes;
}
/* where each note's mark sits in the text: searched in order after the previous note's mark, then from the top */
function locateNotes(lines, notes) {
  let li = 0, col = 0;
  const find = (k, L0, C0) => {
    const pats = [`(${k})`, `[${k}]`];
    for (let L = L0; L < lines.length; L++) {
      let best = -1, len = 0;
      for (const p of pats) { const x = lines[L].indexOf(p, L === L0 ? C0 : 0); if (x >= 0 && (best < 0 || x < best)) { best = x; len = p.length; } }
      if (best >= 0) return { L, x: best, len };
    }
    return null;
  };
  return notes.map(n => {
    if (!n.k) return null;
    const at = find(n.k, li, col) || find(n.k, 0, 0);
    if (at) { li = at.L; col = at.x + at.len; }
    return at;
  });
}
const prefixed = (t, p) => p ? t.split('\n').map(l => p + l).join('\n') : t;
const fill = (tpl, v) => String(tpl || '').replace(/\{(\w+)\}/g, (m, k) => (v[k] != null ? v[k] : m));
/* one section → its text; footnotes for «end» mode are pushed into endNotes */
function formatSection(sec, rec, lang, o, endNotes) {
  const parts = [];
  const head = o.headTpl ? fill(o.headTpl, { title: sec.full, leaf: sec.leaf, n: sec.i + 1 }) : '';
  if (head) parts.push(head);
  if (!rec) { parts.push('[تعذّر جلب هذا القسم]'); return parts.join('\n'); }
  const lines = cleanStr(rec.b || '', lang, o).split('\n');
  const notes = o.footMode === 'none' && o.keepMarks ? [] : splitNotes(cleanStr(rec.f || '', lang, o));
  const at = locateNotes(lines, notes);
  if (!o.keepMarks) {                               // remove exactly the marks that were matched to a note, right to left
    const byLine = {};
    at.forEach(a => { if (a) (byLine[a.L] = byLine[a.L] || []).push(a); });
    for (const L in byLine) byLine[L].sort((p, q) => q.x - p.x).forEach(a => {
      const left = lines[L].slice(0, a.x).replace(/ +$/, ''), right = lines[L].slice(a.x + a.len).replace(/^ +/, '');
      lines[L] = left + (left && right && !/^[.,،:;؛)\]]/.test(right) ? ' ' : '') + right;
    });
  }
  if (o.footMode === 'inline' && notes.length) {
    const after = lines.map(() => []), left = [];
    notes.forEach((n, k) => (at[k] ? after[at[k].L] : left).push(n));
    const out = [];
    lines.forEach((l, i) => { out.push(l); after[i].forEach(n => out.push(prefixed(n.t, o.notePrefix))); });
    left.forEach(n => out.push(prefixed(n.t, o.notePrefix)));
    parts.push(out.join('\n').trim());
  } else {
    const body = lines.join('\n').trim();
    if (body) parts.push(body);
    if (notes.length && o.footMode === 'section') { if (o.footSep) parts.push(o.footSep); parts.push(notes.map(n => n.t).join('\n')); }
    if (notes.length && o.footMode === 'end' && endNotes) endNotes.push(`(${sec.full})\n` + notes.map(n => n.t).join('\n'));
  }
  return parts.join('\n');
}
const sepOf = o => o.blankLine ? '\n\n' : '\n';
function buildText(job, idxs, recs, o, notesTitle) {
  const P = prep(job.book), endNotes = [];
  let empty = 0;
  const out = idxs.map(i => {
    const s = P.secs[i], rec = recs.get(secKey(job.book.lang, job.book.id, s.sid));
    if (!rec || (!rec.b && !rec.f)) empty++;
    return formatSection(s, rec, job.book.lang, o, endNotes);
  });
  let text = out.join(sepOf(o));
  if (endNotes.length) text += `${sepOf(o)}===== ${notesTitle || 'الحواشي'} =====\n` + endNotes.join(sepOf(o));
  return { text, empty };
}
const safeName = s => (s || 'book').replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ').replace(/\s+/g, ' ').trim().replace(/[. ]+$/, '').slice(0, 150) || 'book';
const capName = (s, n) => safeName(String(s || '').slice(0, n)).replace(/[\s.\-–—،,]+$/, '') || 'book';
function scopeText(spec, o) {
  if (spec.scope !== 'subjects') return '';
  const n = spec.subjects.length;
  if (!n || o.subjSplit === 'perSubject') return '';
  return n === 1 ? ' - ' + spec.subjects[0].label.slice(0, 90) : ` - ${n} مواضيع`;
}
function scopeDesc(spec, nSecs) {
  if (spec.scope !== 'subjects') return 'الكتاب كاملاً' + (nSecs ? ` (${secsTxt(nSecs)})` : '');
  const L = spec.subjects;
  return L.length === 1 ? `«${L[0].label}»` : `${L.length} مواضيع من الفهرس`;
}
const baseNameFor = (book, spec, o) => safeName(fill(o.nameTpl, { title: book.title || '', author: AUTHOR[book.lang] || '', id: book.id, lang: LANG_NAME[book.lang] || book.lang, scope: scopeText(spec, o) }));
const secsTxt = n => n === 1 ? 'قسم واحد' : n === 2 ? 'قسمان' : n <= 10 ? `${n} أقسام` : `${n} قسماً`;
const subjTxt = n => n === 1 ? 'موضوع واحد' : n === 2 ? 'موضوعان' : n <= 10 ? `${n} مواضيع` : `${n} موضوعاً`;
const qTxt = n => n === 1 ? 'سؤال واحد' : n === 2 ? 'سؤالان' : n <= 10 ? `${n} أسئلة` : `${n} سؤالاً`;
const babTxt = n => n === 1 ? 'باب واحد' : n === 2 ? 'بابان' : n <= 10 ? `${n} أبواب` : `${n} باباً`;
const times = n => n === 2 ? 'مرتين' : n <= 10 ? `${n} مرات` : `${n} مرة`;

/* volumes of one work (منهاج الصالحين ـ الجزء الأول / الثاني …, توضیح المسائل جامع جلد (1) …) are kept together */
const ORD = { 'الأول': 1, 'الاول': 1, 'الأوّل': 1, 'الثاني': 2, 'الثالث': 3, 'الرابع': 4, 'الخامس': 5, 'السادس': 6, 'السابع': 7, 'الثامن': 8, 'التاسع': 9, 'العاشر': 10 };
const VOL_RES = [
  /\s*[ـ\-–]?\s*الجزء\s+(الأوّل|الأول|الاول|الثاني|الثالث|الرابع|الخامس|السادس|السابع|الثامن|التاسع|العاشر|\d+)/,
  /\s*جلد\s*\(?\s*([\d۰-۹]+)\s*\)?/,
  /[,،]?\s*(\d+)\s*-?\s*(?:ci|cü|cı|cu|nci|inci|ıncı|üncü)?\s*(?:cild|cilt)\b/i,
  /[,،:\-–]?\s*\b(?:vol\.?|volume|tome)\s*(\d+)/i,
];
const toNum = s => ORD[s] || +String(s).replace(/[۰-۹]/g, d => '۰۱۲۳۴۵۶۷۸۹'.indexOf(d)) || 0;
function seriesOf(t) {
  for (const re of VOL_RES) {
    const m = t.match(re);
    if (m) { const name = oneLine(t.replace(re, ' ')).replace(/\s+\)/g, ')').replace(/\(\s+/g, '('); return { key: norm(name).replace(/[\s()\-ـ.،,]+/g, ''), name, vol: toNum(m[1]) }; }
  }
  return null;
}
const NORM = { 'أ': 'ا', 'إ': 'ا', 'آ': 'ا', 'ٱ': 'ا', 'ى': 'ي', 'ی': 'ي', 'ئ': 'ي', 'ؤ': 'و', 'ة': 'ه', 'ک': 'ك', 'ـ': '' };
const norm = s => (s || '').replace(TASHKEEL, '').replace(/[\u200C\u200D\u200E\u200F]/g, '').replace(/[أإآٱىیئؤةکـ]/g, c => NORM[c]).toLowerCase();

/* ───────── state ───────── */
const state = {
  book: null, sel: new Set(), subjects: [], tocLast: null, preview: null, dirHandle: null, log: [],
  queue: [], history: [], runner: false, paused: false, cancelJid: null, current: null, stopAll: false,
};
const curSpec = () => ({ scope: S.scope === 'subjects' ? 'subjects' : 'all', subjects: (state.subjects || []).map(x => ({ a: x.a, z: x.z, label: x.label })) });

/* ───────── UI ───────── */
const ICON = `<svg viewBox="0 0 128 128" aria-hidden="true"><rect x="2" y="2" width="124" height="124" rx="26" fill="#2c3e4e" stroke="#1a2531" stroke-width="4"/><rect x="18" y="20" width="84" height="80" rx="5" fill="#5dc1d0" stroke="#017d90" stroke-width="5"/><rect x="27" y="30" width="29" height="46" fill="#eef3f6"/><rect x="64" y="30" width="29" height="46" fill="#eef3f6"/><g fill="#557a80"><rect x="31" y="36" width="21" height="5"/><rect x="31" y="46" width="21" height="5"/><rect x="31" y="56" width="21" height="5"/><rect x="31" y="66" width="21" height="5"/><rect x="68" y="36" width="21" height="5"/><rect x="68" y="46" width="21" height="5"/><rect x="68" y="56" width="21" height="5"/><rect x="68" y="66" width="21" height="5"/><path d="M27 82h29v9H27zM64 82h29v9H64z"/></g><circle cx="96" cy="96" r="27" fill="#ff6c13" stroke="#2c3e4e" stroke-width="6"/><path d="M96 79v24M86 94l10 10 10-10" fill="none" stroke="#fff" stroke-width="6" stroke-linecap="round" stroke-linejoin="round"/><path d="M84 111h24" stroke="#fff" stroke-width="5" stroke-linecap="round"/></svg>`;
const host = document.createElement('div');
host.id = 'sistani-tool-host';
host.style.cssText = 'all:initial;position:fixed;inset:0 0 0 auto;z-index:2147483647;';
document.documentElement.appendChild(host);

/* ───────── theme: the panel takes the colours of the site it runs on, and follows its light/dark mode ───────── */
const THEME_SITE = 'sistani';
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
  rafed: {
    dark: derive({ chrome: '#1f2937', chromeFg: '#f3f4f6', accent: '#2f8cff', onAccent: '#ffffff', link: '#6aa8ff', lbl: '#c9a86a', bg: '#111827', card: '#1e2533', ink: '#f3f4f6', muted: '#9ca3af', secHead: '#273142', secHeadFg: '#e9cf9a', sumFg: '#cbd5e1' }),
    light: derive({ chrome: '#ffffff', chrome2: '#f1f3f6', chromeFg: '#1f2937', accent: '#007cff', onAccent: '#ffffff', link: '#1d6fd6', lbl: '#a8884f', bg: '#f3f4f6', card: '#ffffff', ink: '#111827', muted: '#6b7280', secHead: '#eef2f7', secHeadFg: '#1f2937', sumFg: '#4b5563' }) },
};
const siteIsDark = () => {
  const h = document.documentElement, b = document.body;
  if (h.classList.contains('dark') || (b && b.classList.contains('dark')) || h.getAttribute('data-theme') === 'dark') return true;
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

.toc button.gh{background:var(--grp);font-weight:700;border-bottom:1px solid var(--line)}
.toc button.gh:hover{background:var(--grpHi)}
.toc button.gh[aria-checked=true]{background:var(--grpSel)}
.toc button[aria-checked=mixed] .box{background:var(--accentHi);border-color:var(--link)}
.toc button[aria-checked=mixed] .box::after{content:"";position:absolute;left:2px;right:2px;top:5px;height:2px;background:var(--card)}
.toc .crumb{display:block;font:12px "Segoe UI",Tahoma,sans-serif;color:var(--muted)}
.toc.ltr button,.ltr .t{direction:ltr;text-align:left}
pre.preview.ltr{direction:ltr;font-family:"Segoe UI",Tahoma,Arial,sans-serif;font-size:14px}
.series{background:var(--ser);border-bottom:1px solid var(--line);padding:8px 12px;display:flex;gap:10px;align-items:center}
.series .t{flex:1;font:700 15px/1.4 "Noto Naskh Arabic","Traditional Arabic","Amiri",serif}
.res.member{padding-right:28px}
.chip.pdf{background:var(--errBg);color:var(--err)}
.langs{display:flex;flex-wrap:wrap;gap:4px;margin-top:8px}
.langs button{font:600 12.5px inherit;font-family:inherit;border:1px solid var(--lineS);background:var(--card);border-radius:2px;padding:3px 9px;cursor:pointer;color:var(--ink)}
.langs button[aria-pressed=true]{background:var(--accent);border-color:var(--link);color:var(--onAccent)}
.qtoc{max-height:420px}
.qcat{display:flex;align-items:stretch;border-bottom:1px solid var(--line)}
.qcat .gh{flex:1;border-bottom:0}
.toc .car{flex:none;width:32px;border:0;border-left:1px solid var(--line);background:var(--grpHi);cursor:pointer;color:var(--ink);font-size:13px;padding:0;justify-content:center}
.toc button.gs{background:var(--grp2);font:600 13.5px "Segoe UI",Tahoma,sans-serif;color:var(--ink)}
.qrow{display:flex;align-items:center;border-bottom:1px solid var(--zebra)}
.qrow>button{flex:1;border-bottom:0}
.qrow select.mv{flex:none;max-width:160px;font-size:12px;padding:2px 4px;margin:0 4px}
`;

root.innerHTML = `<style>${CSS}</style>
<button class="pill" hidden id="pill">${ICON}<span>${APP}</span></button>
<div class="fq" id="panel" role="dialog" aria-label="${APP}">
 <header>${ICON}
  <div class="brand">${APP}<small>الإصدار ${VERSION}${EXT ? ' — إضافة Chrome' : ''}</small></div>
  <button class="icon" id="min" title="تصغير" aria-label="تصغير">–</button>
  <button class="icon" id="close" title="إغلاق" aria-label="إغلاق">×</button>
 </header>
 <div class="strip"></div>
 <div class="sites" aria-label="المواقع المدعومة"><span class="sl">المواقع المدعومة:</span><a href="https://ar.lib.eshia.ir/" target="_blank" class="" title="افتح مكتبة الفقاهة">مكتبة الفقاهة</a><a href="https://www.sistani.org/arabic/book/fatwa/" target="_blank" class="cur" aria-current="page" title="أنت هنا">● موقع السيد السيستاني</a><a href="https://ablibrary.net/" target="_blank" class="" title="افتح مكتبة أهل البيت">مكتبة أهل البيت</a><a href="https://books.rafed.net/" target="_blank" class="" title="افتح مكتبة رافد">مكتبة رافد</a><a href="https://shamela.ws/" target="_blank" class="" title="افتح المكتبة الشاملة">المكتبة الشاملة</a></div>
 <nav role="tablist">
  <button role="tab" data-tab="ex" aria-selected="true">الاستخراج</button>
  <button role="tab" data-tab="cat" aria-selected="false">فهرس الكتب</button>
  <button role="tab" data-tab="qa" aria-selected="false">الاستفتاءات</button>
  <button role="tab" data-tab="q" aria-selected="false">قائمة الانتظار<span class="count" id="qCount"></span></button>
  <button role="tab" data-tab="log" aria-selected="false">السجل</button>
 </nav>
 <main>
  <div data-pane="ex">
   <section><h3>الكتاب</h3><div class="in">
    <div class="row"><input id="ref" class="grow" placeholder="رابط الكتاب أو أي قسم منه، أو رقمه مثل 23720" dir="ltr" style="text-align:right">
     <button class="btn primary" id="load">تحميل</button></div>
    <div class="row" style="margin-top:6px"><button class="btn small" id="useCur">الكتاب المفتوح في هذه الصفحة</button></div>
    <div id="bookBox"><div class="empty">اكتب رابط الكتاب أو رقمه، أو اختره من «فهرس الكتب».</div></div>
    <div class="msg" id="msg"></div>
   </div></section>

   <section><h3>ما الذي يُستخرج</h3><div class="in">
    <label><input type="radio" name="scope" data-k="scope" value="all"> الكتاب كاملاً</label>
    <label><input type="radio" name="scope" data-k="scope" value="subjects"> مواضيع أختارها من فهرس الكتاب</label>
    <div class="sub" id="subjSub"><p class="hint" id="subjHint">علّم المواضيع في قسم «فهرس الكتاب» أدناه.</p></div>
   </div></section>

   <section id="tocSec"><h3>فهرس الكتاب</h3><div class="in">
    <div class="row"><input id="tq" class="grow" placeholder="ابحث في عناوين الكتاب"></div>
    <div class="row" style="margin-top:6px"><button class="btn small" id="tAll">تحديد كل الظاهر</button><button class="btn small" id="tNone">إلغاء الظاهر</button><span class="hint" id="tocCount"></span></div>
    <div id="tocBox"><div class="empty">اختر كتاباً ليظهر فهرسه هنا.</div></div>
    <p class="hint">اضغط عنواناً لتعليمه، أو اضغط واسحب فوق العناوين لتعليم كثير منها. العنوان الرئيسي (بالخط العريض) يعلّم كل ما تحته. الضغط مع Shift يعلّم كل ما بين آخر عنوان ضغطته وهذا العنوان. الأقسام المتتالية المعلَّمة تُعامَل موضوعاً واحداً.</p>
    <div class="tocsel" id="tocSel"></div>
   </div></section>

   <section class="fold" data-fold="save"><h3 class="foldh" role="button" tabindex="0"><span class="ft">اسم الملف ومكان الحفظ</span><span class="sum" id="sum-save"></span><span class="chev">▾</span></h3><div class="in">
    <div class="row"><input data-k="nameTpl" class="grow"></div>
    <p class="hint">الرموز: {title} العنوان، {author} المؤلف، {lang} اللغة، {id} رقم الكتاب، {scope} النطاق المختار.</p>
    <div id="splitAll">
     <label><input type="radio" name="split" data-k="split" value="single"> ملف واحد للكتاب</label>
     <label><input type="radio" name="split" data-k="split" value="perGroup"> ملف لكل موضوع رئيسي من فهرس الكتاب</label>
     <label><input type="radio" name="split" data-k="split" value="perSection"> ملف لكل قسم (صفحة من صفحات الموقع)</label>
    </div>
    <div id="splitSubj">
     <label><input type="radio" name="subjSplit" data-k="subjSplit" value="single"> ملف واحد يجمع المواضيع، كلٌّ تحت عنوانه</label>
     <label><input type="radio" name="subjSplit" data-k="subjSplit" value="perSubject"> ملف مستقل لكل موضوع</label>
    </div>
    <div><span class="lbl">سيُحفظ باسم :</span> <span class="fname" id="fnamePrev">—</span></div>
    <div style="margin-top:10px">
     <label><input type="radio" name="dest" data-k="dest" value="download"> مجلد التنزيلات في المتصفح</label>
     <label id="destFolderL"><input type="radio" name="dest" data-k="dest" value="folder"> مجلد أختاره على جهازي</label>
     <div class="sub" id="folderSub">
      <div class="row"><button class="btn small" id="pickDir">اختيار المجلد…</button><span id="dirName" class="hint">لم يُختر مجلد بعد</span></div>
     </div>
     <label id="subL"><input type="checkbox" data-k="subfolder"> إنشاء مجلد فرعي باسم الكتاب</label>
     <label id="serL"><input type="checkbox" data-k="seriesFolder"> أجزاء الكتاب الواحد (مثل منهاج الصالحين ١–٣) في مجلد واحد باسمه</label>
     <p class="hint" id="noFsHint" hidden>اختيار المجلد متاح في Chrome و Edge فقط. في هذا المتصفح تُحفظ الملفات في مجلد التنزيلات.</p>
    </div>
   </div></section>

   <section class="fold" data-fold="fmt"><h3 class="foldh" role="button" tabindex="0"><span class="ft">تنسيق النص</span><span class="sum" id="sum-fmt"></span><span class="chev">▾</span></h3><div class="in">
    <div class="row">عنوان كل قسم <input data-k="headTpl" class="grow"></div>
    <p class="hint">الرموز: {title} العنوان كاملاً بمكانه في الكتاب، {leaf} العنوان وحده، {n} رقم القسم. اتركه فارغاً لعدم كتابة العناوين.</p>
    <div class="row" style="margin:6px 0">الحواشي
     <select data-k="footMode"><option value="section">في آخر كل قسم</option><option value="inline">بعد الفقرة التي فيها رقمها</option><option value="end">مجموعة في آخر الملف</option><option value="none">بدون حواشٍ</option></select></div>
    <div class="sub" id="sepSub"><div class="row">الفاصل قبل الحواشي <input data-k="footSep" style="width:120px"></div></div>
    <div class="sub" id="prefSub"><div class="row">بادئة سطر الحاشية <input data-k="notePrefix" style="width:80px" dir="ltr"></div>
     <p class="hint">مفيد في «التعليقة على العروة الوثقى»: كل تعليقة تأتي تحت المسألة التي عُلّق عليها.</p></div>
    <div class="grid2">
     <label><input type="checkbox" data-k="keepMarks"> إبقاء أرقام الحواشي في المتن</label>
     <label><input type="checkbox" data-k="cleanInvis"> تنظيف المحارف الخفية</label>
     <label><input type="checkbox" data-k="stripTashkeel"> حذف التشكيل</label>
     <label><input type="checkbox" data-k="imgAlt"> نص بديل للصور [صورة: …]</label>
     <label><input type="checkbox" data-k="header"> معلومات الكتاب في أول الملف</label>
     <label><input type="checkbox" data-k="blankLine"> سطر فارغ بين الأقسام</label>
     <label><input type="checkbox" data-k="bom"> ترميز UTF-8 مع BOM</label>
     <label>نهاية السطر <select data-k="eol"><option value="lf">LF</option><option value="crlf">CRLF (ويندوز)</option></select></label>
    </div>
    <p class="hint">تنظيف المحارف الخفية: يحذف علامات الاتجاه (RLM/LRM) دائماً، ويحذف نصف الفاصلة (ZWNJ) من النص العربي فقط، ويصلح نصف الفاصلة في النص الفارسي والأردي.</p>
   </div></section>

   <section><h3>معاينة قسم</h3><div class="in">
    <pre class="preview" id="preview">سيظهر هنا قسم من الكتاب بالتنسيق الذي اخترته.</pre>
   </div></section>

   <section class="fold" data-fold="net"><h3 class="foldh" role="button" tabindex="0"><span class="ft">الشبكة والذاكرة</span><span class="sum" id="sum-net"></span><span class="chev">▾</span></h3><div class="in">
    <div class="grid2">
     <label>طلبات متزامنة <input type="number" data-k="workers" min="1" max="8"></label>
     <label>مهلة بين الطلبات (ms) <input type="number" data-k="delayMs" min="0" step="50"></label>
     <label>محاولات عند الفشل <input type="number" data-k="retries" min="1" max="10"></label>
    </div>
    <p class="hint">كل قسم يُجلب يُحفظ في ذاكرة المتصفح، فإذا انقطع العمل يكمل من حيث توقف ولا يعيد ما جُلب.</p>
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
   <section><h3>الكتب الفتوائية في الموقع</h3><div class="in">
    <div class="langs" id="langs"></div>
    <div class="row" style="margin-top:8px"><input id="q" class="grow" placeholder="ابحث في العناوين أو بالرقم"></div>
    <div class="stat" id="catStat"></div>
    <div class="row" style="margin-top:6px"><button class="btn small" id="catAll">أضف كل الظاهر إلى قائمة الانتظار</button><button class="btn small" id="catRefresh">تحديث القائمة من الموقع</button></div>
   </div>
   <div class="results" id="results"></div>
   </section>
   <p class="hint" style="color:var(--mist)">«المؤلفات والتقريرات» في الموقع قائمة عناوين فقط بلا نصوص، فلا يمكن استخراجها. والكتب المعلَّمة «PDF فقط» ليس لها نص في الموقع.</p>
  </div>

  <div data-pane="qa" hidden>
   <section><h3>الاستفتاءات مصنّفة على أبواب منهاج الصالحين</h3><div class="in">
    <div class="langs" id="qaLangs"></div>
    <div class="stat" id="qaStat"></div>
    <div class="row" style="margin-top:8px"><button class="btn primary" id="qaStartAll">استخراج كل الاستفتاءات</button><span class="hint">كل المواضيع في كل الأبواب، بطريقة الحفظ المختارة أدناه.</span></div>
    <div class="row" style="margin-top:8px"><input id="qaQ" class="grow" placeholder="ابحث في عناوين المواضيع"></div>
    <div class="row" style="margin-top:6px"><button class="btn small" id="qaAll">تحديد الكل</button><button class="btn small" id="qaNone">إلغاء التحديد</button><button class="btn small" id="qaExpand">توسيع الكل</button><button class="btn small" id="qaCollapse">طيّ الكل</button></div>
    <div id="qaTree"></div>
    <div class="msg" id="qaSelInfo"></div>
    <div class="row" style="margin-top:6px"><label style="margin:0"><input type="checkbox" id="qaEdit"> نقل المواضيع بين الأبواب يدوياً</label><button class="btn small" id="qaResetMv" hidden>إلغاء كل النقل اليدوي</button></div>
    <p class="hint">الموقع يعرض المواضيع مرتّبة على حروف الهجاء. هنا تُوزَّع على أبواب «منهاج الصالحين» وبترتيبه (الاجتهاد والتقليد، المحرّمات والآداب، الطهارة، الصلاة … المعاملات … النكاح والطلاق … الأطعمة)، مع باب للحج وباب للقضاء والحدود والديات، وما لا يدخل في شيء منها في «مسائل أخرى». وداخل كل باب أقسامه، والمواضيع المكرّرة بالعنوان نفسه تُجمع. اضغط ◂ لفتح الباب، واضغط اسم الباب أو القسم أو الموضوع لتحديده. «تحديد الكل» مع البحث يحدد نتائج البحث فقط.</p>
   </div></section>
   <section><h3>طريقة الحفظ</h3><div class="in">
    <label><input type="radio" name="qaSplit" data-k="qaSplit" value="perCat"> ملف لكل باب، وأقسامه ومواضيعه عناوين داخله</label>
    <label><input type="radio" name="qaSplit" data-k="qaSplit" value="perTopic"> مجلد لكل باب، وملف لكل موضوع</label>
    <label><input type="radio" name="qaSplit" data-k="qaSplit" value="single"> ملف واحد لكل ما حدّدته</label>
    <div class="grid2" style="margin-top:6px">
     <label><input type="checkbox" data-k="qaNumber"> ترقيم الأسئلة داخل كل موضوع</label>
     <label><input type="checkbox" data-k="qaIds"> رقم السؤال في الموقع [sistani.org/…]</label>
     <label><input type="checkbox" data-k="qaDedupe"> السؤال المكرّر في موضوعين يُكتب مرة ويُحال إليه</label>
     <label><input type="checkbox" data-k="qaJsonl"> ملف بيانات JSONL أيضاً (للبحث والفهرسة)</label>
    </div>
    <p class="hint">يُستعمل «تنسيق النص» و«مكان الحفظ» من تبويب الاستخراج. الملفات تُحفظ في مجلد «الاستفتاءات (اللغة)». «استخرج المحدّد» يستعمل ما جُلب سابقاً ولا يعيد جلب موضوع إلا إذا تغيّر عدد أسئلته في الفهرس؛ أما «استخراج كل الاستفتاءات» فيجلب كل موضوع من الموقع من جديد.</p>
    <div class="row" style="margin-top:6px"><button class="btn primary" id="qaStart">استخرج المحدّد</button><button class="btn small" id="qaRefresh">تحديث الفهرس من الموقع</button></div>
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
const fnd = n => String(n).replace(/^([\s\S]*?)(\.txt)$/, '\u2068$1\u2069\u2068$2\u2069');

function log(m, cls) {
  const t = new Date().toLocaleTimeString('en-GB');
  state.log.push({ t, msg: m });
  if (state.log.length > 3000) state.log.splice(0, 1000);
  const el = $('#log'); const line = document.createElement('div');
  if (cls) line.className = cls;
  line.textContent = `${t}  ${m}`;
  el.appendChild(line);
  if (el.childNodes.length > 3000) el.removeChild(el.firstChild);
}
const status = (html, pct) => { $('#status').innerHTML = html; if (pct != null) $('#barFill').style.width = Math.max(0, Math.min(100, pct)) + '%'; };
const msg = html => { $('#msg').innerHTML = html; };
let toastTimer;
function toast(html, kind = 'info', action = null, ms = 7000) {
  const t = $('#toast');
  t.className = 'toast ' + kind; $('#toastTx').innerHTML = html;
  const a = $('#toastAct');
  if (action) { a.hidden = false; a.textContent = action.label; a.onclick = () => { action.fn(); }; } else a.hidden = true;
  t.hidden = false; t.style.animation = 'none'; void t.offsetWidth; t.style.animation = '';
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { t.hidden = true; }, ms);
}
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

$$('nav button').forEach(b => b.addEventListener('click', () => {
  $$('nav button').forEach(x => x.setAttribute('aria-selected', x === b));
  $$('[data-pane]').forEach(p => { p.hidden = p.dataset.pane !== b.dataset.tab; });
  if (b.dataset.tab === 'cat') openCatalog();
  if (b.dataset.tab === 'qa') openQa();
}));
const showTab = name => root.querySelector(`nav button[data-tab="${name}"]`).click();

window.__sistaniTool = {
  version: VERSION,
  toggle() { if (host.style.display === 'none') { host.style.display = ''; $('#panel').hidden = false; $('#pill').hidden = true; } else host.style.display = 'none'; },
  destroy() { host.remove(); },
};
$('#min').onclick = () => { $('#panel').hidden = true; $('#pill').hidden = false; };
$('#pill').onclick = () => { $('#panel').hidden = false; $('#pill').hidden = true; };
$('#close').onclick = async () => {
  if (state.runner) {
    if (!(await ask('هناك عملية جارية. إغلاق الأداة يوقفها، ويبقى ما جُلب محفوظاً. هل تريد الإغلاق؟', 'إغلاق'))) return;
    state.cancelJid = state.current && state.current.jid; state.stopAll = true;
  }
  host.remove(); delete window.__sistaniTool;
};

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
function applyFolds() { $$('section.fold').forEach(sec => sec.classList.toggle('closed', !(S.folds && S.folds[sec.dataset.fold]))); }
$$('section.fold>h3').forEach(h => {
  const t = () => { const k = h.parentNode.dataset.fold; S.folds = Object.assign({}, S.folds, { [k]: !(S.folds && S.folds[k]) }); saveSettings(); applyFolds(); };
  h.addEventListener('click', t);
  h.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); t(); } });
});
const SPLIT_TXT = { single: 'ملف واحد', perGroup: 'ملف لكل موضوع رئيسي', perSection: 'ملف لكل قسم' };
function updateSums() {
  const where = S.dest === 'folder' ? `المجلد «${state.dirHandle ? state.dirHandle.name : 'لم يُختر'}»` : 'التنزيلات';
  const split = S.scope === 'subjects' ? (S.subjSplit === 'perSubject' ? 'ملف لكل موضوع' : 'ملف واحد') : SPLIT_TXT[S.split];
  $('#sum-save').textContent = `${where}${(S.dest === 'folder' || EXT) && S.subfolder ? ' / مجلد فرعي' : ''}، ${split}`;
  const fm = { section: 'الحواشي آخر كل قسم', inline: 'الحواشي بعد فقراتها', end: 'الحواشي آخر الملف', none: 'بلا حواشٍ' }[S.footMode];
  $('#sum-fmt').textContent = [S.headTpl ? 'عناوين الأقسام' : 'بلا عناوين', fm, S.stripTashkeel ? 'بلا تشكيل' : ''].filter(Boolean).join('، ');
  $('#sum-net').textContent = `${S.workers} طلبات متزامنة، مهلة ${S.delayMs}ms`;
}
/* folder path of a job: [series?, book?] */
function folderSegs(book, series, o, forced) {
  const segs = [];
  const ser = !!(series && o.seriesFolder);
  if (ser) segs.push(capName(series, 60));
  if (forced || (o.subfolder && !ser)) segs.push(capName(book.title, 60));   // one file per volume needs no folder of its own inside the series folder
  return segs;
}
function refreshUI() {
  $('#subjSub').hidden = S.scope !== 'subjects';
  $('#splitAll').hidden = S.scope === 'subjects';
  $('#splitSubj').hidden = S.scope !== 'subjects';
  $('#sepSub').hidden = S.footMode !== 'section';
  $('#prefSub').hidden = S.footMode !== 'inline';
  const fsOK = 'showDirectoryPicker' in window;
  $('#noFsHint').hidden = fsOK;
  $('#destFolderL').style.display = fsOK ? '' : 'none';
  if (!fsOK && S.dest === 'folder') S.dest = 'download';
  $('#folderSub').hidden = S.dest !== 'folder';
  $('#subL').style.display = $('#serL').style.display = S.dest === 'folder' || EXT ? '' : 'none';
  const b = state.book;
  if (b) {
    const spec = curSpec(), base = capName(baseNameFor(b, spec, S), 100), P = prep(b);
    const forced = spec.scope === 'all' && S.split !== 'single';
    let names;
    if (spec.scope === 'subjects' && S.subjSplit === 'perSubject' && state.subjects.length) names = [capName(`${base} - 01 ${state.subjects[0].label}`, 110) + '.txt', '…'];
    else if (spec.scope === 'all' && S.split === 'perGroup') names = [capName(`001 - ${P.groups[0] ? P.groups[0].label : ''}`, 90) + '.txt', '…'];
    else if (spec.scope === 'all' && S.split === 'perSection') names = [capName(`001 - ${P.secs[0] ? P.secs[0].full : ''}`, 90) + '.txt', '…'];
    else names = [base + '.txt'];
    const segs = (S.dest === 'folder' || EXT) ? folderSegs(b, b.series, S, forced) : [];
    $('#fnamePrev').textContent = segs.map(s => s + ' / ').join('') + names.map(fnd).join('  ');
  } else $('#fnamePrev').textContent = '—';
  updateSums(); renderPreview(); updateControls();
}
function renderPreview() {
  const p = state.preview, el = $('#preview');
  if (!p || !state.book) return;
  const P = prep(state.book), sec = P.secs[p.i]; if (!sec) return;
  const endNotes = [];
  let txt = formatSection(sec, p.rec, state.book.lang, S, endNotes);
  if (endNotes.length) txt += `\n\n… (في آخر الملف)\n` + endNotes.join('\n');
  el.textContent = txt;
  el.classList.toggle('ltr', !RTL.has(state.book.lang));
}

/* ───────── book loading ───────── */
async function getSection(lang, id, sid) {
  const k = secKey(lang, id, sid);
  const c = await IDB.get('secs', k); if (c) return c;
  const html = await getHTML(secPath(lang, id, sid));
  const r = html && parseSection(html);
  if (r) await IDB.set('secs', k, r);
  return r;
}
async function setPreview(i) {
  const b = state.book; if (!b) return;
  const P = prep(b), sec = P.secs[i]; if (!sec) return;
  state.preview = { i, rec: null };
  try {
    let rec = await getSection(b.lang, b.id, sec.sid);
    let k = i;                                   // skip heading-only sections at the start of the book
    while (rec && !rec.b && !rec.f && k < i + 3 && P.secs[k + 1] && i === 0) { k++; rec = await getSection(b.lang, b.id, P.secs[k].sid); }
    if (state.book !== b) return;
    state.preview = { i: k, rec };
    renderPreview();
  } catch (e) {}
}
async function loadBook(ref) {
  const r = parseRef(ref);
  if (!r) { msg('<b>الرابط غير مفهوم.</b> مثال صحيح: https://www.sistani.org/arabic/book/23720/ أو arabic/23720'); return; }
  msg(`جارٍ فتح الكتاب رقم ${r.id} (${esc(LANG_NAME[r.lang])}) …`);
  try {
    const t = await loadTocFor(r.lang, r.id);
    if (!t.secs.length) {
      msg(`<b>«${esc(t.title || r.id)}» ليس له نص في الموقع</b>${t.pdf ? ` — متاح بصيغة <a href="${esc(t.pdf)}" target="_blank">PDF</a> فقط` : ''}.`);
      return;
    }
    try { await loadCatalog(r.lang); } catch (e) {}
    const cat = catFind(r.lang, r.id);
    state.book = { lang: r.lang, id: r.id, title: t.title || (cat && cat.t) || ('كتاب ' + r.id), pdf: t.pdf, secs: t.secs, series: cat && cat.series ? cat.series.name : null };
    state.sel = new Set(); state.subjects = []; state.tocLast = null; $('#tq').value = ''; $('#tocSel').innerHTML = '';
    if (S.scope === 'subjects') { S.scope = 'all'; saveSettings(); bindSettings(); }
    renderBook(); renderToc(false); subjectsChanged();
    const at = r.sid ? prep(state.book).secs.findIndex(s => s.sid === r.sid) : -1;
    await setPreview(at >= 0 ? at : 0);
    log(`فُتح الكتاب: ${state.book.title} (${LANG_NAME[r.lang]}، رقم ${r.id}، ${secsTxt(t.secs.length)})`, 's');
    msg('');
    updateCacheInfo();
  } catch (e) { msg('<b>تعذّر فتح الكتاب:</b> ' + esc(e.message)); log('تعذّر فتح الكتاب: ' + e.message, 'e'); }
}
function renderBook() {
  const b = state.book; if (!b) return;
  const hist = state.history.filter(h => h.key === bkey(b.lang, b.id));
  const last = hist[0];
  const note = last ? `<div class="done-note">✓ استُخرج من قبل${hist.length > 1 ? ` (${times(hist.length)})` : ''}، آخرها ${esc(last.date)}: ${esc(last.desc)}.
     <button class="linkish" data-hist="${esc(last.hid)}">عرض في السجل</button></div>` : '';
  const P = prep(b);
  $('#bookBox').innerHTML = `<div class="book"><div><span class="lbl">اسم الكتاب :</span></div><div class="t"${RTL.has(b.lang) ? '' : ' dir="ltr" style="text-align:left"'}>${esc(b.title)}</div>
   <div><span class="lbl">المؤلف :</span> <span class="a">${esc(AUTHOR[b.lang])}</span></div>
   <div class="m">${esc(LANG_NAME[b.lang])}، رقم الكتاب ${b.id}، ${secsTxt(P.secs.length)}، ${subjTxt(P.groups.length)} في المستوى الأعلى من الفهرس.${b.series ? ` من سلسلة «${esc(b.series)}».` : ''}
    <a href="${tocPath(b.lang, b.id)}" target="_blank">فتح في الموقع</a>${b.pdf ? ` · <a href="${esc(b.pdf)}" target="_blank">PDF</a>` : ''}</div>${note}</div>`;
  refreshUI();
}
$('#load').onclick = () => loadBook($('#ref').value);
$('#ref').addEventListener('keydown', e => { if (e.key === 'Enter') loadBook($('#ref').value); });
$('#useCur').onclick = () => {
  if (!parseRef(location.href)) { toast('هذه الصفحة ليست صفحة كتاب. اختر كتاباً من «فهرس الكتب».', 'info'); showTab('cat'); return; }
  $('#ref').value = location.href; loadBook(location.href);
};
$('#bookBox').addEventListener('click', e => { const h = e.target.closest('[data-hist]'); if (h) showHist(h.dataset.hist); });

/* ───────── book index tree ───────── */
let tocRows = [];             // section indices on screen, in order
function rowHtml(i, text, ind, crumb) {
  return `<button role="checkbox" data-i="${i}" aria-checked="${state.sel.has(i)}" style="padding-right:${10 + ind * 16}px"><span class="box"></span><span class="t">${crumb ? `<span class="crumb">${esc(crumb)}</span>` : ''}${esc(text)}</span><span class="pg">${i + 1}</span></button>`;
}
const groupState = g => { let n = 0; for (let i = g.a; i <= g.z; i++) if (state.sel.has(i)) n++; return n === 0 ? 'false' : n === g.z - g.a + 1 ? 'true' : 'mixed'; };
function renderToc(keepScroll) {
  const b = state.book, box = $('#tocBox'); if (!b) return;
  const P = prep(b);
  const prev = box.querySelector('.toc'); const top = prev ? prev.scrollTop : 0;
  const words = norm($('#tq').value).split(/\s+/).filter(Boolean);
  tocRows = []; let html = '';
  if (!words.length) {
    P.groups.forEach((g, gi) => {
      if (g.head) html += `<button class="gh" role="checkbox" data-g="${gi}" aria-checked="${groupState(g)}"><span class="box"></span><span class="t">${esc(g.label)}</span><span class="pg">${g.z - g.a + 1}</span></button>`;
      for (let i = g.a; i <= g.z; i++) { tocRows.push(i); html += rowHtml(i, P.secs[i].disp, g.head ? P.secs[i].ind : 0); }
    });
    $('#tocCount').textContent = `${secsTxt(P.secs.length)}`;
  } else {
    P.secs.forEach(s => { if (words.every(w => norm(s.full).includes(w))) { tocRows.push(s.i); html += rowHtml(s.i, s.leaf, 0, s.path.join(' › ')); } });
    if (!tocRows.length) html = '<div class="empty" style="margin:8px">لا عناوين مطابقة.</div>';
    $('#tocCount').textContent = `${tocRows.length} نتيجة`;
  }
  box.innerHTML = `<div class="toc${RTL.has(b.lang) ? '' : ' ltr'}">${html}</div>`;
  if (keepScroll) box.querySelector('.toc').scrollTop = top;
}
function syncRows() {
  const P = state.book && prep(state.book); if (!P) return;
  $$('#tocBox [data-i]').forEach(r => r.setAttribute('aria-checked', state.sel.has(+r.dataset.i)));
  $$('#tocBox [data-g]').forEach(r => r.setAttribute('aria-checked', groupState(P.groups[+r.dataset.g])));
}
const setSel = (i, on) => on ? state.sel.add(i) : state.sel.delete(i);
function computeSubjects() {
  const P = prep(state.book), idx = Array.from(state.sel).sort((x, y) => x - y), out = [];
  for (let s0 = 0; s0 < idx.length;) {
    let e = s0; while (e + 1 < idx.length && idx[e + 1] === idx[e] + 1) e++;
    const a = idx[s0], z = idx[e];
    const g = P.groups.find(x => x.a === a && x.z === z && x.head);
    out.push({ a, z, label: g ? g.label : a === z ? P.secs[a].full : `${P.secs[a].full} إلى ${P.secs[z].full}` });
    s0 = e + 1;
  }
  return out;
}
function subjectsChanged() {
  if (!state.book) return;
  state.subjects = computeSubjects();
  if (state.subjects.length && S.scope !== 'subjects') { S.scope = 'subjects'; saveSettings(); bindSettings(); }
  const L = state.subjects, n = L.reduce((a, x) => a + x.z - x.a + 1, 0);
  $('#subjHint').textContent = L.length ? `المعلَّم: ${L.length === 1 ? 'موضوع واحد' : L.length + ' مواضيع'}، ${secsTxt(n)}.` : 'علّم المواضيع في قسم «فهرس الكتاب» أدناه.';
  $('#tocSel').innerHTML = L.length ? `<div><span class="lbl">المواضيع المختارة (${L.length}) :</span> <button class="linkish" id="tocClear">إلغاء الكل</button></div>` +
    L.map((x, k) => `<div class="subj"><button class="linkish" data-rm="${k}" title="إزالة" aria-label="إزالة">✕</button> ${esc(x.label)} <span class="hint">(${x.a === x.z ? 'القسم ' + (x.a + 1) : `الأقسام ${x.a + 1}-${x.z + 1}`})</span></div>`).join('') : '';
  refreshUI();
  if (L[0] && (!state.preview || state.preview.i < L[0].a || state.preview.i > L[0].z)) setPreview(L[0].a);
}
let drag = null;
$('#tocBox').addEventListener('pointerdown', e => {
  if (e.button !== 0 || !state.book) return;
  const g = e.target.closest('[data-g]');
  if (g) {
    e.preventDefault();
    const G = prep(state.book).groups[+g.dataset.g], on = groupState(G) !== 'true';
    for (let i = G.a; i <= G.z; i++) setSel(i, on);
    state.tocLast = { i: G.a }; syncRows(); subjectsChanged(); return;
  }
  const r = e.target.closest('[data-i]'); if (!r) return;
  e.preventDefault();
  const i = +r.dataset.i;
  if (e.shiftKey && state.tocLast) {
    const a = tocRows.indexOf(state.tocLast.i), z = tocRows.indexOf(i);
    if (a >= 0 && z >= 0) for (let k = Math.min(a, z); k <= Math.max(a, z); k++) setSel(tocRows[k], true); else setSel(i, true);
    state.tocLast = { i }; syncRows(); subjectsChanged(); return;
  }
  const on = !state.sel.has(i);
  setSel(i, on); drag = { on }; state.tocLast = { i }; syncRows();
});
$('#tocBox').addEventListener('pointerover', e => {
  if (!drag) return;
  const r = e.target.closest('[data-i]'); if (!r) return;
  setSel(+r.dataset.i, drag.on); state.tocLast = { i: +r.dataset.i }; syncRows();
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
  if (e.detail !== 0 || !state.book) return;
  const g = e.target.closest('[data-g]');
  if (g) { const G = prep(state.book).groups[+g.dataset.g], on = groupState(G) !== 'true'; for (let i = G.a; i <= G.z; i++) setSel(i, on); syncRows(); subjectsChanged(); return; }
  const r = e.target.closest('[data-i]'); if (!r) return;
  const i = +r.dataset.i; setSel(i, !state.sel.has(i)); state.tocLast = { i }; syncRows(); subjectsChanged();
});
$('#tAll').onclick = () => { tocRows.forEach(i => setSel(i, true)); syncRows(); subjectsChanged(); };
$('#tNone').onclick = () => { tocRows.forEach(i => setSel(i, false)); syncRows(); subjectsChanged(); };
$('#tocSel').addEventListener('click', async e => {
  if (e.target.id === 'tocClear') {
    if (!(await ask(`إلغاء اختيار المواضيع كلها (${state.subjects.length})؟`, 'إلغاء الكل'))) return;
    state.sel.clear(); syncRows(); subjectsChanged(); return;
  }
  const r = e.target.closest('[data-rm]'); if (!r) return;
  const x = state.subjects[+r.dataset.rm]; if (!x) return;
  for (let k = x.a; k <= x.z; k++) state.sel.delete(k);
  syncRows(); subjectsChanged();
});
let tqTimer;
$('#tq').addEventListener('input', () => { clearTimeout(tqTimer); tqTimer = setTimeout(() => renderToc(false), 150); });

/* folder */
async function restoreDir() {
  try { const h = await IDB.get('kv', 'dirHandle'); if (h) { state.dirHandle = h; $('#dirName').textContent = 'المجلد: ' + h.name; } } catch (e) {}
}
$('#pickDir').onclick = async () => {
  try {
    const h = await window.showDirectoryPicker({ id: 'sistani', mode: 'readwrite' });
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
  $('#cacheInfo').textContent = `محفوظ لهذا الكتاب: ${secsTxt(await IDB.countPrefix('secs', `${state.book.lang}|${state.book.id}|`))}`;
}
$('#clearBook').onclick = async () => {
  const b = state.book; if (!b) return;
  if (state.current && state.current.book.lang === b.lang && state.current.book.id === b.id) { toast('هذا الكتاب قيد الاستخراج الآن.', 'err'); return; }
  if (!(await ask(`ستُحذف الأقسام المحفوظة من «${b.title}» وفهرسه، وتُجلب من الموقع من جديد. لا يمكن التراجع. متابعة؟`, 'احذف المحفوظ'))) return;
  await IDB.delPrefix('secs', `${b.lang}|${b.id}|`); await IDB.del('kv', 'toc:' + bkey(b.lang, b.id)); delete TOCS[bkey(b.lang, b.id)];
  updateCacheInfo(); log('مُسح المحفوظ للكتاب ' + bkey(b.lang, b.id));
  await loadBook(`${b.lang}/${b.id}`);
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
  $('#pause').disabled = !state.runner; $('#stop').disabled = !state.runner;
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
   <div class="m">${esc(LANG_NAME[j.book.lang])}. ${esc(j.desc)}. ${j.total ? `${j.done} / ${j.total} ${j.unit || 'قسماً'}. ` : ''}${eta}${j.failed && j.failed.length ? `فشل ${secsTxt(j.failed.length)}. ` : ''}${when}${j.error ? esc(j.error) : ''}</div>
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
    : '<div class="empty" style="margin:10px">القائمة فارغة. اختر كتاباً واضغط «ابدأ الاستخراج»، أو أضف كتباً من «فهرس الكتب».</div>';
  updateControls();
}
function moveWaiting(j, dir) {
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
    q.splice(q.indexOf(j), 1); const at = q.findIndex(x => x.status === 'waiting'); q.splice(at < 0 ? q.length : at, 0, j);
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

/* a job carries a snapshot of the settings; a book added from the catalogue has no index yet (read when it starts) */
function makeJob(book, spec, series) {
  const o = JSON.parse(JSON.stringify(S));
  return {
    jid: Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
    book: { lang: book.lang, id: book.id, title: book.title, pdf: book.pdf || '', secs: book.secs ? book.secs.map(s => ({ sid: s.sid, t: s.t })) : null },
    series: series || null, spec, o, name: baseNameFor(book, spec, o), desc: scopeDesc(spec, book.secs ? book.secs.length : 0),
    dest: o.dest, dirHandle: o.dest === 'folder' ? state.dirHandle : null, dirName: o.dest === 'folder' && state.dirHandle ? state.dirHandle.name : '',
    status: 'waiting', done: 0, total: 0, failed: [], added: new Date().toISOString(),
  };
}
async function destReady() {
  if (S.dest !== 'folder') return true;
  if (!state.dirHandle) { toast('<b>اختر مجلد الحفظ أولاً</b> أو اختر «مجلد التنزيلات».', 'err'); showTab('ex'); return false; }
  if (!(await ensurePerm(state.dirHandle))) { toast('<b>لم يُسمح بالكتابة في المجلد.</b>', 'err'); return false; }
  return true;
}
function addJobs(jobs, quiet) {
  state.queue.push(...jobs); saveQueue(); renderQueue();
  if (!quiet) {
    if (state.runner) {
      toast(jobs.length === 1 ? `✓ أُضيف إلى قائمة الانتظار: <b>${esc(jobs[0].book.title)}</b> (${esc(jobs[0].desc)}).` : `✓ أُضيف ${jobs.length} كتاباً إلى قائمة الانتظار.`, 'ok', { label: 'عرض القائمة', fn: () => showTab('q') });
      $('#qCount').classList.remove('pulse'); void $('#qCount').offsetWidth; $('#qCount').classList.add('pulse');
    } else toast(jobs.length === 1 ? `بدأ الاستخراج: <b>${esc(jobs[0].book.title)}</b> (${esc(jobs[0].desc)}).` : `بدأ استخراج ${jobs.length} كتاباً.`, 'info');
  }
  jobs.forEach(j => log(`أُضيف إلى قائمة الانتظار: ${j.book.title} (${j.desc})`));
  runQueue();
}
$('#start').onclick = async () => {
  const b = state.book;
  if (!b) { msg('<b>اختر كتاباً أولاً.</b>'); showTab('ex'); return; }
  const spec = curSpec();
  if (spec.scope === 'subjects' && !spec.subjects.length) { toast('<b>لم تعلّم أي موضوع</b> في «فهرس الكتاب».', 'err'); return; }
  if (!(await destReady())) return;
  const same = state.queue.find(j => (j.status === 'waiting' || j.status === 'running') && j.book.lang === b.lang && j.book.id === b.id && JSON.stringify(j.spec) === JSON.stringify(spec));
  if (same && !(await ask(`هذا الكتاب بالاختيار نفسه ${same.status === 'running' ? 'قيد الاستخراج الآن' : 'موجود في قائمة الانتظار'}. إضافته مرة أخرى؟`, 'أضف مرة أخرى', false))) return;
  const wasRunning = state.runner;
  addJobs([makeJob(b, spec, b.series)]);
  if (wasRunning) { const btn = $('#start'); btn.classList.add('added'); btn.textContent = '✓ أُضيف'; setTimeout(() => { btn.classList.remove('added'); updateControls(); }, 1300); }
};
$('#pause').onclick = () => {
  state.paused = !state.paused; meter.reset();
  log(state.paused ? 'إيقاف مؤقت' : 'متابعة'); updateControls();
  if (state.paused && state.current) status(`<b>متوقف مؤقتاً</b>: ${esc(state.current.book.title)} — ${state.current.done} / ${state.current.total}`);
};
$('#stop').onclick = async () => {
  const c = state.current; if (!c) return;
  if (!(await ask(`إلغاء استخراج «${c.book.title}»؟\nما جُلب يبقى محفوظاً، و«إعادة المحاولة» تكمل من حيث توقف.`, 'إلغاء الكتاب'))) return;
  if (state.current !== c) return;
  state.cancelJid = c.jid; state.paused = false; log('جارٍ إلغاء الكتاب الحالي…');
};

const meter = {
  t: [],
  reset() { this.t = []; },
  tick() { const n = performance.now(); this.t.push(n); while (this.t.length > 40) this.t.shift(); while (this.t.length > 2 && n - this.t[0] > 90000) this.t.shift(); },
  rate() { if (this.t.length < 6) return null; const span = (performance.now() - this.t[0]) / 1000; return span > 0 ? (this.t.length - 1) / span : null; },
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
    else if (state.lastStatus === 'incomplete') status('<b>بقيت أقسام لم تُجلب.</b> افتح قائمة الانتظار لإعادة المحاولة أو الحفظ رغم النقص.');
    else if (state.lastStatus === 'failed') status('<b>تعذّر إكمال الكتاب الأخير.</b> السبب مكتوب في قائمة الانتظار.');
  }
}
const jobIdxs = job => job.spec.scope === 'subjects'
  ? Array.from(new Set(job.spec.subjects.flatMap(x => Array.from({ length: x.z - x.a + 1 }, (_, k) => x.a + k)))).sort((p, q) => p - q)
  : job.book.secs.map((_, i) => i);
async function runJob(job) {
  const b = job.book, o = job.o;
  state.current = job; state.cancelJid = null; state.paused = false; meter.reset();
  job.runT0 = Date.now(); job.status = 'running'; job.error = ''; job.failed = []; job.eta = ''; job.fetchedNow = 0;
  saveQueue(); renderQueue();
  const cancelled = () => state.cancelJid === job.jid || state.stopAll;
  try {
    if (job.kind === 'qa') await runQaJob(job);
    else {
      if (!b.secs) {
        status(`<b>${esc(b.title)}</b>: جارٍ قراءة فهرس الكتاب…`, 0);
        const t = await loadTocFor(b.lang, b.id);
        if (!t.secs.length) throw new Error('هذا الكتاب ليس له نص في الموقع (PDF فقط)');
        b.secs = t.secs.map(s => ({ sid: s.sid, t: s.t })); b.pdf = t.pdf; if (t.title) b.title = t.title;
        job.desc = scopeDesc(job.spec, b.secs.length); saveQueue();
      }
      const P = prep(b), idxs = jobIdxs(job);
      const cached = await IDB.prefix('secs', `${b.lang}|${b.id}|`);
      const todo = idxs.filter(i => !cached.has(secKey(b.lang, b.id, P.secs[i].sid)));
      job.total = idxs.length; job.done = job.total - todo.length; job.fromCache = job.done;
      log(`بدء: ${b.title} — ${job.desc} — ${secsTxt(job.total)}${job.done ? `، منها ${job.done} محفوظة مسبقاً` : ''}.`);
      let lastSave = 0;
      const upd = i => {
        const r = meter.rate();
        job.eta = r ? fmtTime((job.total - job.done) / r) : 'يُحسب بعد بضعة أقسام';
        status(`<b>${esc(b.title)}</b>: ${job.done} / ${job.total} — ${i != null ? esc(P.secs[i].leaf.slice(0, 50)) : ''} — المتبقي ${job.eta}`, job.total ? job.done / job.total * 100 : 0);
        if (Date.now() - lastSave > 3000) { lastSave = Date.now(); renderQueue(); }
      };
      upd(null);
      let at = 0;
      const worker = async () => {
        while (!cancelled()) {
          while (state.paused && !cancelled()) await sleep(300);
          if (at >= todo.length) return;
          const i = todo[at++], s = P.secs[i];
          try {
            const html = await getHTML(secPath(b.lang, b.id, s.sid), o.retries);
            if (html == null) { await IDB.set('secs', secKey(b.lang, b.id, s.sid), { h: s.leaf, b: '', f: '', e: 1 }); log(`القسم ${i + 1} «${s.leaf}»: غير موجود في الموقع`); }
            else {
              const r = parseSection(html);
              if (!r) throw new Error('وصلت صفحة لا تحوي نص الكتاب (ربما انشغال الموقع)، ستُعاد لاحقاً');
              await IDB.set('secs', secKey(b.lang, b.id, s.sid), r);
            }
            job.done++; job.fetchedNow++; meter.tick(); upd(i);
          } catch (e) { job.failed.push(i); log(`✗ القسم ${i + 1} «${s.leaf}»: ${e.message}`, 'e'); }
          if (o.delayMs) await sleep(o.delayMs);
        }
      };
      await Promise.all(Array.from({ length: Math.max(1, Math.min(8, o.workers)) }, worker));
    }
    if (cancelled()) {
      if (state.preempt === job.jid) {
        state.preempt = null; job.status = 'waiting'; job.eta = '';
        const q = state.queue; q.splice(q.indexOf(job), 1);
        const first = q.findIndex(x => x.status === 'waiting'); q.splice(first < 0 ? q.length : first + 1, 0, job);
        log(`أُوقف مؤقتاً لصالح كتاب آخر: ${b.title}. سيكمل بعده من حيث توقف.`);
      } else { job.status = 'cancelled'; job.ended = new Date().toISOString(); log(`أُلغي: ${b.title}. ما جُلب محفوظ.`); }
      return;
    }
    if (job.failed.length) {
      job.status = 'incomplete'; job.ended = new Date().toISOString();
      log(`${b.title}: فشل ${secsTxt(job.failed.length)}. أعد المحاولة من قائمة الانتظار.`, 'e');
      toast(`<b>${esc(b.title)}</b>: بقي ${secsTxt(job.failed.length)} لم تُجلب. أعد المحاولة من قائمة الانتظار أو احفظ رغم النقص.`, 'err', { label: 'قائمة الانتظار', fn: () => showTab('q') });
      return;
    }
    await finishJob(job, false);
  } catch (e) {
    job.status = 'failed'; job.error = friendlyError(e); job.ended = new Date().toISOString();
    log(`✗ ${b.title}: ${job.error}`, 'e');
    toast(`تعذّر إكمال <b>${esc(b.title)}</b>: ${esc(job.error)}`, 'err', { label: 'قائمة الانتظار', fn: () => showTab('q') });
  } finally { job.elapsed = (job.elapsed || 0) + (Date.now() - job.runT0); job.runT0 = 0; state.lastStatus = job.status; saveQueue(); renderQueue(); if (state.book && state.book.id === b.id) updateCacheInfo(); }
}

const headerText = (b, o, desc) => o.header ? `${b.title}\nالمؤلف: ${AUTHOR[b.lang] || ''}\n${desc}\nالمصدر: ${location.origin}${tocPath(b.lang, b.id)}\nتاريخ الاستخراج: ${today()}\n\n` : '';
function finalize(txt, o) {
  if (o.eol === 'crlf') txt = txt.replace(/\r?\n/g, '\r\n');
  return (o.bom ? '\uFEFF' : '') + txt + (o.eol === 'crlf' ? '\r\n' : '\n');
}
async function writeInDir(dir, name, blob) {
  const parts = name.split('/');
  for (const p of parts.slice(0, -1)) dir = await dir.getDirectoryHandle(p, { create: true });
  const fh = await dir.getFileHandle(parts[parts.length - 1], { create: true });
  const w = await fh.createWritable(); await w.write(blob); await w.close();
}
function anchorDl(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a'); a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}
const range = (a, z) => Array.from({ length: z - a + 1 }, (_, k) => a + k);
const num = (k, n) => String(k + 1).padStart(Math.max(3, String(n).length), '0');
async function buildBookFiles(job) {
  const b = job.book, o = job.o, P = prep(b);
  const recs = await IDB.prefix('secs', `${b.lang}|${b.id}|`);
  const base = capName(job.name, 100);
  const files = [];               // [name, text, shortName]
  let empty = 0, forced = false;
  const bt = (idxs, nt) => { const r = buildText(job, idxs, recs, o, nt); empty += r.empty; return r.text; };
  const where = (a, z) => a === z ? `القسم ${a + 1}: ${P.secs[a].full}` : `الأقسام ${a + 1}-${z + 1}`;
  if (job.spec.scope === 'subjects') {
    const L = job.spec.subjects;
    if (o.subjSplit === 'perSubject') {
      L.forEach((x, k) => files.push([capName(`${capName(base, 60)} - ${L.length > 1 ? String(k + 1).padStart(2, '0') + ' ' : ''}${x.label}`, 110) + '.txt',
        finalize(headerText(b, o, `الموضوع: ${x.label}\n${where(x.a, x.z)}`) + bt(range(x.a, x.z), 'حواشي الموضوع'), o), `${b.id} - ${String(k + 1).padStart(2, '0')}.txt`]));
    } else {
      const parts = L.map(x => `########## ${x.label} ##########\n\n` + bt(range(x.a, x.z), 'حواشي الموضوع'));
      const desc = L.length === 1 ? `الموضوع: ${L[0].label}\n${where(L[0].a, L[0].z)}` : `المواضيع (${L.length}):\n` + L.map((x, k) => `${k + 1}. ${x.label}`).join('\n');
      files.push([base + '.txt', finalize(headerText(b, o, desc) + parts.join(o.blankLine ? '\n\n\n' : '\n\n'), o), `${b.id} - مواضيع.txt`]);
    }
  } else if (o.split === 'perGroup') {
    forced = true;
    P.groups.forEach((g, k) => files.push([capName(`${num(k, P.groups.length)} - ${g.label}`, 90) + '.txt',
      finalize(headerText(b, o, `الموضوع: ${g.label}\n${where(g.a, g.z)}`) + bt(range(g.a, g.z), 'حواشي الموضوع'), o), `${b.id} - ${num(k, P.groups.length)}.txt`]));
  } else if (o.split === 'perSection') {
    forced = true;
    P.secs.forEach((s, k) => files.push([capName(`${num(k, P.secs.length)} - ${s.full}`, 90) + '.txt',
      finalize(headerText(b, o, `القسم ${k + 1}: ${s.full}`) + bt([k], 'حواشي القسم'), o), `${b.id} - ${num(k, P.secs.length)}.txt`]));
  } else {
    files.push([base + '.txt', finalize(headerText(b, o, scopeDesc(job.spec, P.secs.length)) + bt(jobIdxs(job), 'حواشي الكتاب'), o), `${b.id}.txt`]);
  }
  return { files, empty, forced };
}
async function finishJob(job, partial) {
  const b = job.book, o = job.o;
  status(`<b>${esc(b.title)}</b>: جارٍ تجميع النص وحفظه…`, 100);
  let files, empty = 0, segs, extra = '';
  if (job.kind === 'qa') {
    const r = await buildQaFiles(job); files = r.files; segs = [capName(job.name, 60)];
    extra = ` في الملفات ${qTxt(r.total)}${r.dups ? `، وأُحيل المكرّر منها (${r.dups}) إلى موضعه الأول` : ''}.`;
  } else { const r = await buildBookFiles(job); files = r.files; empty = r.empty; segs = folderSegs(b, job.series, o, r.forced); }
  let dest = job.dest, dir = null;
  if (dest === 'folder') {
    let ok = false;
    try { ok = job.dirHandle && (await job.dirHandle.queryPermission({ mode: 'readwrite' })) === 'granted'; } catch (e) {}
    if (!ok) { log('لا يوجد إذن بالكتابة في المجلد الآن، فسيُحفظ في مجلد التنزيلات بدلاً منه.', 'e'); dest = 'download'; }
    else {
      dir = job.dirHandle;
      try { for (const s of segs) dir = await dir.getDirectoryHandle(s, { create: true }); }
      catch (e) { log('تعذّر إنشاء المجلد الفرعي (' + friendlyError(e) + ')، فسيُحفظ في المجلد نفسه.', 'e'); dir = job.dirHandle; segs.length = 0; }
    }
  }
  const sub = segs.length && (dest === 'folder' || EXT) ? segs.join('/') : null;
  const saved = [], wh = [], dls = [];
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
    saved.push(name); wh.push(place); dls.push(dl);
  }
  const entry = {
    dur: jobDur(job),
    hid: 'h' + Date.now().toString(36), key: bkey(b.lang, b.id), lang: b.lang, bookId: b.id, title: b.title,
    date: today(), time: new Date().toLocaleTimeString('en-GB').slice(0, 5),
    desc: job.desc + (partial ? ` (ناقص ${secsTxt(job.failed.length)})` : ''),
    files: saved, where: wh, dl: dls.some(Boolean) ? dls : null, dest: wh.includes('folder') ? 'folder' : 'download', sub,
    dirHandle: wh.includes('folder') ? job.dirHandle : null, dirName: wh.includes('folder') ? job.dirHandle.name : '',
    secs: job.total, chars: files.reduce((a, f) => a + f[1].length, 0), empty,
  };
  state.history.unshift(entry); await IDB.set('kv', 'history', state.history);
  job.status = 'done'; job.hid = entry.hid; job.ended = new Date().toISOString(); job.eta = '';
  renderHistory(); if (state.book && state.book.id === b.id) renderBook();
  if ($('#results').childNodes.length) renderResults();
  const fetched = job.fetchedNow || 0, cached = job.fromCache || 0;
  const U = job.kind === 'qa' ? subjTxt : secsTxt;
  const stats = (fetched === 0 ? 'كل المطلوب كان محفوظاً مسبقاً، فلم يُجلب شيء من الموقع.' : `جُلب من الموقع ${U(fetched)}${cached ? `، ومن المحفوظ ${U(cached)}` : ''}.`) + extra;
  const emptyTxt = empty ? ` في الكتاب ${secsTxt(empty)} بلا نص (عناوين فقط).` : '';
  log(`✓ تم: ${b.title} — ${stats}${emptyTxt} المدة: ${fmtElapsed(jobDur(job))}.`, 's');
  status(`<b>تم: ${esc(b.title)}</b>. ${files.length === 1 ? 'ملف واحد' : files.length + ' ملفات'}.`, 100);
  $('#barFill').parentNode.classList.remove('flash'); void $('#barFill').offsetWidth; $('#barFill').parentNode.classList.add('flash');
  const act = EXT && dls[0] ? { label: 'إظهار في المجلد', fn: () => extMsg({ type: 'show', id: dls[0].id }) } : { label: 'عرض في السجل', fn: () => showHist(entry.hid) };
  toast(`✓ تم: <b>${esc(b.title)}</b> — ${esc(job.desc)}. ${files.length === 1 ? esc(fnd(saved[0])) : files.length + ' ملفات'}<br>${stats}${emptyTxt}`, 'ok', act, 14000);
}

/* ───────── history ───────── */
function renderHistory() {
  const H = state.history;
  $('#histList').innerHTML = H.length ? H.map(h => `<div class="hist" id="hist-${esc(h.hid)}">
    <div class="t">${esc(h.title)}</div>
    <div class="m">${esc(LANG_NAME[h.lang] || '')}. ${esc(h.desc)}. ${esc(h.date)} ${esc(h.time || '')}. ${secsTxt(h.secs)}.${h.dur ? ` المدة: ${fmtElapsed(h.dur)}.` : ''}</div>
    <div class="m">حُفظ في: ${h.dest === 'folder' ? `المجلد «${esc(h.dirName)}»${h.sub ? ' / ' + esc(h.sub) : ''}` : 'مجلد التنزيلات' + (h.sub ? ' / ' + esc(h.sub) : '')}</div>
    ${h.files.slice(0, 30).map((f, i) => `<div class="f"><code>${esc(fnd(h.dl && h.dl[i] && h.dl[i].path ? h.dl[i].path : f))}</code>
      ${((h.where && h.where[i]) || h.dest) === 'folder' ? `<button class="btn small" data-ha="open" data-h="${esc(h.hid)}" data-i="${i}">فتح الملف</button>` : ''}
      ${EXT && h.dl && h.dl[i] ? `<button class="btn small" data-ha="show" data-h="${esc(h.hid)}" data-i="${i}">إظهار في المجلد</button>` : ''}
      <button class="btn small" data-ha="copy" data-h="${esc(h.hid)}" data-i="${i}">نسخ الاسم</button><span class="hint" id="st-${esc(h.hid)}-${i}"></span></div>`).join('')}
    ${h.files.length > 30 ? `<div class="m">… و${h.files.length - 30} ملفاً آخر في المجلد نفسه.</div>` : ''}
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
    st.textContent = r.ok ? '' : r.reason === 'missing' ? 'الملف لم يعد في مكانه، ربما نُقل أو حُذف.' : r.reason === 'unknown' ? 'لم يعد هذا التنزيل في سجل تنزيلات Chrome.' : 'تعذّر: ' + (r.error || '');
  } else if (b.dataset.ha === 'open') {
    try {
      if (!(await ensurePerm(h.dirHandle))) { st.textContent = 'لم يُسمح بالوصول إلى المجلد.'; return; }
      let d = h.dirHandle; if (h.sub) for (const s of h.sub.split('/')) d = await d.getDirectoryHandle(s);
      const np = name.split('/'); for (const p of np.slice(0, -1)) d = await d.getDirectoryHandle(p);
      const file = await (await d.getFileHandle(np[np.length - 1])).getFile();
      const url = URL.createObjectURL(new Blob([await file.arrayBuffer()], { type: 'text/plain;charset=utf-8' }));
      window.open(url, '_blank'); setTimeout(() => URL.revokeObjectURL(url), 120000);
      st.textContent = '';
    } catch (err) { st.textContent = err.name === 'NotFoundError' ? 'الملف لم يعد في هذا المجلد، ربما نُقل أو حُذف.' : 'تعذّر الفتح: ' + err.message; }
  } else if (b.dataset.ha === 'again') {
    if (h.bookId === 'qa') { QA.lang = h.lang; showTab('qa'); return; }
    $('#ref').value = `${h.lang}/${h.bookId}`; showTab('ex'); loadBook(`${h.lang}/${h.bookId}`);
  } else if (b.dataset.ha === 'del') {
    if (!(await ask(`حذف «${h.title}» (${h.desc}) من سجل الكتب المستخرجة؟\nلا يُحذف الملف نفسه، لكن لن يظهر أنه استُخرج.`, 'حذف من السجل'))) return;
    state.history = state.history.filter(x => x !== h); await IDB.set('kv', 'history', state.history);
    renderHistory(); if (state.book) renderBook(); if ($('#results').childNodes.length) renderResults();
  }
});
$('#copyLog').onclick = () => { const t = state.log.map(l => `${l.t}  ${l.msg}`).join('\n'); navigator.clipboard && navigator.clipboard.writeText(t).catch(() => {}); };
$('#clrLog').onclick = () => { state.log = []; $('#log').innerHTML = ''; };

/* ───────── catalogue (read live from the site, kept in the browser) ───────── */
const CAT = {};                 // lang → { date, books:[{ id, t, pdf, series? }] }
function markSeries(books) {
  const by = {};
  books.forEach(b => { b.series = null; if (!b.id) return; const s = seriesOf(b.t); if (s) (by[s.key] = by[s.key] || []).push([b, s]); });
  Object.values(by).forEach(L => { if (L.length < 2) return; L.forEach(([b, s]) => { b.series = { key: s.key, name: L[0][1].name, vol: s.vol }; }); });
  return books;
}
async function loadCatalog(lang, fresh) {
  if (!fresh && CAT[lang]) return CAT[lang];
  if (!fresh) { const c = await IDB.get('kv', 'cat:' + lang); if (c && c.books && c.books.length) { markSeries(c.books); return (CAT[lang] = c); } }
  const html = await getHTML(`/${lang}/book/fatwa/`);
  if (!html) throw new Error('لم توجد صفحة الكتب الفتوائية لهذه اللغة');
  const books = parseCatalogDoc(new DOMParser().parseFromString(html, 'text/html'));
  const c = { date: today(), books: books.map(b => ({ id: b.id, t: b.t, pdf: b.pdf })) };
  if (c.books.length) await IDB.set('kv', 'cat:' + lang, c);
  markSeries(c.books);
  return (CAT[lang] = c);
}
const catFind = (lang, id) => CAT[lang] ? CAT[lang].books.find(b => b.id === id) : null;
let catBusy = false;
async function openCatalog(fresh) {
  if (!S.catLang) S.catLang = pageLang() || 'arabic';
  $('#langs').innerHTML = LANGS.map(([k, n]) => `<button data-lang="${k}" aria-pressed="${S.catLang === k}">${esc(n)}</button>`).join('');
  if (catBusy) return;
  const lang = S.catLang;
  if (!CAT[lang] || fresh) { $('#results').innerHTML = '<div class="empty" style="margin:10px">جارٍ قراءة قائمة الكتب من الموقع…</div>'; $('#catStat').textContent = ''; }
  catBusy = true;
  try { await loadCatalog(lang, fresh); if (fresh) log(`حُدّثت قائمة كتب ${LANG_NAME[lang]}: ${CAT[lang].books.length} كتاباً.`, 's'); }
  catch (e) { $('#results').innerHTML = `<div class="empty" style="margin:10px">تعذّرت قراءة القائمة: ${esc(e.message)}</div>`; catBusy = false; return; }
  catBusy = false;
  if (S.catLang === lang) renderResults();
}
let shownBooks = [];
function renderResults() {
  const lang = S.catLang, c = CAT[lang]; if (!c) return;
  const words = norm($('#q').value).split(/\s+/).filter(Boolean);
  const done = new Set(state.history.map(h => h.key));
  const hit = b => !words.length || words.every(w => norm(`${b.id || ''} ${b.t}`).includes(w));
  const L = c.books.filter(hit);
  shownBooks = L.filter(b => b.id);
  const row = (b, member) => {
    const h = b.id && done.has(bkey(lang, b.id)) ? state.history.find(x => x.key === bkey(lang, b.id)) : null;
    const ltr = RTL.has(lang) ? '' : ' dir="ltr" style="text-align:left"';
    return `<div class="res${member ? ' member' : ''}"><div class="info"><div class="t"${ltr}>${esc(b.t)}</div>
     <div class="m">${b.id ? `رقم ${b.id}` : '<span class="chip pdf">PDF فقط</span>'}${b.pdf ? ` · <a href="${esc(b.pdf)}" target="_blank">PDF</a>` : ''}${b.id ? ` · <a href="${tocPath(lang, b.id)}" target="_blank">فتح في الموقع</a>` : ''}
      ${h ? ` <button class="badge" data-hist="${esc(h.hid)}">✓ استُخرج ${esc(h.date)}</button>` : ''}</div></div>
     ${b.id ? `<div class="row" style="flex-direction:column;align-items:stretch;gap:4px"><button class="btn small primary" data-pick="${b.id}">اختيار</button><button class="btn small" data-add="${b.id}">أضف كاملاً</button></div>` : ''}</div>`;
  };
  let html = ''; const shownSeries = new Set();
  for (const b of L) {
    if (b.series) {
      if (shownSeries.has(b.series.key)) continue;
      shownSeries.add(b.series.key);
      const members = L.filter(x => x.series && x.series.key === b.series.key).sort((p, q) => p.series.vol - q.series.vol);
      html += `<div class="series"><span class="t">${esc(b.series.name)} <span class="hint">(${members.length === 2 ? 'جزءان' : members.length <= 10 ? members.length + ' أجزاء' : members.length + ' جزءاً'})</span></span><button class="btn small" data-series="${esc(b.series.key)}">أضف الأجزاء كلها</button></div>`;
      html += members.map(m => row(m, true)).join('');
    } else html += row(b, false);
  }
  $('#results').innerHTML = html || '<div class="res"><div class="info m">لا نتائج.</div></div>';
  const pdfOnly = c.books.filter(b => !b.id).length;
  $('#catStat').textContent = `${L.length} من ${c.books.length} كتاباً في قسم ${LANG_NAME[lang]}${pdfOnly ? `، منها ${pdfOnly} PDF فقط` : ''}. القائمة بتاريخ ${c.date}.`;
}
let qTimer;
$('#q').addEventListener('input', () => { clearTimeout(qTimer); qTimer = setTimeout(renderResults, 150); });
$('#langs').addEventListener('click', e => {
  const b = e.target.closest('[data-lang]'); if (!b) return;
  S.catLang = b.dataset.lang; saveSettings(); openCatalog();
});
$('#catRefresh').onclick = () => openCatalog(true);
const wholeJob = (lang, b) => makeJob({ lang, id: b.id, title: b.t, pdf: b.pdf, secs: null }, { scope: 'all', subjects: [] }, b.series ? b.series.name : null);
async function addWhole(list) {
  if (!list.length) return;
  if (!(await destReady())) return;
  const lang = S.catLang;
  if (list.length > 1 && !(await ask(`إضافة ${list.length} كتاباً إلى قائمة الانتظار، كلٌّ كاملاً بالإعدادات الحالية؟`, 'أضف', false))) return;
  addJobs(list.map(b => wholeJob(lang, b)));
}
$('#catAll').onclick = () => addWhole(shownBooks);
$('#results').addEventListener('click', e => {
  const h = e.target.closest('[data-hist]'); if (h) { showHist(h.dataset.hist); return; }
  const lang = S.catLang, c = CAT[lang]; if (!c) return;
  const p = e.target.closest('[data-pick]');
  if (p) { const ref = `${lang}/${p.dataset.pick}`; $('#ref').value = ref; showTab('ex'); loadBook(ref); return; }
  const a = e.target.closest('[data-add]');
  if (a) { const b = c.books.find(x => x.id === +a.dataset.add); if (b) addWhole([b]); return; }
  const s = e.target.closest('[data-series]');
  if (s) addWhole(c.books.filter(x => x.series && x.series.key === s.dataset.series).sort((p2, q2) => p2.series.vol - q2.series.vol));
});

/* ───────── الاستفتاءات ─────────
   index : /{lang}/qa/              links to topics /{lang}/qa/0NNN/ with title «عدد الأسئلة: N»
   topic : /{lang}/qa/0NNN/         every question: a link /{lang}/qa/{id}/ then «السؤال: …» «الجواب: …» «sistani.org/{id}»
   The page markup is not relied on: question links are replaced by markers and the text between them is cut up,
   so a change of layout on the site does not break the reading. */
/* ───────── الاستفتاءات: تصنيف المواضيع على أبواب منهاج الصالحين ─────────
   The site lists ~670 topics alphabetically. Chapters follow منهاج الصالحين (الطبعة المصححة 1445):
   ج1: التقليد، المحرّمات والمستحبّات، الطهارة، الصلاة، الصوم والاعتكاف، الزكاة، الخمس، الأمر بالمعروف، مستحدثات المسائل
   ج2: التجارة، الشفعة، الإجارة، المزارعة، المساقاة، الجعالة، السبق، الشركة، المضاربة، الوديعة، العارية، اللقطة، الغصب،
       إحياء الموات، المشتركات، الدين والقرض، الرهن، الحجر، الضمان، الحوالة، الكفالة، الصلح، الإقرار، الوكالة، الهبة، الوصيّة، الوقف
   ج3: النكاح، الطلاق وما يلحق به، الأيمان والنذور، الكفّارات، الصيد والذباحة، الأطعمة والأشربة، الميراث
   Added: الحج (مناسك الحج), القضاء والحدود والديات (in منهاج السيد الخوئي), and «مسائل أخرى» for what fits nowhere.
   A topic goes to the first rule its title matches; sections and topics inside a chapter follow the rule order. */
const QA_CATS = [
  ['taqlid', 'الاجتهاد والتقليد'],
  ['muharramat', 'المحرّمات والمستحبّات والآداب'],
  ['tahara', 'الطهارة'],
  ['salat', 'الصلاة'],
  ['sawm', 'الصوم والاعتكاف'],
  ['mal', 'الزكاة والخمس والحقوق الشرعيّة'],
  ['hajj', 'الحج والعمرة'],
  ['amr', 'الأمر بالمعروف والنهي عن المنكر'],
  ['mustahdath', 'مستحدثات المسائل'],
  ['tijara', 'التجارة والشفعة'],
  ['ijara', 'الإجارة والعمل والمزارعة والجعالة والسبق'],
  ['shirka', 'الشركة والمضاربة والقسمة'],
  ['amanat', 'الوديعة والعارية واللقطة والغصب والمشتركات'],
  ['dayn', 'الدَّين والقرض والرهن والحَجْر'],
  ['daman', 'الضمان والكفالة والصلح والإقرار والوكالة'],
  ['hiba', 'الهبة والوصيّة والوقف والصدقة'],
  ['nikah', 'النكاح'],
  ['talaq', 'الطلاق وما يلحق به'],
  ['nudhur', 'الأيمان والنذور والعهود والكفّارات'],
  ['taam', 'الصيد والذباحة والأطعمة والأشربة'],
  ['irth', 'الميراث'],
  ['qada', 'القضاء والشهادات والحدود والديات'],
  ['other', 'مسائل أخرى'],
];
/* [chapter, section, pattern, pre] — pattern is matched against the normalised title; pre = a priority rule that
   takes the topic early but does not decide where its section sits */
const QA_RULES_AR = [
  /* titles that name their own book first, so «الصوم والعادة السرّية» stays in الصوم and «الخمس في الحج» in الخمس */
  ['hajj', 'الوجوب والاستطاعة والنيابة', 'الوصية في الحج|الاستطاعة|الحج البذلي|حج الصبي|الحج النيابي|الحج الاستيجاري|الحج البلدي|الحملدارية|الحج والامتحان'],
  ['mal', 'الخمس', 'الخمس', 1],
  ['hajj', 'أنواع الحج والعمرة', '^(ال)?حج (التمتع|الافراد|القران)|عمره|متعه الحج|^الحج$'],
  ['hajj', 'الإحرام', '(?<!تكبيره )الاحرام|التظليل'],
  ['hajj', 'الطواف وصلاته', 'طواف|المطاف|صلاه الطواف'],
  ['hajj', 'السعي', 'السعي'],
  ['hajj', 'الحلق والتقصير', 'الحلق والتقصير'],
  ['hajj', 'منى والذبح والأضحية', '(^| )منى( |$)|الذبح في الحج|الحج - الكفارات|الاضحيه'],
  ['hajj', 'الحرمان الشريفان ومكّة', 'الحرمين|مكه'],
  ['hajj', 'أحكام أخرى في الحج', 'في الحج|^الحج( |$)'],
  ['sawm', 'رؤية الهلال', 'رويه الهلال'],
  ['sawm', 'النيّة والوقت', 'الصوم - النيه|وقت الافطار|وقت الامساك|^الصوم$'],
  ['sawm', 'المفطرات', 'الجنابه في نهار|الصوم و(ال)?(بخاخ|احتقان|ابتلاع|خروج الدم|حكم التقيو|حكم العطر|مضغ|ترطيب|تنظيف الاسنان|تدخين|عاده|سباحه)|الصايم وقراءه|تناول المفطر|التيمم بدل الغسل في شهر'],
  ['sawm', 'المعذورون والمرخَّص لهم', 'صوم (المريض|الحامل|المرضع|المسافر|كثير السفر|الشيخ|الحايض)|الصوم و(الضعف|اصحاب المهن|الامتحانات|البلوغ)|المرخص|ترخيص الافطار|بدايه سن التكليف|المناطق الشماليه|الافطار (حسب|مع)|ترك الصوم تقيه|طلاب الجامعه|الابكم'],
  ['sawm', 'القضاء والكفّارة', 'صوم القضاء|الصوم - (كيفيه القضاء|تاخير القضاء|كفاره|الافطار في صوم القضاء|قضاء الصوم|الشك|تارك|الجمع)|الصيام عن الميت|الصوم الاستيجاري'],
  ['sawm', 'الصوم المستحب والمكروه والمحرَّم', 'صوم (يوم|العيدين|ايام التشريق|الدهر|الصمت|ستة|سته|النذر)|الصوم المستحب|الصوم - (المكروهات|موعظه)'],
  ['sawm', 'الاعتكاف', 'الاعتكاف'],
  ['salat', 'حالات خاصّة', 'الصلاه والصوم', 1],
  ['tahara', 'الحيض والاستحاضة والنفاس', 'الحايض|الاستظهار في الحيض', 1],
  /* مستحدثات المسائل — before التجارة, so «بيع الأسهم» and «بيع العملات» land here as in المنهاج */
  ['mustahdath', 'البنوك والمصارف', 'البنوك|المصارف|المصرفيه|الايداع|الاعتمادات|الكمبيالات|السحب على المكشوف|بطاقه الايتمان|الحوالات'],
  ['mustahdath', 'الأسهم والسندات والعملات', 'البورصه|الاسهم|السهام|السندات|العملات|تاجير العمله|الاستثمار|الادخار'],
  ['mustahdath', 'التأمين والسرقفليّة', 'التامين|السرقفليه|الراتب التقاعدي'],
  ['mustahdath', 'التشريح والترقيع وزراعة الأعضاء', 'التشريح|ترقيع|الاعضاء'],
  ['mustahdath', 'التلقيح الصناعي وتحديد النسل', 'التلقيح|الحمل|اجاره الرحم|اسقاط الجنين'],
  ['mustahdath', 'مسائل طبيّة مستحدثة', 'الاستنساخ البشري|الموت الدماغي|الادويه الطبيه|^الطب$|الايدز|الفحص الجيني|الهندسه الوراثيه|تغيير الجنسيه|التبرع بالدم|الحجامه|الليزر'],
  ['mustahdath', 'الشوارع والأملاك العامّة والأنظمة', 'الحدايق|البيع على الارصفه|التقيد بالاحكام|الضوابط القانونيه|السياقه'],
  ['mustahdath', 'اليانصيب', 'اليانصيب'],
  /* الاجتهاد والتقليد — only what is about them */
  ['taqlid', '', 'تقليد|الاجتهاد|المجتهد|ولايه الفقيه|اهل الخبره'],
  /* الطهارة */
  ['tahara', 'أحكام عامّة', '^الطهاره$'],
  ['tahara', 'المياه والأسآر', 'المياه|الماء الكر|الاسار|الانهار'],
  ['tahara', 'التخلّي والاستبراء', 'التخلي|الاستنجاء|الاستبراء|الخرطات|المرافق الصحيه'],
  ['tahara', 'النجاسات', 'الاعيان النجسه|عرق الجنب|ولوغ|الدم في البيض|الكحول$|الكفر والكفار|اهل الكتاب'],
  ['tahara', 'المطهّرات', 'المطهرات|تطهير|الغسالات|^الغسل$'],
  ['tahara', 'الوضوء', 'الوضوء'],
  ['tahara', 'الجبيرة ودائم الحدث', 'الجبيره|دايم الحدث|المسلوس'],
  ['tahara', 'الجنابة والأغسال', 'الجنابه|الغسل (الترتيبي|الارتماسي|المستحب)|غسل الجمعه|مس الميت'],
  ['tahara', 'الحيض والاستحاضة والنفاس', 'الحيض|الاستحاضه|النفاس|الدماء الثلاثه'],
  ['tahara', 'التيمّم', 'التيمم|فاقد الطهورين'],
  ['tahara', 'أحكام الأموات', 'الاحتضار|غسل الميت|تكفين|تحنيط الميت|تشييع|صلاه الميت|دفن|القبور|نبش القبر|الوفاه في البلدان'],
  /* الصلاة */
  ['salat', 'الأوقات والقبلة', 'اوقات الفرائض|الجمع بين الصلاتين|مراسم العزاء ووقت'],
  ['salat', 'لباس المصلّي ومكانه', 'الستر|الحاجيات الجلديه|مكياج|مكان المصلي|محاذاه المراه|لبس الذهب|لبس الحرير'],
  ['salat', 'المساجد', 'المساجد|الصلاه في المسجد|المراه - الصلاه'],
  ['salat', 'الأذان والإقامة', 'الاذان'],
  ['salat', 'أفعال الصلاة', 'الصلاه - (النيه|تكبيره|القيام|الركوع|السجود|التشهد|التسليم|القنوت|التسبيحات|الذكر|الجهر|الموالاه|الترتيب|جلسه|التجافي|حضور|الخشوع|التعقيبات|المكروهات)|سور العزايم|سجده التلاوه|التجويد'],
  ['salat', 'القواطع والخلل والشكوك', 'القواطع$|الصلاه - القواطع|الشكوك|كثير الشك|الوسواس|السهو|الخلل|صلاه الاحتياط|قضاء الاجزاء|الصلاه - الاستخفاف|تارك الصلاه'],
  ['salat', 'صلاة المسافر', 'المسافر|القواطع في السفر|الاعراض عن الوطن|السفر المحرم|التبعيه'],
  ['salat', 'الجماعة والجمعة والعيدين', 'الجماعه|صلاه الجمعه|صلاه العيد|عيد الاضحى'],
  ['salat', 'الصلوات الواجبة الأخرى والقضاء', 'صلاه الايات|الاستيجاريه|صلاه الوالدين'],
  ['salat', 'النوافل والصلوات المستحبّة', 'النوافل|صلاه الليل|الغفيله|الوحشه|الصلوات (المستحبه|المندوبه)|صلاه الاستخاره|صلاه الاستسقاء'],
  ['salat', 'حالات خاصّة', 'صلاه المريض|من جلوس|على الكرسي|الصلاه في (البحر|الطايره|القطار|القطب)'],
  /* الزكاة والخمس */
  ['mal', 'الزكاة', 'زكاه|الزكاه'],
  ['mal', 'الخمس', 'الخمس'],
  ['mal', 'الحقوق الشرعيّة وسهم الإمام', 'الحقوق الشرعيه|سهم الامام|ابراء الذمه|رد المظالم|الانفال'],
  /* الأمر بالمعروف */
  ['amr', '', 'الامر بالمعروف|الجهاد|التبليغ|النصيحه|التقيه'],
  /* النكاح */
  ['nikah', 'آداب النكاح والخِطبة', 'اداب الزواج|الخطوبه|مجالس الاعراس'],
  ['nikah', 'النظر واللمس والتستّر', 'مع الاجنبي|الاختلاط|الجنسين|المصافحه|اللمس|النظر|التقبيل|المداعبه|الخلوه|العوره|صوت المراه|صوره المراه|المحبه|الاستمناء|التربيه الجنسيه|فحص الطبيب|الحجاب|النقاب'],
  ['nikah', 'عقد النكاح وأولياؤه', 'الزواج|^النكاح$|اولياء عقد|الثيب|الفتاه الباكر|تعدد الزوجات|ملك اليمين'],
  ['nikah', 'أسباب التحريم: النسب والرضاع والمصاهرة', 'المحارم|الرضاع|المصاهره|حرمه النكاح|وطء الشبهه|النسب$'],
  ['nikah', 'العيب والتدليس والمهر', 'المهر|العيب'],
  ['nikah', 'حقوق الزوجيّة والنشوز', 'الحقوق الزوجيه|التمكين|النشوز|انقطاع احد الزوجين|الجماع'],
  ['nikah', 'أحكام الأولاد والولادة', 'الولاده|تسميه الابناء|الختان|الحضانه|حقوق الابناء|تربيه|ولايه الاب|القيمومه|التبني|العقيقه'],
  /* الطلاق */
  ['talaq', 'الطلاق وأقسامه والرجعة', 'الطلاق (البائن|الرجعي|البدعي|السني)|^الطلاق$|الرجعه'],
  ['talaq', 'الخلع والمباراة', 'الخلع|المباراه'],
  ['talaq', 'العِدد', 'العده|الحداد'],
  ['talaq', 'المفقود زوجها', 'المفقود زوجها'],
  ['talaq', 'الظهار والإيلاء واللعان', 'الظهار|الايلاء|اللعان'],
  /* الأيمان والنذور */
  ['nudhur', '', 'العهد|الحلف|النذر'],
  /* التجارة */
  ['tijara', 'آداب التجارة وأحكام البيع العامّة', 'اداب التجاره|^التجاره$|البيع والشراء|المعاطاه|العقد الفضولي|الشرط الضمني|العربون|القيمه السوقيه|السبق في المعاملات|تبديل الطحين'],
  ['tijara', 'المكاسب المحرّمة والغشّ', 'المعاملات المحرمه|بيع (الخمور|لحم الخنزير|الميته|المخدرات|المجلات)|التجاره في الخمور|الغش في المعاملات|التدليس|النجش|استنساخ البرامج|حق الطبع'],
  ['tijara', 'الخيارات', 'خيار'],
  ['tijara', 'النقد والنسيئة والمرابحة', 'بيع (الاجل|النسييه|الشرط)|المساومه|المزايده'],
  ['tijara', 'الربا', 'الربا'],
  ['tijara', 'الصرف والسلف وبيع الذهب', 'بيع الصرف|بيع الذهب|السلف'],
  ['tijara', 'بيع الثمار والحيوان', 'بيع الثمار|بيع الحيوان|بيع اللحوم|بيع الجلود|المزابنه|المحاقله'],
  ['tijara', 'الإقالة والأرش', 'الاقاله|الارش'],
  ['tijara', 'بيوع أخرى', '^بيع|البيع|المتاجره|التحف'],
  ['tijara', 'الشفعة', 'الشفعه'],
  /* الإجارة وما معها */
  ['ijara', 'الإجارة والأجرة', 'الاجاره|الاجره|العموله|الاكراميه|ضراب الفحل'],
  ['ijara', 'العمل والوظائف', 'العمل|التوظيف|ايفاد|اخذ الرواتب|التزوير|الرشوه|الغش في الامتحان|المحاماه|التدريس|الصحافه'],
  ['ijara', 'المزارعة والمساقاة', 'المزارعه|المساقاه|المغارسه'],
  ['ijara', 'الجعالة والجوائز', 'الجعاله|الجوايز'],
  ['ijara', 'السبق والرماية', 'سباق|المسابقات'],
  /* الشركة */
  ['shirka', 'الشركة', 'الشركه|الشركات'],
  ['shirka', 'المضاربة', 'المضاربه'],
  ['shirka', 'القسمة', 'القسمه'],
  /* الوديعة … المشتركات */
  ['amanat', 'الوديعة والأمانة', 'الوديعه|رد الامانه'],
  ['amanat', 'العارية', 'العاريه|الاستعاره'],
  ['amanat', 'اللقطة ومجهول المالك وأموال الدولة', 'اللقيط|الضاله|المفقودات|مجهول المالك|اموال الدوله|اموال غير المسلمين'],
  ['amanat', 'الغصب', 'الغصب'],
  ['amanat', 'إحياء الموات والمشتركات', 'احياء الاراضي|المشتركات|الاشجار'],
  /* الدين … الحجر */
  ['dayn', 'الدَّين والقرض', '(^| )الدين$|سفر الغريم|نقص الدين|دفع الغرامات'],
  ['dayn', 'الرهن', 'الرهن$'],
  ['dayn', 'الحَجْر: الصغر والجنون والسفه', 'الحجر|السفه|البلوغ|اليتيم|المجنون'],
  /* الضمان … الوكالة */
  ['daman', 'الضمان', 'الضمان|التعويض'],
  ['daman', 'الكفالة', 'الكفاله'],
  ['daman', 'الصلح', 'الصلح|المصالحه'],
  ['daman', 'الإقرار', 'الاقرار'],
  ['daman', 'الوكالة', 'الوكاله'],
  /* الهبة … الصدقة */
  ['hiba', 'الهبة والهديّة', 'الهبه|الهديه|المنح'],
  ['hiba', 'الوصيّة', 'الوصيه'],
  ['hiba', 'الوقف', 'الوقف'],
  ['hiba', 'الصدقة والتبرّعات', 'الصدقه|التبرعات|الجمعيات الخيريه'],
  /* الصيد … الأشربة */
  ['taam', 'الصيد', 'الصيد|قتل الحشرات'],
  ['taam', 'الذباحة والتذكية', 'الذباحه|التذكيه|الجلود|تحنيط الحيوان'],
  ['taam', 'حيوان البحر والطيور والبهائم', 'الاسماك|السمك|حيوان البحر|الطيور|الحيوانات'],
  ['taam', 'اللحوم والأطعمة', 'اللحوم|الميته|الجيلاتين|الانفحه|الاجبان|زيت السمك|اكل الطين'],
  ['taam', 'الأشربة والمسكرات', 'عصير العنب|الفقاع|شراب الشعير|صناعه الخل|الخمر|سكر الكحول'],
  ['taam', 'المخدّرات والتدخين', 'المخدرات|المنشطات|التدخين'],
  ['taam', 'آداب الأكل والشرب', 'المايده|شرب الماء|احترام النعمه'],
  /* القضاء والحدود والديات */
  ['qada', 'القضاء والشهادات', 'القضاء|الشهادات|الفصل العشايري|المخاصمه|القرعه'],
  ['qada', 'الحدود', 'السرقه|الزنا|اللواط|السحاق|القذف|الارتداد'],
  ['qada', 'القصاص والديات', 'القصاص|الديه|الضرب'],
  /* المحرّمات والمستحبّات والآداب (منهاج ج1: فصل المحرّمات، بيان في المستحبّات والمكروهات) */
  ['muharramat', 'الكبائر وآفات اللسان', 'الغيبه|الكذب|النميمه|البهتان|الحسد|الحقد|(^| )السب$|الظلم|الهجر بين|التجسس|كشف سر|اذلال|التوريه|المحرمات|الاسراف|التبذير'],
  ['muharramat', 'الوالدان والأرحام والجيران', 'الوالدين|صله الارحام|حق الجار|الحق العام'],
  ['muharramat', 'الغناء واللهو والقمار', 'الغناء|الاناشيد|الرقص|اللهو|التصفيق|الرهان|الشطرنج|القمار'],
  ['muharramat', 'السحر والتنجيم', 'السحر|التنجيم|الطلاسم|تسخير|احضار الارواح|الطب الروحاني'],
  ['muharramat', 'التصوير والإعلام والترفيه', 'الافلام|السينما|التلفزيون|القنوات|الستلايت|الانترنت|التمثيل|الرسم|التصوير|الصور$|التماثيل|النحت|^الشعر$|الغزل|قراءه القصص|الالعاب|لعب الاطفال|المصارعه|السباحه|الرياضه|الدراجه|السياحه|اطلاق العيارات'],
  ['muharramat', 'الزينة والتجمّل', 'الزينه|مساحيق|الكحل|طلاء الاظافر|العدسات|عمليات التجميل|حلق اللحيه|ازاله الشعر|حف الوجه|الخضاب|الحناء|صبغ الشعر|الشعر الصناعي|الوشم|لبس الخاتم|لباس الشهره|العطور'],
  ['muharramat', 'الشعائر والزيارة والدعاء', 'اهل البيت|التوسل|الشعاير|الزياره|العتبات|التربه|الدعاء|الاستخاره|الشهادتين|نهج البلاغه|المعصومين|اسماء مقدسه|الاعياد|ثواب الاعمال|البكاء'],
  ['muharramat', 'العلاقات الاجتماعيّة', 'التحيه|الصداقه|الاصلاح بين|مكارم|العلاقات مع غير|البلاد الاسلاميه|سفر المومن|التعرب'],
];
/* topics whose title alone would mislead */
const QA_IDS_AR = {
  '02059': ['tijara', 'بيع الثمار والحيوان'],          // بيع اللحوم
  '02213': ['tijara', 'المكاسب المحرّمة والغشّ'],      // التجارة في الخمور
  '02201': ['taam', 'الأشربة والمسكرات'],              // الجلوس على مائدة الخمر
  '02076': ['ijara', 'العمل والوظائف'], '02270': ['ijara', 'العمل والوظائف'],   // المرأة - العمل …
  '02093': ['muharramat', 'التصوير والإعلام والترفيه'], '02092': ['muharramat', 'التصوير والإعلام والترفيه'], // المرأة - الرياضة / الدراجة
  '02071': ['nikah', 'النظر واللمس والتستّر'], '02228': ['nikah', 'النظر واللمس والتستّر'],                  // صوت / صورة المرأة
  '0440': ['nikah', 'النظر واللمس والتستّر'],         // المرأة - الحجاب
  '02113': ['muharramat', 'الزينة والتجمّل'],          // المرأة - الزينة
  '02237': ['tahara', 'الوضوء'],                       // النيّة في الوضوء
  '0321': ['mal', 'الزكاة'],                           // الأوزان الشرعيّة
  '0724': ['muharramat', 'الكبائر وآفات اللسان'],      // المحرّمات
  '0673': ['tijara', 'المكاسب المحرّمة والغشّ'],       // المعاملات المحرّمة
  '0358': ['mustahdath', 'التشريح والترقيع وزراعة الأعضاء'],  // بيع الأعضاء
  '02263': ['tijara', 'بيوع أخرى'],                    // بيع الأدوية
  '02394': ['muharramat', 'الشعائر والزيارة والدعاء'], // توجيهات بخصوص زيارة الأربعين
  '02908': ['muharramat', 'الزينة والتجمّل'],          // الزي الحوزوي
  '0323': ['tijara', 'آداب التجارة وأحكام البيع العامّة'],  // آداب التجارة
  '02210': ['qada', 'القضاء والشهادات'],               // ممارسة القضاء في بلد غير إسلامي
  '02104': ['nudhur', ''],                             // الكفارة في الحلف بالله
  '0469': ['nikah', 'العيب والتدليس والمهر'],          // خيار العيب في الزواج
  '02096': ['qada', 'القصاص والديات'],                 // دية الجنين
  '02103': ['nudhur', ''],                             // نذر الزوجة
  '0314': ['other', ''], '0730': ['other', ''], '02081': ['other', ''], '02130': ['other', ''],  // الأحكام الشرعيّة، النيّة، التزاحم، ترك الواجبات
};

const DIGITS = s => String(s || '').replace(/[٠-٩]/g, d => '٠١٢٣٤٥٦٧٨٩'.indexOf(d)).replace(/[۰-۹]/g, d => '۰۱۲۳۴۵۶۷۸۹'.indexOf(d));
const QA_TOPIC_RE = /^\/([a-z]+)\/qa\/(0\d+)\/?$/;
const QA_ITEM_RE = /^\/([a-z]+)\/qa\/([1-9]\d*)\/?$/;
const Q_LABEL = /^\s*(?:السؤال|سؤال|پرسش|سوال|Question|Soru|Sual)\s*:\s*/i;
const A_LABEL = /(^|\n)\s*(?:الجواب|جواب|پاسخ|Answer|Réponse|Cevap|Cavab)\s*:\s*/i;
const QA_LBL = {
  arabic: ['السؤال', 'الجواب'], persian: ['پرسش', 'پاسخ'], urdu: ['سوال', 'جواب'], english: ['Question', 'Answer'],
  azari: ['Sual', 'Cavab'], turkish: ['Soru', 'Cevap'], french: ['Question', 'Réponse'],
};
const QA_TITLE = { arabic: 'الاستفتاءات', persian: 'پرسش و پاسخ', urdu: 'سوال و جواب', english: 'Questions & Answers', azari: 'Suallar və cavablar', turkish: 'Sorular ve Cevaplar', french: 'Questions et réponses' };
function parseQaIndex(doc, lang) {
  const seen = new Set(), topics = [];
  doc.querySelectorAll('a[href]').forEach(a => {
    const m = pathOf(a.getAttribute('href')).match(QA_TOPIC_RE); if (!m || m[1] !== lang || seen.has(m[2])) return;
    const t = oneLine(a.textContent); if (!t) return;
    seen.add(m[2]);
    const n = +(DIGITS(a.getAttribute('title') || '').match(/\d+/) || [0])[0];
    topics.push({ id: m[2], t, n });
  });
  return topics;
}
/* the site's own layout: div.one-qa › a.qa-num + span#q{ID} (السؤال …, div.b الجواب …, span.disn sistani.org/ID) */
function parseQaBlocks(doc, lang) {
  const blocks = doc.querySelectorAll('.one-qa');
  if (!blocks.length) return null;
  const items = [];
  for (const b of blocks) {
    const span = b.querySelector('span[id^="q"]');
    let id = span ? +span.id.slice(1) : 0;
    if (!id) { const a = b.querySelector('a[href]'); const m = a && pathOf(a.getAttribute('href')).match(QA_ITEM_RE); id = m ? +m[2] : 0; }
    if (!id || !span) return null;                       // not the layout we know: use the general reader
    const c = span.cloneNode(true);
    c.querySelectorAll('.disn, script, style').forEach(e => e.remove());
    const ans = c.querySelector('div.b'); if (ans) ans.remove();
    const q = nodesToText([c]).replace(Q_LABEL, '').trim();
    const a = ans ? nodesToText([ans]).replace(/^\s*(?:الجواب|جواب|پاسخ|Answer|Réponse|Cevap|Cavab)\s*:\s*/i, '').trim() : '';
    if (q || a) items.push({ id, q, a });
  }
  return items.length ? items : null;
}
function qaMorePages(links, lang, tid) {
  const here = `/${lang}/qa/${tid}`;
  const more = links.map(a => a.getAttribute('href')).filter(h => {
    let u; try { u = new URL(h, location.origin); } catch (e) { return false; }
    const p = decodeURIComponent(u.pathname).replace(/\/$/, '');
    return (p === here && u.search) || (p.startsWith(here + '/') && /^\/\d+$/.test(p.slice(here.length)) && !QA_ITEM_RE.test(p));
  }).map(h => { const u = new URL(h, location.origin); return u.pathname + u.search; });
  return Array.from(new Set(more));
}
/* one topic page → [{ id, q, a }] plus links to further pages of the same topic, if the site ever splits one */
function parseQaTopic(html, lang, tid) {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const links = Array.from(doc.querySelectorAll('a[href]'));
  const exact = parseQaBlocks(doc, lang);
  if (exact) return { items: exact, more: qaMorePages(links, lang, tid), ok: true };
  const qlinks = links.filter(a => { const m = pathOf(a.getAttribute('href')).match(QA_ITEM_RE); return m && m[1] === lang && /^[\s\d٠-٩۰-۹]*$/.test(a.textContent); });
  if (!qlinks.length) return { items: [], more: [], ok: !!doc.querySelector('a[href*="/qa/"]') };
  // the smallest element holding every question
  let scope = qlinks[0].parentNode;
  while (scope && !qlinks.every(a => scope.contains(a))) scope = scope.parentNode;
  while (scope && scope.parentNode && scope !== doc.body && !A_LABEL.test(scope.textContent)) scope = scope.parentNode;   // a single question: widen to its answer
  scope = (scope || doc.body).cloneNode(true);
  scope.querySelectorAll('a[href]').forEach(a => {
    const p = pathOf(a.getAttribute('href'));
    const m = p.match(QA_ITEM_RE);
    if (m && m[1] === lang && /^[\s\d٠-٩۰-۹]*$/.test(a.textContent)) a.replaceWith(doc.createTextNode(`\n\uE010${m[2]}\uE011\n`));
    else if (/send-question/.test(p)) a.remove();
  });
  scope.querySelectorAll('form, input, select, button, script, style').forEach(e => e.remove());
  const text = nodesToText([scope]);
  const parts = text.split(/\uE010(\d+)\uE011/);
  const items = [];
  for (let k = 1; k < parts.length; k += 2) {
    const id = parts[k];
    let body = parts[k + 1] || '';
    const ref = body.search(new RegExp(`(^|\\n)\\s*(?:www\\.)?sistani\\.(?:org|com)/${id}\\b`));
    if (ref >= 0) body = body.slice(0, ref);
    body = body.trim();
    const am = body.match(A_LABEL);
    let q = body, a = '';
    if (am) { q = body.slice(0, am.index); a = body.slice(am.index + am[0].length); }
    q = q.replace(Q_LABEL, '').trim(); a = a.trim();
    if (q || a) items.push({ id: +id, q, a });
  }
  return { items, more: qaMorePages(links, lang, tid), ok: true };
}

/* classification (deterministic): rules by language, then the user's own moves */
const QA_RULES = { arabic: QA_RULES_AR };
const QA_PINS = { arabic: QA_IDS_AR };
const QA_CAT_NAME = Object.fromEntries(QA_CATS);
const QA_RULE_CACHE = {};
function qaRules(lang) {
  if (QA_RULE_CACHE[lang]) return QA_RULE_CACHE[lang];
  const R = (QA_RULES[lang] || []).map(([c, s, p, pre], k) => ({ c, s, k, pre: !!pre, re: new RegExp(norm(p)) }));
  const secKeyOf = (c, s) => { const r = R.find(x => x.c === c && x.s === s && !x.pre) || R.find(x => x.c === c && x.s === s); return r ? r.k : 9999; };
  return (QA_RULE_CACHE[lang] = { R, secKeyOf });
}
const QA = { lang: null, idx: {}, moves: {}, sel: new Set(), open: new Set(), edit: false };
function classifyTopic(lang, tp) {
  const { R, secKeyOf } = qaRules(lang);
  const mv = (QA.moves[lang] || {})[tp.id];
  if (mv && QA_CAT_NAME[mv]) return { c: mv, s: '', k: 9000, sk: 9000, moved: true };
  const pin = (QA_PINS[lang] || {})[tp.id];
  if (pin) return { c: pin[0], s: pin[1], k: secKeyOf(pin[0], pin[1]), sk: secKeyOf(pin[0], pin[1]) };
  const t = norm(tp.t), r = R.find(x => x.re.test(t));
  if (!r) return { c: 'other', s: '', k: 9999, sk: 9999 };
  const sk = secKeyOf(r.c, r.s);
  return { c: r.c, s: r.s, k: r.pre ? sk : r.k, sk };
}
/* the tree: categories → sections → topics; topics with the same title (or the same words) are joined */
function qaTree(lang) {
  const I = QA.idx[lang]; if (!I) return [];
  const cats = {};
  const wordKey = t => norm(t).replace(/[()«»\-–ـ:،,]/g, ' ').split(/\s+/).filter(Boolean).map(w => w.replace(/^(ال|و)/, '')).sort().join(' ');
  I.topics.forEach((tp, order) => {
    const c = classifyTopic(lang, tp);
    const cat = cats[c.c] = cats[c.c] || { c: c.c, name: QA_CAT_NAME[c.c] || c.c, secs: {} };
    const sec = cat.secs[c.s] = cat.secs[c.s] || { s: c.s, sk: c.sk, nodes: [] };
    const wk = wordKey(tp.t);
    const same = sec.nodes.find(n => n.wk === wk);
    if (same) { same.ids.push(tp.id); same.n += tp.n; if (norm(tp.t) !== norm(same.t)) same.alt.push(tp.t); return; }
    sec.nodes.push({ key: tp.id, ids: [tp.id], t: tp.t, alt: [], n: tp.n, k: c.k, order, wk, moved: c.moved });
  });
  return QA_CATS.map(([k]) => cats[k]).concat(Object.values(cats).filter(x => !QA_CAT_NAME[x.c])).filter(Boolean).map(cat => {
    const secs = Object.values(cat.secs).sort((a, b) => a.sk - b.sk);
    secs.forEach(s => s.nodes.sort((a, b) => a.k - b.k || a.order - b.order));
    const nodes = secs.flatMap(s => s.nodes);
    return { c: cat.c, name: cat.name, secs, topics: nodes.length, n: nodes.reduce((a, x) => a + x.n, 0) };
  });
}
async function loadQaIndex(lang, fresh) {
  if (!fresh && QA.idx[lang]) return QA.idx[lang];
  if (!fresh) { const c = await IDB.get('kv', 'qaidx:' + lang); if (c && c.topics && c.topics.length) return (QA.idx[lang] = c); }
  const html = await getHTML(`/${lang}/qa/`);
  if (!html) throw new Error('لم توجد صفحة الاستفتاءات لهذه اللغة');
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const topics = parseQaIndex(doc, lang);
  if (!topics.length) throw new Error('لم أجد مواضيع في صفحة الاستفتاءات');
  const tm = DIGITS(doc.body ? doc.body.textContent : '').match(/(?:عدد الأسئلة|تعداد|Number of questions)[^\d]{0,12}(\d+)/i);
  const c = { date: today(), topics, total: tm ? +tm[1] : topics.reduce((a, x) => a + x.n, 0) };
  await IDB.set('kv', 'qaidx:' + lang, c);
  return (QA.idx[lang] = c);
}
async function loadMoves() { try { QA.moves = (await IDB.get('kv', 'qaMoves')) || {}; } catch (e) { QA.moves = {}; } }
const saveMoves = () => IDB.set('kv', 'qaMoves', QA.moves);

/* ───────── الاستفتاءات: UI ───────── */
let qaBusy = false;
async function openQa(fresh) {
  if (!QA.lang) QA.lang = S.qaLang || pageLang() || 'arabic';
  $('#qaLangs').innerHTML = LANGS.map(([k, n]) => `<button data-qalang="${k}" aria-pressed="${QA.lang === k}">${esc(n)}</button>`).join('');
  if (qaBusy) return;
  const lang = QA.lang;
  if (!QA.idx[lang] || fresh) $('#qaTree').innerHTML = '<div class="empty" style="margin:8px">جارٍ قراءة مواضيع الاستفتاءات من الموقع…</div>';
  qaBusy = true;
  try {
    const old = QA.idx[lang];
    await loadQaIndex(lang, fresh);
    if (fresh && old) {
      const was = Object.fromEntries(old.topics.map(t => [t.id, t.n]));
      const nw = QA.idx[lang].topics.filter(t => !(t.id in was)).length, ch = QA.idx[lang].topics.filter(t => t.id in was && was[t.id] !== t.n).length;
      toast(`حُدّث الفهرس: ${nw} موضوعاً جديداً، و${ch} موضوعاً تغيّر عدد أسئلته.`, 'ok');
      log(`تحديث فهرس الاستفتاءات (${LANG_NAME[lang]}): ${nw} جديد، ${ch} متغيّر.`, 's');
    }
  } catch (e) { $('#qaTree').innerHTML = `<div class="empty" style="margin:8px">تعذّرت القراءة: ${esc(e.message)}</div>`; qaBusy = false; return; }
  qaBusy = false;
  if (QA.lang === lang) renderQa(false);
}
let qaRows = [];
function qaNodeState(ids) { let n = 0; ids.forEach(i => { if (QA.sel.has(i)) n++; }); return n === 0 ? 'false' : n === ids.length ? 'true' : 'mixed'; }
function renderQa(keepScroll) {
  const lang = QA.lang, I = QA.idx[lang], box = $('#qaTree'); if (!I) return;
  const tree = qaTree(lang), ruled = !!QA_RULES[lang];
  const prev = box.querySelector('.toc'); const top = prev ? prev.scrollTop : 0;
  const words = norm($('#qaQ').value).split(/\s+/).filter(Boolean);
  const hit = node => !words.length || words.every(w => norm(node.t + ' ' + node.alt.join(' ')).includes(w));
  const catOpts = QA_CATS.map(([k, n]) => `<option value="${k}">${esc(n)}</option>`).join('');
  qaRows = []; let html = '';
  for (const cat of tree) {
    const nodes = cat.secs.flatMap(s => s.nodes).filter(hit); if (!nodes.length) continue;
    const ids = nodes.flatMap(x => x.ids), open = words.length || QA.open.has(cat.c);
    html += `<div class="qcat"><button class="car" data-car="${cat.c}" aria-expanded="${!!open}" title="${open ? 'طيّ' : 'توسيع'}">${open ? '▾' : '◂'}</button><button class="gh" role="checkbox" data-qc="${cat.c}" aria-checked="${qaNodeState(ids)}"><span class="box"></span><span class="t">${esc(cat.name)}</span><span class="pg">${subjTxt(nodes.length)} · ${qTxt(nodes.reduce((a, x) => a + x.n, 0))}</span></button></div>`;
    if (!open) continue;
    for (const sec of cat.secs) {
      const sn = sec.nodes.filter(hit); if (!sn.length) continue;
      if (sec.s) html += `<button class="gs" role="checkbox" data-qs="${esc(cat.c + '|' + sec.s)}" aria-checked="${qaNodeState(sn.flatMap(x => x.ids))}" style="padding-right:26px"><span class="box"></span><span class="t">${esc(sec.s)}</span><span class="pg">${sn.reduce((a, x) => a + x.n, 0)}</span></button>`;
      for (const x of sn) {
        qaRows.push(x.ids);
        const alt = x.alt.length ? ` <span class="crumb" style="display:inline">(مع: ${esc(x.alt.join('، '))})</span>` : '';
        const mv = QA.edit ? `<select class="mv" data-mv="${esc(x.ids.join(','))}" title="نقل إلى باب آخر">${catOpts.replace(`value="${cat.c}"`, `value="${cat.c}" selected`)}</select>` : '';
        html += `<div class="qrow"><button role="checkbox" data-qt="${esc(x.ids.join(','))}" aria-checked="${qaNodeState(x.ids)}" style="padding-right:${sec.s ? 44 : 30}px"><span class="box"></span><span class="t">${esc(x.t)}${alt}${x.moved ? ' <span class="crumb" style="display:inline">(نُقل يدوياً)</span>' : ''}</span><span class="pg">${x.n}</span></button>${mv}</div>`;
      }
    }
  }
  box.innerHTML = `<div class="toc qtoc${RTL.has(lang) ? '' : ' ltr'}">${html || '<div class="empty" style="margin:8px">لا مواضيع مطابقة.</div>'}</div>`;
  if (keepScroll) box.querySelector('.toc').scrollTop = top;
  const selN = I.topics.filter(t => QA.sel.has(t.id)), q = selN.reduce((a, x) => a + x.n, 0);
  $('#qaStat').textContent = `${subjTxt(I.topics.length)} و${qTxt(I.total)} في قسم ${LANG_NAME[lang]}${ruled ? `، مصنّفة على ${babTxt(tree.length)}` : ' (لا تصنيف تلقائياً لهذه اللغة بعد: انقلها إلى الأبواب يدوياً، أو استخرجها بترتيب الموقع)'}. الفهرس بتاريخ ${I.date}.`;
  $('#qaSelInfo').textContent = selN.length ? `المحدّد: ${subjTxt(selN.length)}، ${qTxt(q)}.` : 'لم يُحدَّد شيء بعد.';
}
const qaIdsOfCat = c => qaTree(QA.lang).filter(x => x.c === c).flatMap(x => x.secs.flatMap(s => s.nodes.flatMap(n => n.ids)));
$('#qaTree').addEventListener('click', e => {
  const car = e.target.closest('[data-car]');
  if (car) { const c = car.dataset.car; QA.open.has(c) ? QA.open.delete(c) : QA.open.add(c); renderQa(true); return; }
  const toggle = ids => { const on = qaNodeState(ids) !== 'true'; ids.forEach(i => on ? QA.sel.add(i) : QA.sel.delete(i)); renderQa(true); };
  const c = e.target.closest('[data-qc]'); if (c) { toggle(qaIdsOfCat(c.dataset.qc)); return; }
  const s = e.target.closest('[data-qs]');
  if (s) { const [cc, ss] = s.dataset.qs.split('|'); const cat = qaTree(QA.lang).find(x => x.c === cc); const sec = cat && cat.secs.find(x => x.s === ss); if (sec) toggle(sec.nodes.flatMap(n => n.ids)); return; }
  const t = e.target.closest('[data-qt]'); if (t) toggle(t.dataset.qt.split(','));
});
$('#qaTree').addEventListener('change', async e => {
  const m = e.target.closest('[data-mv]'); if (!m) return;
  const lang = QA.lang; QA.moves[lang] = QA.moves[lang] || {};
  m.dataset.mv.split(',').forEach(id => { QA.moves[lang][id] = m.value; });
  await saveMoves(); QA.open.add(m.value); renderQa(true);
});
$('#qaLangs').addEventListener('click', e => {
  const b = e.target.closest('[data-qalang]'); if (!b) return;
  QA.lang = b.dataset.qalang; S.qaLang = QA.lang; saveSettings(); QA.sel.clear(); openQa();
});
let qaQTimer;
$('#qaQ').addEventListener('input', () => { clearTimeout(qaQTimer); qaQTimer = setTimeout(() => renderQa(false), 150); });
$('#qaAll').onclick = () => { const I = QA.idx[QA.lang]; if (!I) return; const words = norm($('#qaQ').value).split(/\s+/).filter(Boolean);
  I.topics.forEach(t => { if (!words.length || words.every(w => norm(t.t).includes(w))) QA.sel.add(t.id); }); renderQa(true); };
$('#qaNone').onclick = () => { QA.sel.clear(); renderQa(true); };
$('#qaExpand').onclick = () => { qaTree(QA.lang).forEach(c => QA.open.add(c.c)); renderQa(true); };
$('#qaCollapse').onclick = () => { QA.open.clear(); renderQa(false); };
$('#qaRefresh').onclick = () => openQa(true);
$('#qaEdit').onchange = () => { QA.edit = $('#qaEdit').checked; $('#qaResetMv').hidden = !QA.edit; renderQa(true); };
$('#qaResetMv').onclick = async () => {
  const n = Object.keys(QA.moves[QA.lang] || {}).length; if (!n) { toast('لا نقل يدوياً في هذه اللغة.', 'info'); return; }
  if (!(await ask(`إلغاء ${n} من النقل اليدوي والرجوع إلى التصنيف التلقائي؟`, 'إلغاء النقل'))) return;
  delete QA.moves[QA.lang]; await saveMoves(); renderQa(true);
};

/* ───────── الاستفتاءات: the extraction job ───────── */
/* a snapshot of the tree with only the chosen topics, so later moves do not change a job already queued */
function qaPlan(lang, sel) {
  return qaTree(lang).map((cat, ci) => ({ c: cat.c, name: cat.name, ci,
    secs: cat.secs.map(s => ({ s: s.s, nodes: s.nodes.filter(n => n.ids.some(i => sel.has(i))).map(n => ({ t: n.t, ids: n.ids.filter(i => sel.has(i)), n: n.n })) })).filter(s => s.nodes.length) }))
    .filter(c => c.secs.length);
}
$('#qaStartAll').onclick = async () => {
  const I = QA.idx[QA.lang];
  if (!I) { toast('انتظر حتى تُقرأ مواضيع الاستفتاءات.', 'info'); return; }
  const split = { perCat: 'ملف لكل باب', perTopic: 'مجلد لكل باب وملف لكل موضوع', single: 'ملف واحد' }[S.qaSplit];
  if (!(await ask(`استخراج كل الاستفتاءات: ${qTxt(I.total)} في ${subjTxt(I.topics.length)} (${split}).\nكل موضوع يُجلب من الموقع من جديد، ومنه ما جُلب سابقاً.`, 'ابدأ', false))) return;
  I.topics.forEach(t => QA.sel.add(t.id)); $('#qaQ').value = ''; renderQa(true);
  qaStart(true, true);
};
$('#qaStart').onclick = () => qaStart(false);
async function qaStart(confirmed, fresh) {
  const lang = QA.lang, I = QA.idx[lang];
  if (!I || !QA.sel.size) { toast('<b>حدّد مواضيع أولاً</b> من الشجرة.', 'err'); return; }
  if (!(await destReady())) return;
  const plan = qaPlan(lang, QA.sel), nT = plan.reduce((a, c) => a + c.secs.reduce((b, s) => b + s.nodes.reduce((d, n) => d + n.ids.length, 0), 0), 0);
  const counts = Object.fromEntries(I.topics.map(t => [t.id, t.n]));
  const nQ = plan.reduce((a, c) => a + c.secs.reduce((b, s) => b + s.nodes.reduce((d, n) => d + n.ids.reduce((e, i) => e + (counts[i] || 0), 0), 0), 0), 0);
  const o = JSON.parse(JSON.stringify(S));
  const all = QA.sel.size === I.topics.length;
  const desc = all ? `كل الاستفتاءات (${babTxt(plan.length)}، ${qTxt(nQ)})` : plan.length === 1 ? `باب «${plan[0].name}» (${subjTxt(nT)}، ${qTxt(nQ)})` : `${babTxt(plan.length)}، ${subjTxt(nT)}، ${qTxt(nQ)}`;
  const title = `${QA_TITLE[lang]} (${LANG_NAME[lang]})`;
  addJobs([{
    jid: Date.now().toString(36) + Math.random().toString(36).slice(2, 6), kind: 'qa', unit: 'موضوعاً',
    book: { lang, id: 'qa', title, pdf: '', secs: null }, qa: { plan, counts, fresh: fresh ? Date.now() : 0 }, series: null,
    spec: { scope: 'qa' }, o, name: title, desc, dest: o.dest, dirHandle: o.dest === 'folder' ? state.dirHandle : null,
    dirName: o.dest === 'folder' && state.dirHandle ? state.dirHandle.name : '', status: 'waiting', done: 0, total: 0, failed: [], added: new Date().toISOString(),
  }]);
}
const qaKey = (lang, tid) => `qa|${lang}|${tid}`;
async function fetchQaTopic(lang, tid, retries) {
  const first = `/${lang}/qa/${tid}/`, seen = new Set([first]), queue = [first], items = [], ids = new Set();
  while (queue.length && seen.size <= 60) {
    const p = queue.shift();
    const html = await getHTML(p, retries);
    if (html == null) { if (p === first) return { items: [], gone: true }; continue; }
    const r = parseQaTopic(html, lang, tid);
    if (!r.ok) throw new Error('وصلت صفحة لا تحوي الاستفتاءات (ربما انشغال الموقع)، ستُعاد لاحقاً');
    r.items.forEach(x => { if (!ids.has(x.id)) { ids.add(x.id); items.push(x); } });
    r.more.forEach(m => { if (!seen.has(m)) { seen.add(m); queue.push(m); } });
  }
  return { items };
}
async function runQaJob(job) {
  const lang = job.book.lang, o = job.o, P = job.qa.plan;
  const cancelled = () => state.cancelJid === job.jid || state.stopAll;
  const tids = Array.from(new Set(P.flatMap(c => c.secs.flatMap(s => s.nodes.flatMap(n => n.ids)))));
  const todo = [];
  const fresh = job.qa.fresh || 0;   // «استخراج الكل»: everything is fetched again; only what this same job already fetched (before a stop or a retry) is kept
  for (const t of tids) { const c = await IDB.get('secs', qaKey(lang, t));
    if (fresh ? !(c && c.at >= fresh) : (!c || (job.qa.counts[t] != null && c.n !== job.qa.counts[t]))) todo.push(t); }
  job.total = tids.length; job.done = tids.length - todo.length; job.fromCache = job.done;
  log(`بدء: ${job.book.title} — ${job.desc} — ${subjTxt(tids.length)}${job.done ? `، منها ${job.done} ${fresh ? 'جُلبت في هذه المهمة قبل التوقف' : 'محفوظة مسبقاً'}` : ''}${fresh ? ' — جلب كامل من جديد' : ''}.`);
  let at = 0, lastSave = 0;
  const upd = () => {
    const r = meter.rate(); job.eta = r ? fmtTime((job.total - job.done) / r) : 'يُحسب بعد بضعة مواضيع';
    status(`<b>${esc(job.book.title)}</b>: ${job.done} / ${job.total} موضوعاً — المتبقي ${job.eta}`, job.total ? job.done / job.total * 100 : 0);
    if (Date.now() - lastSave > 3000) { lastSave = Date.now(); renderQueue(); }
  };
  upd();
  const worker = async () => {
    while (!cancelled()) {
      while (state.paused && !cancelled()) await sleep(300);
      if (at >= todo.length) return;
      const t = todo[at++];
      try {
        const r = await fetchQaTopic(lang, t, o.retries);
        const expect = job.qa.counts[t];
        if (!r.gone && expect && r.items.length < expect) log(`تنبيه: الموضوع ${t} فيه ${r.items.length} من ${expect} سؤالاً بحسب الفهرس.`, 'e');
        await IDB.set('secs', qaKey(lang, t), { n: expect != null ? expect : r.items.length, items: r.items, date: today(), at: Date.now(), gone: !!r.gone });
        job.done++; job.fetchedNow++; meter.tick(); upd();
      } catch (e) { job.failed.push(t); log(`✗ الموضوع ${t}: ${e.message}`, 'e'); }
      if (o.delayMs) await sleep(o.delayMs);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(8, o.workers)) }, worker));
  return cancelled();
}
/* text of the chosen Q&As: باب → قسم → موضوع → numbered questions; a question already written appears once */
async function buildQaFiles(job) {
  const lang = job.book.lang, o = job.o, P = job.qa.plan, [QL, AL] = QA_LBL[lang] || QA_LBL.arabic;
  const recs = await IDB.prefix('secs', `qa|${lang}|`);
  const itemsOf = ids => ids.flatMap(t => { const r = recs.get(qaKey(lang, t)); return r ? r.items : []; });
  const firstAt = new Map();          // question id → where it was written first
  const sep = o.blankLine ? '\n\n' : '\n';
  let total = 0, dups = 0;
  const topicText = (node, where) => {
    const out = [`===== ${node.t} =====`]; let k = 0;
    for (const it of itemsOf(node.ids)) {
      if (o.qaDedupe && firstAt.has(it.id)) { dups++; out.push(`[${it.id}] انظر: ${firstAt.get(it.id)}`); continue; }
      if (!firstAt.has(it.id)) firstAt.set(it.id, where + ' / ' + node.t);
      k++; total++;
      const q = cleanStr(it.q, lang, o), a = cleanStr(it.a, lang, o);
      out.push(`${o.qaNumber ? `(${k}) ` : ''}${QL}: ${q}\n${AL}: ${a}${o.qaIds ? `\n[sistani.org/${it.id}]` : ''}`);
    }
    if (!k && out.length === 1) out.push('[لا أسئلة محفوظة لهذا الموضوع]');
    return out.join(sep);
  };
  const secText = (sec, catName) => (sec.s ? `######## ${sec.s} ########${sep}` : '') + sec.nodes.map(n => topicText(n, catName)).join(sep + '\n');
  const head = desc => o.header ? `${QA_TITLE[lang]} — ${AUTHOR[lang] || ''}\n${desc}\nالمصدر: ${location.origin}/${lang}/qa/\nتاريخ الاستخراج: ${today()}\n\n` : '';
  const files = [], jsonl = [];
  const num2 = (i, n) => String(i + 1).padStart(String(n).length < 2 ? 2 : String(n).length, '0');
  if (o.qaSplit === 'single') {
    const body = P.map(c => `############ ${c.name} ############${sep}` + c.secs.map(s => secText(s, c.name)).join(sep + '\n')).join(sep + '\n\n');
    files.push([capName(job.name, 100) + '.txt', finalize(head(job.desc) + body, o), 'qa.txt']);
  } else if (o.qaSplit === 'perTopic') {
    P.forEach(c => {
      const nodes = c.secs.flatMap(s => s.nodes.map(n => [s, n]));
      nodes.forEach(([s, n], k) => files.push([capName(`${num2(c.ci, 20)} - ${c.name}`, 60) + '/' + capName(`${num2(k, nodes.length)} - ${n.t}`, 80) + '.txt',
        finalize(head(`الباب: ${c.name}${s.s ? '\nالقسم: ' + s.s : ''}`) + topicText(n, c.name), o), `${num2(c.ci, 20)}/${num2(k, nodes.length)}.txt`]));
    });
  } else {
    P.forEach(c => files.push([capName(`${num2(c.ci, 20)} - ${c.name}`, 90) + '.txt',
      finalize(head(`الباب: ${c.name}`) + c.secs.map(s => secText(s, c.name)).join(sep + '\n'), o), `${num2(c.ci, 20)}.txt`]));
  }
  if (o.qaJsonl) {
    const seen = new Set();
    P.forEach(c => c.secs.forEach(s => s.nodes.forEach(n => itemsOf(n.ids).forEach(it => {
      if (seen.has(it.id)) return; seen.add(it.id);
      jsonl.push(JSON.stringify({ id: it.id, lang, bab: c.name, qism: s.s || null, topic: n.t, q: cleanStr(it.q, lang, o), a: cleanStr(it.a, lang, o), url: `https://www.sistani.org/${lang}/qa/${it.id}/` }));
    }))));
    files.push(['qa-data.jsonl', jsonl.join('\n') + '\n', 'qa.jsonl']);
  }
  return { files, total, dups };
}

/* ───────── init ───────── */
bindSettings(); applyFolds(); refreshUI(); restoreDir().then(updateSums); renderQueue();
(async () => {
  try {
    state.history = (await IDB.get('kv', 'history')) || [];
    const q = (await IDB.get('kv', 'queue')) || [];
    q.forEach(j => { if (j.status === 'running') j.status = 'waiting'; });
    state.queue = q;
  } catch (e) { log('تعذّر قراءة البيانات المحفوظة: ' + e.message, 'e'); }
  renderHistory(); renderQueue();
  const waiting = state.queue.filter(j => j.status === 'waiting').length;
  status(waiting ? `في قائمة الانتظار ${waiting} من المرة السابقة. اضغط «تشغيل القائمة» في تبويب قائمة الانتظار.` : 'جاهز.');
  await loadMoves();
  const lang = pageLang();
  if (/^\/[a-z]+\/qa(\/|$)/.test(location.pathname)) { QA.lang = lang || 'arabic'; showTab('qa'); return; }
  try { if (lang) await loadCatalog(lang); } catch (e) {}
  const r = parseRef(location.href);
  if (r) {
    $('#ref').value = location.href;
    await loadBook(location.href);
    if (r.sid && state.book) {                      // the section open in this tab is shown in the preview as it is
      const here = sectionFrom(document), i = prep(state.book).secs.findIndex(s => s.sid === r.sid);
      if (here && i >= 0) { state.preview = { i, rec: here }; renderPreview(); }
    }
  } else if (/\/book\/fatwa\/?$/.test(location.pathname)) { if (lang) S.catLang = lang; showTab('cat'); }
  else msg('افتح صفحة أي كتاب، أو اكتب رقمه، أو اختره من «فهرس الكتب».');
})();
log('الأداة جاهزة — الإصدار ' + VERSION + (EXT ? ' (إضافة Chrome)' : ''));
sleep(10).then(() => { if (TIMER.mode !== 'worker') log('تنبيه: مؤقت الخلفية غير متاح هنا، فقد يبطؤ العمل إذا كان التبويب في الخلفية.', 'e'); });

})();
