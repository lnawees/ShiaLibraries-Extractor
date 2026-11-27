(() => {
'use strict';
const VERSION = (() => { try { return chrome.runtime.getManifest().version; } catch (e) { return '3.6.1'; } })();
const APP = 'مستخرج النصوص (مكتبة أهل البيت)';

/* ───────── single instance / upgrade over an older version ───────── */
if (window.__ablibTool) {
  if (window.__ablibTool.version === VERSION) { window.__ablibTool.toggle(); return; }
  try { window.__ablibTool.destroy && window.__ablibTool.destroy(); } catch (e) {}
  const old = document.getElementById('ablib-tool-host'); if (old) old.remove();
  delete window.__ablibTool;
}
const HOST_OK = /(^|\.)ablibrary\.net$/.test(location.hostname) || /^(localhost|127\.0\.0\.1)$/.test(location.hostname);
/* running as the Chrome extension? (content-script world has chrome.runtime.id) */
const EXT = !!(typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.id);
const extMsg = m => new Promise(res => {
  try { chrome.runtime.sendMessage(m, r => { const err = chrome.runtime.lastError; res(err ? { ok: false, error: err.message } : (r || { ok: false, error: 'no reply' })); }); }
  catch (e) { res({ ok: false, error: e.message }); }
});
if (!HOST_OK) { alert('افتح أي صفحة من مكتبة أهل البيت (ablibrary.net) أولاً، ثم اضغط زر الأداة مرة أخرى.'); return; }
const SITE = 'https://ablibrary.net';
/* ───────── storage ───────── */
const IDB = {
  _db: null,
  open() {
    return this._db || (this._db = new Promise((res, rej) => {
      const r = indexedDB.open('ablib-tool', 1);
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
  workers: 4, delayMs: 50, retries: 4, batch: 25, _v: 1,
  folds: { save: false, fmt: false, net: false },
};
let S;
try { S = Object.assign({}, DEFAULTS, JSON.parse(localStorage.getItem('ablib-settings') || '{}')); } catch (e) { S = Object.assign({}, DEFAULTS); }
const saveSettings = () => { try { localStorage.setItem('ablib-settings', JSON.stringify(S)); } catch (e) {} };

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

/* ───────── protobuf (only the messages this tool needs) ───────── */
const UTF8 = new TextDecoder('utf-8'), ENC = new TextEncoder();
/* field number → [name, type, repeated]; type: 's' string, 'i' int, 'b' bool, or a message schema */
const PB = {};
PB.Category = { 1: ['id', 's'], 2: ['parentId', 's'], 3: ['name', 's'], 4: ['weight', 'i'] };
PB.Category[6] = ['children', PB.Category, 1];
PB.Contributor = { 1: ['id', 's'], 2: ['name', 's'], 3: ['era', 's'] };
PB.Contribution = { 1: ['id', 's'], 2: ['slug', 's'], 3: ['title', 's'] };
PB.BookContributor = { 5: ['contributor', PB.Contributor], 6: ['role', PB.Contribution], 7: ['displayName', 's'] };
PB.Publisher = { 1: ['id', 's'], 2: ['name', 's'] };
PB.Language = { 1: ['id', 's'], 2: ['name', 's'] };
PB.File = { 2: ['filename', 's'], 4: ['size', 'i'], 5: ['url', 's'] };
PB.BookAttachment = { 3: ['context', 'i'], 5: ['file', PB.File] };
PB.Book = { 1: ['id', 's'], 2: ['title', 's'], 3: ['volumeNumber', 'i'], 4: ['volumeLabel', 's'], 5: ['isbn', 's'], 6: ['pagesCount', 'i'],
  8: ['languages', PB.Language, 1], 9: ['categories', PB.Category, 1], 10: ['contributors', PB.BookContributor, 1], 11: ['publisher', PB.Publisher],
  16: ['attachments', PB.BookAttachment, 1], 18: ['source', 'i'], 21: ['printery', 's'], 22: ['printingBatchNo', 's'], 23: ['printYear', 's'] };
PB.Pagination = { 1: ['currentPage', 'i'], 2: ['perPage', 'i'], 3: ['totalPages', 'i'], 4: ['totalItems', 'i'] };
PB.ListResponse = { 1: ['books', PB.Book, 1], 2: ['pagination', PB.Pagination] };
PB.DetailsResponse = { 1: ['book', PB.Book] };
PB.CategoryListResponse = { 1: ['categories', PB.Category, 1] };
PB.PageContentRef = { 1: ['id', 's'], 6: ['title', 's'], 7: ['pageNumber', 'i'], 8: ['pageLabel', 's'], 11: ['weight', 'i'] };
PB.PageContentRef[13] = ['children', PB.PageContentRef, 1];
PB.TocResponse = { 1: ['items', PB.PageContentRef, 1] };
PB.PageMeta = { 1: ['number', 'i'], 2: ['label', 's'] };
PB.PagesMetaResponse = { 1: ['pages', PB.PageMeta, 1] };
/* page content: a tree; the kind of each node is the field that carries its data (oneof) */
const KIND = { 11: 'footnote', 12: 'heading', 13: 'highlight', 14: 'horizontal_line', 15: 'image', 16: 'line_break', 17: 'paragraph',
  18: 'poem', 19: 'ref', 20: 'remark', 21: 'table', 22: 'table_cell', 23: 'table_row', 24: 'text' };
const KIND_DATA = { 11: { 1: ['label', 's'] }, 12: { 1: ['level', 'i'] }, 15: { 1: ['url', 's'], 2: ['caption', 's'] }, 19: { 1: ['refKind', 'i'] }, 24: { 1: ['text', 's'] } };
PB.PageContent = { 1: ['id', 's'], 6: ['pageNumber', 'i'], 7: ['weight', 'i'] };
PB.PageContent[10] = ['c', PB.PageContent, 1];
for (const f in KIND) PB.PageContent[f] = ['$' + KIND[f], KIND_DATA[f] || {}];
PB.Page = { 1: ['id', 's'], 3: ['number', 'i'], 4: ['label', 's'], 5: ['sourceNumber', 'i'], 6: ['sourceLabel', 's'], 7: ['contents', PB.PageContent, 1] };
PB.OCRToken = { 2: ['text', 's'] };
PB.OCRLine = { 4: ['tokens', PB.OCRToken, 1] };
PB.OCRBlock = { 4: ['lines', PB.OCRLine, 1] };
PB.OCRPage = { 2: ['number', 'i'], 3: ['label', 's'], 5: ['blocks', PB.OCRBlock, 1] };
PB.ContentsResponse = { 1: ['abx', { 1: ['pages', PB.Page, 1] }], 2: ['ocr', { 1: ['pages', PB.OCRPage, 1] }] };

function pbDecode(schema, buf, start = 0, end = buf.length) {
  const out = {};
  let p = start;
  const varint = () => {
    let x = 0, mul = 1, b;
    do { b = buf[p++]; x += (b & 0x7f) * mul; mul *= 128; } while (b & 0x80);
    return x;
  };
  while (p < end) {
    const key = varint(), f = Math.floor(key / 8), wt = key & 7;
    let val, s, e;
    if (wt === 0) val = varint();
    else if (wt === 2) { const n = varint(); s = p; e = p + n; p = e; }
    else if (wt === 1) { p += 8; continue; }
    else if (wt === 5) { p += 4; continue; }
    else throw new Error('protobuf: wire type ' + wt);
    const d = schema[f]; if (!d) continue;
    const [name, type, rep] = d;
    let v;
    if (type === 's') v = wt === 2 ? UTF8.decode(buf.subarray(s, e)) : '';
    else if (type === 'i' || type === 'b') {
      if (wt === 2) {                                    // packed
        const save = p; p = s; const arr = []; while (p < e) arr.push(varint()); p = save;
        if (rep) { (out[name] = out[name] || []).push(...arr); continue; }
        v = arr[arr.length - 1];
      } else v = type === 'b' ? !!val : (val > 0x7fffffff && val < 0x100000000 && type === 'i' && !rep ? val : val);
    } else v = wt === 2 ? pbDecode(type, buf, s, e) : {};
    if (rep) (out[name] = out[name] || []).push(v); else out[name] = v;
  }
  return out;
}
/* writer: fields are [number, kind, value]; kind 's' string, 'i' varint, 'I' packed varints, 'm' message (array of fields) */
function pbEncode(fields) {
  const bytes = [];
  const varint = n => { n = Math.floor(n); while (n > 127) { bytes.push((n % 128) | 128); n = Math.floor(n / 128); } bytes.push(n); };
  const lenBlock = u8 => { varint(u8.length); for (const b of u8) bytes.push(b); };
  for (const [f, kind, val] of fields) {
    if (val == null || val === '' || (Array.isArray(val) && !val.length && kind !== 'm')) continue;
    if (kind === 'i') { if (!val) continue; varint(f * 8); varint(val); }
    else if (kind === 's') { for (const one of [].concat(val)) { varint(f * 8 + 2); lenBlock(ENC.encode(one)); } }
    else if (kind === 'I') {
      const tmp = []; const v2 = n => { while (n > 127) { tmp.push((n % 128) | 128); n = Math.floor(n / 128); } tmp.push(n); };
      val.forEach(v2); varint(f * 8 + 2); lenBlock(tmp);
    } else if (kind === 'm') { for (const one of (Array.isArray(val[0]) || !val.length ? [val] : val)) { varint(f * 8 + 2); lenBlock(pbEncode(one)); } }
  }
  return Uint8Array.from(bytes);
}

/* gRPC-web frames: 1 flag byte + 4 length bytes; flag 0x80 = trailers */
function grpcFrames(u8) {
  const out = []; let i = 0;
  while (i + 5 <= u8.length) {
    const flag = u8[i], n = ((u8[i + 1] << 24) >>> 0) + (u8[i + 2] << 16) + (u8[i + 3] << 8) + u8[i + 4];
    out.push({ flag, data: u8.subarray(i + 5, i + 5 + n) }); i += 5 + n;
  }
  return out;
}
function grpcTrailers(u8) {
  const t = {};
  UTF8.decode(u8).split(/\r?\n/).forEach(l => { const k = l.indexOf(':'); if (k > 0) t[l.slice(0, k).trim().toLowerCase()] = l.slice(k + 1).trim(); });
  return t;
}

/* ───────── page text (the reader's own layout, rebuilt as plain text) ─────────
   main text; then «شرح» (remark) blocks; then «هامش» (footnote) blocks — as the site shows a page */
const nodeKind = n => { for (const k in n) if (k[0] === '$') return k.slice(1); return ''; };
function prepNode(n) {                    // { id, k, v, c } with the kind spelled out
  const k = nodeKind(n), o = { id: n.id || '', k, v: n['$' + k] || {}, c: (n.c || []).map(prepNode) };
  return o;
}
const tX = id => (id ? String(id).split('-')[0] : '');
const isRef = n => n.k === 'ref';
const TY = new Set(['paragraph', 'highlight', 'footnote', 'remark', 'heading', 'poem', 'ref']);
/* joining inline pieces like the reader (text pieces of one sentence share an id prefix and are joined as they are) */
function inlineText(list, keepLines) {
  let n = '';
  const walk = e => {
    if (e.k === 'text') { n += e.v.text || ''; return; }
    if (e.k === 'highlight') { e.c.forEach(walk); return; }
    const r = TY.has(e.k), c = keepLines && (e.k === 'paragraph' || e.k === 'ref');
    e.c.forEach((o, a) => {
      if (a > 0) { const s = e.c[a - 1]; if (o.id && s.id && tX(o.id) !== tX(s.id)) n += (!keepLines || (r && !c) || isRef(o) || isRef(s)) ? ' ' : '\n'; }
      walk(o);
    });
  };
  list.forEach((o, a) => {
    if (a > 0) {
      const s = list[a - 1];
      if (isRef(o) || isRef(s)) { if (n !== '' && !/\s$/.test(n)) n += ' '; }
      else if (o.id && s.id && tX(o.id) !== tX(s.id)) n += keepLines ? '\n' : ' ';
    }
    walk(o);
  });
  return n;
}
function single(e) {                      // one block, as the reader draws it
  switch (e.k) {
    case 'text': return e.v.text || '';
    case 'heading': return e.c.some(x => x.k === 'heading') ? e.c.map(single).join('\n') : inlineText(e.c, false);
    case 'poem': return inlineText(e.c, false);
    case 'ref': return inlineText(e.c, true);
    case 'image': return e.v.url || e.v.caption ? `[صورة${e.v.caption ? ': ' + e.v.caption : ''}]` : '';
    case 'horizontal_line': case 'line_break': return '';
    case 'table': return e.c.map(row => row.k === 'table_row' ? row.c.map(single).join(' | ') : single(row)).join('\n');
    default: return e.c.map(single).join(' ');      // paragraph, remark, footnote, highlight, …
  }
}
function groups(top) {                    // consecutive inline pieces make one line, everything else its own block
  const out = []; let cur = [];
  const flush = () => { if (cur.length) { out.push(cur.length === 1 ? single(cur[0]) : inlineText(cur, true)); cur = []; } };
  const inl = k => k === 'text' || k === 'highlight' || k === 'ref';
  top.forEach((s, i) => {
    if (inl(s.k)) {
      if (cur.length) {
        const prev = cur[cur.length - 1], j = top.indexOf(prev);
        if (!(isRef(s) || isRef(prev)) && tX(prev.id) !== tX(s.id) && j >= 0 && i === j + 1) flush();
      }
      cur.push(s);
    } else if (s.k === 'paragraph') {
      for (const e of s.c) { const t = e.id ? e : Object.assign({}, e, { id: s.id }); if (t.k === 'text' || t.k === 'highlight') cur.push(t); else { flush(); out.push(single(t)); } }
      flush();
    } else { flush(); out.push(single(s)); }
  });
  flush();
  return out;
}
const tidy = t => t.split('\n').map(l => l.replace(/[ \t\u00a0]+/g, ' ').trim()).join('\n').replace(/\n{3,}/g, '\n\n').trim();
/* RV: version of the page-text layout; pages saved by an older version are fetched again */
const RV = 2;
/* how much the page really carries, before any layout (text characters, plus images) */
function contentChars(n) { let k = 0; const w = x => { if (x.k === 'text') k += (x.v.text || '').trim().length; else if (x.k === 'image' && (x.v.url || x.v.caption)) k++; x.c.forEach(w); }; w(n); return k; }
/* k: 'text' — has text; 'blank' — the site has this page and it carries nothing; 'broken' — it carries text that was not read */
function pageText(page) {
  const rem = [], foot = [];
  const strip = (n, inRem) => {          // pull every remark and footnote out of the tree, wherever it is (footnotes inside «شرح» too)
    const c = [];
    for (const ch of n.c) {
      if (ch.k === 'footnote') foot.push(ch);
      else if (ch.k === 'remark' && !inRem) rem.push(strip(ch, true));
      else c.push(strip(ch, inRem));
    }
    return Object.assign({}, n, { c });
  };
  const top = []; let chars = 0;
  for (const n0 of page.contents || []) {
    const n = prepNode(n0); chars += contentChars(n);
    if (n.k === 'remark') rem.push(strip(n, true)); else if (n.k === 'footnote') foot.push(n); else top.push(strip(n, false));
  }
  const out = { b: tidy(groups(top).join('\n')), r: tidy(rem.map(single).join('\n')), f: tidy(foot.map(single).join('\n')), l: page.label || '', rv: RV };
  out.k = out.b || out.r || out.f ? 'text' : chars ? 'broken' : 'blank';
  return out;
}
function ocrText(page) {
  const b = (page.blocks || []).map(bl => (bl.lines || []).map(ln => (ln.tokens || []).map(t => t.text || '').join(' ')).join('\n')).join('\n\n');
  return { b: tidy(b), r: '', f: '', l: page.label || '', rv: RV, k: tidy(b) ? 'text' : 'blank' };
}

/* ───────── network: the site's own gRPC-web service ───────── */
/* adaptive pacing: every failed request slows all workers down, and the pause shrinks again as requests succeed */
const GRPC = 'https://grpc.ablibrary.net/';
const SVC = { book: 'ablibrary.services.book_service.BookService', cat: 'ablibrary.services.category_service.CategoryService' };
const NET = { penalty: 0 };
async function gunzip(u8) { return new Uint8Array(await new Response(new Blob([u8]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer()); }
/* a wait that ends early when the book is skipped or the download stopped */
async function waitUnless(ms, abort) { if (!abort) return sleep(ms); for (let t = 0; t < ms && !abort(); t += 100) await sleep(Math.min(100, ms - t)); }
async function rpc(svc, method, fields, schema, retries = S.retries, abort = null) {
  const body = pbEncode(fields), framed = new Uint8Array(5 + body.length);
  framed[1] = body.length >>> 24 & 255; framed[2] = body.length >>> 16 & 255; framed[3] = body.length >>> 8 & 255; framed[4] = body.length & 255; framed.set(body, 5);
  let err;
  for (let a = 0; a < Math.max(1, retries); a++) {
    if (abort && abort()) { const e = new Error('أُلغي الطلب'); e.aborted = true; throw e; }
    if (NET.penalty) await waitUnless(NET.penalty, abort);
    try {
      const r = await fetch(GRPC + SVC[svc] + '/' + method, {
        method: 'POST', credentials: 'omit', body: framed,
        headers: { 'content-type': 'application/grpc-web+proto', 'x-grpc-web': '1', 'x-user-agent': 'connect-es/2.1.1', 'x-language-id': 'ar' },
      });
      if (!r.ok) { const e = new Error(r.status === 403 || r.status === 429 ? `HTTP ${r.status} (الموقع رفض الطلب أو طلب التحقق؛ افتح ablibrary.net في هذا التبويب ثم أعد المحاولة)` : 'HTTP ' + r.status); e.http = r.status; throw e; }
      let st = r.headers.get('grpc-status'), gm = r.headers.get('grpc-message');
      const u8 = new Uint8Array(await r.arrayBuffer());
      let data = null;
      for (const f of grpcFrames(u8)) {
        if (f.flag & 0x80) { const t = grpcTrailers(f.data); if (t['grpc-status'] != null) st = t['grpc-status']; if (t['grpc-message']) gm = t['grpc-message']; }
        else data = f.flag & 1 ? await gunzip(f.data) : f.data;
      }
      if (st && st !== '0') { let m = gm || ''; try { m = decodeURIComponent(m); } catch (e) {} const e = new Error(`gRPC ${st}${m ? ': ' + m : ''}`); e.code = +st; throw e; }
      if (!data && !st) throw new Error('وصل رد غير مفهوم من الموقع');
      NET.penalty = Math.max(0, NET.penalty - 100);
      return pbDecode(schema, data || new Uint8Array(0));
    } catch (e) {
      if (e.code === 5) { NET.penalty = Math.max(0, NET.penalty - 100); return null; }   // NOT_FOUND
      if (e.code === 3 || e.code === 7 || e.code === 12 || e.code === 16) throw e;       // no point retrying
      if (abort && abort()) { const x = new Error('أُلغي الطلب'); x.aborted = true; throw x; }   // skipped meanwhile: leave the speed alone
      err = e;
      /* the server answered at once with its own internal error (e.g. «query pages: SQL logic error»):
         that is a fault in the site's data for this request, not overload, so it must not slow down
         every other request; one quick retry is enough */
      if (e.code === 13 || e.code === 2) { e.site = true; if (a >= 1) break; await waitUnless(1000, abort); continue; }
      NET.penalty = Math.min(8000, NET.penalty ? NET.penalty * 2 : 500); await waitUnless(1500 * (a + 1), abort);
    }
  }
  const x = new Error(err ? err.message : 'فشل الجلب');
  if (err && err.site) x.site = true;
  if (err && err.code) x.code = err.code;
  throw x;
}
const apiDetails = id => rpc('book', 'Details', [[1, 's', String(id)]], PB.DetailsResponse).then(r => r && r.book && r.book.id ? r.book : null);
const apiToc = id => rpc('book', 'TableOfContents', [[1, 's', String(id)]], PB.TocResponse);
const apiPagesMeta = id => rpc('book', 'PagesMeta', [[1, 's', String(id)]], PB.PagesMetaResponse);
const apiFromV3 = (v3, page) => rpc('book', 'FromV3', [[1, 's', String(v3)], [2, 'i', page || 0]], { 1: ['book', PB.Book], 2: ['page', { 3: ['number', 'i'] }] });
/* ListRequest: 1 page, 2 per_page, 3 sort_by (9 = id), 4 sort_dir (1 = ascending), 6 contributors [{2 name}], 15 title */
function apiList({ page = 1, perPage = 250, title = '', author = '', sortById = false, retries }) {
  const f = [[1, 'i', page], [2, 'i', perPage]];
  if (sortById) f.push([3, 'i', 9], [4, 'i', 1]);
  if (author) f.push([6, 'm', [[2, 's', author]]]);
  if (title) f.push([15, 's', title]);
  return rpc('book', 'List', f, PB.ListResponse, retries);
}
const apiCategories = () => rpc('cat', 'List', [], PB.CategoryListResponse);
/* pages of one volume (by their number in the site, 1…n); the reply also carries each page's printed number */
async function fetchPages(vid, nums, retries = S.retries, abort = null) {
  const r = await rpc('book', 'Contents', [[1, 's', String(vid)], [2, 'I', nums]], PB.ContentsResponse, retries, abort);
  const out = new Map();
  if (!r) return out;
  if (r.abx && r.abx.pages) for (const p of r.abx.pages) out.set(p.number, pageText(p));
  else if (r.ocr && r.ocr.pages) for (const p of r.ocr.pages) out.set(p.number, ocrText(p));
  return out;
}
/* raw page as decoded (for checking the text layout when something looks wrong) */
async function rawPage(vid, n) {
  const r = await rpc('book', 'Contents', [[1, 's', String(vid)], [2, 'I', [n]]], PB.ContentsResponse);
  const p = r && ((r.abx && r.abx.pages && r.abx.pages[0]) || (r.ocr && r.ocr.pages && r.ocr.pages[0]));
  return p ? (r.abx ? Object.assign({}, p, { contents: (p.contents || []).map(prepNode) }) : p) : null;
}

/* ───────── books: one «book» here is a set of volumes; each volume has its own number in the site ───────── */
const authorOf = bk => {
  const cs = bk.contributors || [];
  const a = cs.find(c => c.role && /author|writer|مؤلف|نویسنده|كاتب/i.test(`${c.role.slug || ''} ${c.role.title || ''}`)) || cs[0];
  return a ? (a.displayName || (a.contributor && a.contributor.name) || '') : '';
};
/* compact record of one volume, as kept in the catalogue */
const volRec = bk => ({
  id: String(bk.id), t: (bk.title || '').trim(), vn: bk.volumeNumber || 0, vl: (bk.volumeLabel || '').trim(), n: bk.pagesCount || 0,
  a: authorOf(bk), p: (bk.publisher && bk.publisher.name) || '', c: (bk.categories || []).map(c => c.name).filter(Boolean),
  src: bk.source || 1, pdf: (bk.attachments || []).some(x => x.context === 2),
});
const goodRec = r => !!r && !r.e && r.rv === RV && (r.k === 'text' || (r.k === 'blank' && r.ok === 1));
const workKey = r => `${norm(r.t)}|${norm(r.a)}|${norm(r.p)}`;
/* volumes of one work → the tool's book object (labels are unique; the smallest number is the book's number) */
function makeWork(recs) {
  recs = recs.slice().sort((x, y) => (x.vn || 0) - (y.vn || 0) || +x.id - +y.id);
  const seen = new Map(), volumes = [], vids = {}, vpages = {};
  recs.forEach((r, k) => {
    let lab = r.vl || (r.vn ? String(r.vn) : String(k + 1));
    if (seen.has(lab)) lab = `${lab} (${r.id})`;
    seen.set(lab, 1); volumes.push(lab); vids[lab] = r.id; vpages[lab] = r.n;
  });
  const f = recs[0];
  return { id: String(Math.min(...recs.map(r => +r.id))), title: f.t || ('كتاب ' + f.id), author: f.a || '', pub: f.p || '', cats: f.c || [], src: f.src,
    volumes, vids, vpages };
}
const WORKS = {};                                  // book number → book object, for the session (and from the queue)
const vidOf = (b, vol) => (b.vids && b.vids[vol]) || b.id;
async function volRange(id, vol) {
  const b = WORKS[id] || (state.book && state.book.id === id ? state.book : null);
  if (!b) throw new Error('بيانات الكتاب غير متاحة، افتحه من جديد');
  let n = b.vpages && b.vpages[vol];
  if (!n) { const d = await apiDetails(vidOf(b, vol)); n = (d && d.pagesCount) || 1; if (b.vpages) b.vpages[vol] = n; }
  return [1, n];
}
/* printed page numbers (the site numbers pages 1…n; the book's own numbers differ) */
const LABELS = {};
async function getLabels(vid) {
  if (LABELS[vid]) return LABELS[vid];
  const saved = await IDB.get('kv', 'labels:' + vid);
  if (saved) return (LABELS[vid] = saved);
  const r = await apiPagesMeta(vid);
  const arr = [];
  if (r && r.pages) for (const p of r.pages) arr[p.number] = p.label || '';
  LABELS[vid] = arr;
  if (arr.length) await IDB.set('kv', 'labels:' + vid, arr);
  return arr;
}
const plab = (vid, n) => { const L = LABELS[vid]; return (L && L[n]) || String(n); };
const prng = (vid, a, z) => { const x = plab(vid, a), y = plab(vid, z); return x === y ? x : `${x}-${y}`; };
const pr = p => p.lf ? (p.lf === p.lt ? p.lf : `${p.lf}-${p.lt}`) : (p.from === p.to ? String(p.from) : `${p.from}-${p.to}`);
const withLabels = (b, p) => Object.assign(p, { lf: plab(vidOf(b, p.vol), p.from), lt: plab(vidOf(b, p.vol), p.to) });

function parseRef(s) {
  s = (s || '').trim();
  if (/^\d+$/.test(s)) return { id: s };
  let u;
  try { u = new URL(s.includes('://') ? s : 'https://' + s); } catch (e) { return null; }
  if (!/(^|\.)ablibrary\.net$/.test(u.hostname) && u.hostname !== location.hostname) return null;
  const p = decodeURIComponent(u.pathname);
  let m = p.match(/^\/books\/(\d+)/);
  if (m) { const pg = +(u.searchParams.get('page') || 0); return { id: m[1], page: pg > 0 ? pg : null }; }
  m = p.match(/^\/book_content\/b\/(\d+)(?:\/(\d+))?/);
  if (m) return { id: m[1], page: m[2] ? +m[2] : null };
  m = p.match(/^\/book_content\/(\d+)(?:\/(\d+))?/);          // the old (third) version's numbers
  if (m) return { v3: m[1], page: m[2] ? +m[2] : null };
  return null;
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
host.id = 'ablib-tool-host';
host.style.cssText = 'all:initial;position:fixed;inset:0 0 0 auto;z-index:2147483647;';
document.documentElement.appendChild(host);

/* ───────── theme: the panel takes the colours of the site it runs on, and follows its light/dark mode ───────── */
const THEME_SITE = 'ablib';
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
 <div class="sites" aria-label="المواقع المدعومة"><span class="sl">المواقع المدعومة:</span><a href="https://ar.lib.eshia.ir/" target="_blank" class="" title="افتح مكتبة الفقاهة">مكتبة الفقاهة</a><a href="https://www.sistani.org/arabic/book/fatwa/" target="_blank" class="" title="افتح موقع السيد السيستاني">موقع السيد السيستاني</a><a href="https://ablibrary.net/" target="_blank" class="cur" aria-current="page" title="أنت هنا">● مكتبة أهل البيت</a><a href="https://books.rafed.net/" target="_blank" class="" title="افتح مكتبة رافد">مكتبة رافد</a><a href="https://shamela.ws/" target="_blank" class="" title="افتح المكتبة الشاملة">المكتبة الشاملة</a></div>
 <nav role="tablist">
  <button role="tab" data-tab="ex" aria-selected="true">الاستخراج</button>
  <button role="tab" data-tab="cat" aria-selected="false">فهرس المكتبة</button>
  <button role="tab" data-tab="q" aria-selected="false">قائمة الانتظار<span class="count" id="qCount"></span></button>
  <button role="tab" data-tab="log" aria-selected="false">السجل</button>
 </nav>
 <main>
  <div data-pane="ex">
   <section><h3>الكتاب</h3><div class="in">
    <div class="row"><input id="ref" class="grow" placeholder="رابط أي صفحة من الكتاب أو رقمه، مثل 10506" dir="ltr" style="text-align:right">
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
     <div class="row" style="margin:6px 0">الشرح
      <select data-k="remMode"><option value="page">بعد متن كل صفحة</option><option value="none">بدون الشرح</option></select>
      <span>الفاصل</span><input data-k="remSep" style="width:150px"></div>
     <div class="row" style="margin:6px 0">الهوامش
      <select data-k="footMode"><option value="page">في آخر كل صفحة</option><option value="volume">مجموعة في آخر كل جزء</option><option value="none">بدون هوامش</option></select>
      <span>الفاصل</span><input data-k="footSep" style="width:110px"></div>
     <p class="hint" style="margin-top:0">«الشرح» و«الهامش» قسمان مستقلان في صفحات الموقع، كما يظهران تحت المتن في قارئ الموقع.</p>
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
    <p class="hint">تُجلب الصفحات دفعات (كل طلب يجلب عدداً من الصفحات المتتالية). كل صفحة تُجلب تُحفظ في ذاكرة المتصفح، فإذا انقطع العمل يكمل من حيث توقف ولا يعيد ما جُلب. الصفحات التي لم يُرجعها الموقع تُطلب من جديد في كل مرة.</p>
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
    <section><h3>بحث في كتب المكتبة</h3><div class="in">
     <div class="row"><input id="q" class="grow" placeholder="عنوان، مؤلف، ناشر، أو رقم"><select id="catSel"><option value="">كل الأقسام</option></select></div>
     <div class="stat" id="catStat"></div>
    </div>
    <div class="results" id="results"></div>
    <div class="in"><button class="btn small" id="more" hidden>عرض المزيد</button></div>
    </section>
   <section id="libSec"><h3>تنزيل المكتبة كاملة</h3><div class="in">
    <div class="lbl" style="margin-bottom:4px">الأقسام</div>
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
    <p class="hint">يُستعمل «تنسيق النص» من إعدادات الاستخراج. لا يُكتب كتاب إلا كاملاً (كل صفحة بنصها أو فارغة في الأصل)، والناقص يُعاد تلقائياً مرة ثم يبقى في «إعادة المحاولة». كل كتاب يُكتب في المجلد فور اكتماله، ويحفظ ملف library-progress.csv حالة كل كتاب، فيمكن الإيقاف والمتابعة ولو بعد أيام.</p>
    <div class="row" style="margin-top:6px"><button class="btn small" id="libPick">اختيار مجلد الحفظ…</button><span class="hint" id="libDirName"></span></div>
    <div class="msg" id="libSum"></div>
    <div class="row" style="margin-top:8px"><button class="btn" id="libSpeed">اختبار السرعة</button><button class="btn primary" id="libStart">ابدأ تنزيل المكتبة</button>
     <button class="btn" id="libPause" disabled>إيقاف مؤقت</button><button class="btn" id="libSkip" disabled title="ينتقل إلى الكتاب التالي فوراً؛ ويبقى هذا الكتاب في «إعادة المحاولة»">تخطي هذا الكتاب</button><button class="btn warn" id="libStop" disabled>إيقاف</button></div>
    <div class="row" style="margin-top:6px"><button class="btn small" id="libRetry" hidden></button><button class="btn small warn" id="libReset" hidden>البدء من جديد</button></div>
    <div id="libDash"></div>
   </div></section>
    <section><h3>فهرس المكتبة</h3><div class="in">
     <p class="hint" style="margin:0 0 8px">يُجلب الفهرس من قائمة الكتب في الموقع نفسه (كل المجلدات بأقسامها وعدد صفحاتها) ويُحفظ في المتصفح. أجزاء الكتاب الواحد (العنوان والمؤلف والناشر نفسها) تُجمع كتاباً واحداً، والطبعات المختلفة تبقى منفصلة. حدّثه متى شئت ليظهر ما أُضيف إلى المكتبة.</p>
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
window.__ablibTool = {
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
  host.remove(); delete window.__ablibTool;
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
  $('#sum-fmt').textContent = [S.markers ? 'علامات الصفحات' : 'بلا علامات صفحات', S.remMode === 'none' ? 'بلا شرح' : 'الشرح بعد المتن', fm, S.stripTashkeel ? 'بلا تشكيل' : ''].filter(Boolean).join('، ');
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
/* finds the other volumes of the book the way the site's «بقية المجلدات» does (same title and author), and keeps
   only those of the same publisher, so different editions of a title stay apart */
async function workOf(bk) {
  const me = volRec(bk), key = workKey(me);
  if (CAT.byVid && CAT.byVid[me.id] && CAT.works[CAT.byVid[me.id]]) {
    const w = CAT.works[CAT.byVid[me.id]];
    return makeWork(w.v.map(([id, vl, n, vn]) => Object.assign({}, me, { id, vl, n, vn })));
  }
  let recs = [me];
  if (me.t) {
    try {
      const r = await apiList({ title: me.t, author: me.a, perPage: 250 });
      const same = ((r && r.books) || []).map(volRec).filter(x => workKey(x) === key);
      if (same.length) recs = same.some(x => x.id === me.id) ? same : same.concat(me);
    } catch (e) { log('تعذّرت معرفة بقية الأجزاء: ' + e.message, 'e'); }
  }
  return makeWork(recs);
}
async function loadBook(ref) {
  const r = parseRef(ref);
  if (!r) { msg('<b>الرابط غير مفهوم.</b> مثال صحيح: https://ablibrary.net/books/10506 أو رقم الكتاب 10506'); return; }
  msg('جارٍ فتح الكتاب' + (r.id ? ' رقم ' + r.id : '') + ' …');
  try {
    let bk = null, page = r.page;
    if (r.v3) {
      const x = await apiFromV3(r.v3, r.page || 1);
      bk = x && x.book && x.book.id ? x.book : null;
      if (bk) { page = (x.page && x.page.number) || r.page; bk = (await apiDetails(bk.id)) || bk; }
    } else bk = await apiDetails(r.id);
    if (!bk) { msg(`<b>لا يوجد كتاب بالرقم ${esc(r.id || r.v3)}.</b> تأكد من الرقم أو ابحث في فهرس المكتبة.`); return; }
    const w = await workOf(bk);
    w.pdf = {}; const pdf = (bk.attachments || []).find(a => a.context === 2 && a.file && a.file.url);
    const myVol = w.volumes.find(v => w.vids[v] === String(bk.id)) || w.volumes[0];
    if (pdf) w.pdf[myVol] = pdf.file.url;
    w.print = [bk.printingBatchNo ? 'الطبعة ' + bk.printingBatchNo.replace(/^الطبعة\s*/, '') : '', (bk.printYear || '').replace(/^تاريخ نشر\s*:\s*/, '')].filter(Boolean).join('، ');
    state.book = w; WORKS[w.id] = w;
    await IDB.set('kv', 'work:' + w.id, w);
    const pg = page && page >= 1 && page <= (w.vpages[myVol] || 1) ? page : 1;
    state.preview = null;
    state.selVols = new Set(r.page || r.v3 ? [myVol] : []);
    state.rangeVol = myVol;
    renderBook();
    state.subj = new Map(); state.subjects = []; state.tocLast = null; previewKey = ''; $('#tocSel').innerHTML = ''; $('#tq').value = ''; tocCur = null; allTocs = { id: null, loading: false, done: false, n: 0 };
    await setRangeVol(myVol, r.page || r.v3 ? pg : null);
    showToc(myVol);
    loadPreview(myVol, pg);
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
  if (rec) await IDB.set('pages', k, rec);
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
  const ids = b.volumes.map(v => b.vids[v]);
  const idTxt = ids.length === 1 ? `رقم الكتاب ${ids[0]}` : `أرقام الأجزاء ${ids.join('، ')}`;
  const pages = b.volumes.reduce((n, v) => n + (b.vpages[v] || 0), 0);
  const pdfs = Object.entries(b.pdf || {}).map(([v, u]) => `<a href="${esc(u)}" target="_blank">PDF${b.volumes.length > 1 ? ' الجزء ' + esc(v) : ''}</a>`).join(' ');
  $('#bookBox').innerHTML = `<div class="book"><div><span class="lbl">اسم الكتاب :</span></div><div class="t">${esc(b.title)}</div>
   <div><span class="lbl">المؤلف :</span> <span class="a">${esc(b.author)}</span></div>
   ${b.pub || b.print ? `<div class="m">${esc([b.pub, b.print].filter(Boolean).join('. '))}</div>` : ''}
   <div class="m">${esc(idTxt)}. عدد الأجزاء ${b.volumes.length}، ${pages > 10 ? pages.toLocaleString('en') + ' صفحة' : pagesTxt(pages)}.${b.src === 2 ? ' <span class="lbl">نصّه مستخرج آلياً من صور الصفحات (OCR)، فقد تكون فيه أخطاء.</span>' : ''}
   <a href="${SITE}/books/${esc(vidOf(b, state.rangeVol || b.volumes[0]))}" target="_blank">فتح في الموقع</a> ${pdfs}</div>${note}</div>`;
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
async function loadToc(id, vol) {
  const key = id + '|' + vol;
  if (TOC[key]) return TOC[key];
  const b = WORKS[id] || state.book; const vid = vidOf(b, vol);
  const saved = await IDB.get('kv', 'toc:' + vid);
  if (saved) return (TOC[key] = Object.assign({}, saved, { entries: saved.entries.map(e => Object.assign({}, e, { vol })) }));
  const r = await apiToc(vid);
  const entries = [];
  const walk = (items, lv) => (items || []).forEach(it => {
    const t = (it.title || '').replace(/\s+/g, ' ').trim();
    if (t && it.pageNumber > 0) entries.push({ t, vol, page: it.pageNumber, pl: it.pageLabel || '', lv });
    walk(it.children, lv + 1);
  });
  walk(r && r.items, 1);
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
    /* the site's own list of a volume's pages is the measure of «all pages» (cross-checked with its page count) */
    if (job.spec.scope === 'all' || job.spec.scope === 'vols') for (const p of plan) {
      try {
        const L = await getLabels(vidOf(b, p.vol)), metaN = L.length ? L.length - 1 : 0;
        if (metaN && metaN !== p.to) { log(`الجزء ${p.vol}: عدد الصفحات في بيانات الكتاب ${p.to}، وفي قائمة صفحاته ${metaN}؛ اعتُمد الأكبر.`, 'e'); p.to = Math.max(p.to, metaN); }
      } catch (e) { log(`الجزء ${p.vol}: تعذّرت قراءة قائمة الصفحات (${e.message})، فاعتُمد عدد الصفحات في بيانات الكتاب.`, 'e'); }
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
            if (rec) { put.push([pageKey(b.id, v, pg), rec]); if (rec.l) (LABELS[vid] = LABELS[vid] || [])[pg] = rec.l; }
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
const headerText = (b, o, desc, comp = '') => o.header ? `${b.title}\nالمؤلف: ${b.author}\n${b.pub ? `الناشر: ${b.pub}${b.print ? '، ' + b.print : ''}\n` : ''}${desc}\nالمصدر: ${SITE}/books/${vidOf(b, b.volumes[0])}${b.volumes.length > 1 ? ` (أرقام الأجزاء في الموقع: ${b.volumes.map(v => vidOf(b, v)).join('، ')})` : ''}\n${comp}تاريخ الاستخراج: ${today()}\n\n` : '';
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
/* catalogue entry: { t, a, p, c: [categories], src, pdf, v: [[volume id, label, pages, number], …] } */
function indexCatalog() {
  CAT.byVid = {}; let vols = 0, pages = 0;
  for (const [id, w] of Object.entries(CAT.works)) for (const x of w.v) { CAT.byVid[x[0]] = id; vols++; pages += x[2] || 0; }
  CAT.vols = vols; const n = Object.keys(CAT.works).length; CAT.avg = n ? pages / n : 350;
}
function buildCatalog(recs, order) {
  const groups = new Map();
  for (const r of recs) { const k = workKey(r); if (!groups.has(k)) groups.set(k, []); groups.get(k).push(r); }
  const works = {}, present = new Map();
  for (const list of groups.values()) {
    const w = makeWork(list);
    const first = list.find(r => r.id === w.vids[w.volumes[0]]) || list[0];
    works[w.id] = { t: w.title, a: w.author, p: w.pub, c: first.c, src: first.src, pdf: list.some(r => r.pdf),
      v: w.volumes.map(v => { const r = list.find(x => x.id === w.vids[v]); return [r.id, v, r.n, r.vn]; }) };
    first.c.forEach(c => present.set(c, (present.get(c) || 0) + 1));
  }
  CAT.works = works;
  const inOrder = order.filter(c => present.has(c));
  CAT.cats = inOrder.concat([...present.keys()].filter(c => !inOrder.includes(c)).sort((a, b) => a.localeCompare(b, 'ar')));
  indexCatalog();
}
const workFromCat = id => {
  const w = CAT.works[id]; if (!w) return null;
  const b = makeWork(w.v.map(([vid, vl, n, vn]) => ({ id: vid, t: w.t, a: w.a, p: w.p, c: w.c, src: w.src, vl, n, vn })));
  WORKS[b.id] = WORKS[b.id] || b;
  return b;
};
const workPages = id => { const w = CAT.works[id]; return w ? w.v.reduce((n, x) => n + (x[2] || 0), 0) : 0; };
async function loadCatalog() {
  const st = await IDB.get('kv', 'catalog');
  if (st && st.works) { CAT.works = st.works; CAT.cats = st.cats || []; CAT.updated = st.updated || null; indexCatalog(); }
  fillCatSel(); renderCatInfo();
}
const saveCatalog = () => IDB.set('kv', 'catalog', { works: CAT.works, cats: CAT.cats, updated: CAT.updated });
function fillCatSel() {
  const cur = $('#catSel').value;
  $('#catSel').innerHTML = '<option value="">كل الأقسام</option>' + CAT.cats.map(c => `<option value="${esc(c)}">${esc(c)}</option>`).join('');
  $('#catSel').value = CAT.cats.includes(cur) ? cur : '';
}
function renderCatInfo() {
  const n = Object.keys(CAT.works).length;
  $('#catInfo').textContent = n ? `${n.toLocaleString('en')} كتاباً (${CAT.vols.toLocaleString('en')} مجلداً)، آخر جلب ${CAT.updated ? CAT.updated.slice(0, 10) : '—'}.` : 'لم يُجلب الفهرس بعد.';
}
function setCrawling(on) {
  state.crawling = on;
  $('#catFetch').textContent = on ? 'إيقاف' : (Object.keys(CAT.works).length ? 'تحديث الفهرس من الموقع' : 'جلب الفهرس من الموقع');
}
async function fetchCatalog() {
  if (state.crawling) { state.stopCrawl = true; return; }
  state.stopCrawl = false; setCrawling(true);
  const recs = []; let page = 1, total = 1, items = 0;
  log('بدء جلب فهرس المكتبة من الموقع…');
  try {
    const order = [];
    try {
      const r = await apiCategories();
      const walk = L => (L || []).slice().sort((a, b) => (a.weight || 0) - (b.weight || 0)).forEach(c => { if (c.name) order.push(c.name); walk(c.children); });
      walk(r && r.categories);
    } catch (e) { log('تعذّرت قراءة ترتيب الأقسام، فستُرتّب أبجدياً: ' + e.message, 'e'); }
    while (page <= total && !state.stopCrawl) {
      const r = await apiList({ page, perPage: 250, sortById: true, retries: 6 });
      const L = (r && r.books) || [];
      const pg = (r && r.pagination) || {};
      total = pg.totalPages || total; items = pg.totalItems || items;
      L.forEach(bk => recs.push(volRec(bk)));
      const t = `جلب الفهرس: ${recs.length.toLocaleString('en')} / ${(items || recs.length).toLocaleString('en')} مجلداً`;
      status(t, recs.length / Math.max(1, items) * 100); $('#catStat').textContent = t + '…';
      if (!L.length) break;
      page++;
      if (S.delayMs) await sleep(S.delayMs);
    }
    if (state.stopCrawl) { log('أُوقف جلب الفهرس، وبقي الفهرس السابق كما هو.'); status('أُوقف جلب الفهرس.'); return; }
    if (!recs.length) throw new Error('لم يصل شيء من الموقع');
    const seen = new Set(), uniq = recs.filter(r => !seen.has(r.id) && seen.add(r.id));
    buildCatalog(uniq, order); CAT.updated = new Date().toISOString(); await saveCatalog();
    fillCatSel();
    log(`✓ الفهرس: ${Object.keys(CAT.works).length.toLocaleString('en')} كتاباً (${uniq.length.toLocaleString('en')} مجلداً).`, 's');
    status(`الفهرس: <b>${Object.keys(CAT.works).length.toLocaleString('en')}</b> كتاباً في ${CAT.cats.length} قسماً.`, 100);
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
    const nv = b.v.length, pages = b.v.reduce((s, x) => s + (x[2] || 0), 0);
    return `<div class="res"><div class="info"><div class="t">${esc(b.t || 'كتاب ' + id)}</div>
     <div class="m">${b.a ? '<span class="lbl">المؤلف :</span> ' + esc(b.a) + '. ' : ''}${b.p ? esc(b.p) + '. ' : ''}رقم ${id}${nv > 1 ? `، ${nv} أجزاء` : ''}، ${pages.toLocaleString('en')} صفحة${b.src === 2 ? '، OCR' : ''}${b.c.length ? '. ' + esc(b.c.join('، ')) : ''}</div>
     <a href="${SITE}/books/${id}" target="_blank">فتح في الموقع</a> ${h ? `<button class="badge" data-hist="${esc(h.hid)}">✓ استُخرج ${esc(h.date)}</button>` : ''}</div>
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
$('#expJson').onclick = () => dl('ablibrary-catalog.json', JSON.stringify({ updated: CAT.updated, cats: CAT.cats, works: CAT.works }), 'application/json');
$('#expCsv').onclick = () => {
  const q = s => '"' + String(s == null ? '' : s).replace(/"/g, '""') + '"';
  const rows = [['id', 'title', 'author', 'publisher', 'volumes', 'pages', 'categories', 'volume_ids', 'url'].join(',')];
  Object.entries(CAT.works).sort((a, b) => +a[0] - +b[0]).forEach(([id, b]) => rows.push([id, q(b.t), q(b.a), q(b.p), b.v.length, workPages(id), q(b.c.join(' | ')), q(b.v.map(x => x[0]).join(' ')), `${SITE}/books/${id}`].join(',')));
  dl('ablibrary-catalog.csv', '\uFEFF' + rows.join('\r\n'), 'text/csv;charset=utf-8');
};
$('#rawDl').onclick = async () => {
  const p = state.preview, b = state.book;
  if (!p || !b) { toast('افتح كتاباً أولاً لتظهر صفحة في المعاينة.', 'err'); return; }
  try {
    const raw = await rawPage(vidOf(b, p.vol), p.page);
    dl(`ablibrary-${vidOf(b, p.vol)}-p${p.page}.json`, JSON.stringify({ book: vidOf(b, p.vol), page: p.page, raw, text: p.rec }, null, 1), 'application/json');
  } catch (e) { toast('تعذّر: ' + esc(e.message), 'err'); }
};

/* ───────── whole-library download ───────── */
const LIB = { running: false, paused: false, stop: false, skip: null, st: null, dir: null, cur: null, P: null, timer: null, sessionStart: 0, sessionPages: 0 };
const NO_SECTION = 'بلا قسم';
const LIB_DEFAULTS = { cats: null, folders: 'section', out: 'subjects', order: 'section', skipLog: false, maxPar: 12 };
S.lib = Object.assign({}, LIB_DEFAULTS, S.lib || {});
const sectionOf = id => { const b = CAT.works[id]; return (b && b.c && b.c[0]) || NO_SECTION; };
const libCatsAll = () => CAT.cats.concat(NO_SECTION);

/* adaptive speed: more parallel requests while the site answers quickly, fewer as soon as it slows down or errs */
function makePacer(max) {
  const P = { c: Math.min(4, max), min: 1, max, active: 0, lat: [], meds: [], hold: 0, rateT: [] };
  P.record = (ms, ok, n = 1, err = null) => {
    const now = performance.now();
    if (!ok && err && (err.site || err.aborted)) return;   // a broken book on the site (or a skip) is not a sign of overload: keep the speed
    if (!ok) { P.c = Math.max(P.min, Math.floor(P.c * 0.6)); P.hold = now + 4000; P.lat = []; return; }
    for (let k = 0; k < n; k++) P.rateT.push(now);
    while (P.rateT.length > 2 && now - P.rateT[0] > 30000) P.rateT.shift();
    P.lat.push(ms);
    if (P.lat.length >= 12) {
      const med = P.lat.slice().sort((a, b) => a - b)[6];
      P.meds.push(med); if (P.meds.length > 20) P.meds.shift();
      const base = Math.min(...P.meds);
      if (med <= base * 1.6) { if (P.c < P.max) P.c++; }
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
  catch (e) { P.record(0, false, 1, e); return { err: e }; }
  finally { P.active--; }
}
async function pool(items, P, fn) {
  let i = 0;
  const w = async () => { while (i < items.length && !LIB.stop) { await fn(items[i++]); } };
  await Promise.all(Array.from({ length: Math.max(1, P.max) }, w));
}

/* step 1: volumes (known from the catalogue) and, if needed, their indexes */
async function prepareBook(id, P, needToc) {
  const b = workFromCat(id);
  if (!b) throw new Error('الكتاب غير موجود في الفهرس؛ حدّث الفهرس');
  const R = {}; b.volumes.forEach(v => { R[v] = [1, Math.max(1, b.vpages[v] || 1)]; });
  const tocs = {};
  if (needToc && !LIB.stop) await pool(b.volumes, P, async v => { const r = await paced(P, () => loadToc(b.id, v)); if (r.v) tocs[v] = r.v; });
  return { id: b.id, b, title: b.title, author: b.author, vols: b.volumes, R, mem: new Map(), tocs };
}

/* step 2: every page of the book, kept in memory (not in the browser's storage), a batch of pages per request */
async function fetchBookPages(prep, P, cur) {
  const id = prep.id, b = prep.b;
  const plan = prep.vols.filter(v => prep.R[v]).map(v => ({ vol: v, from: prep.R[v][0], to: prep.R[v][1] }));
  const recs = new Map(prep.mem);
  for (const p of plan) (await IDB.prefix('pages', `${id}|${p.vol}|`)).forEach((v, k) => { if (goodRec(v) && !recs.has(k)) recs.set(k, v); });
  const bs = Math.max(1, Math.min(200, S.batch || 25)), chunks = [];
  for (const p of plan) for (let pg = p.from; pg <= p.to; pg++) {
    if (recs.has(pageKey(id, p.vol, pg))) continue;
    const c = chunks[chunks.length - 1];
    if (c && c.v === p.vol && c.pages.length < bs && pg === c.pages[c.pages.length - 1] + 1) c.pages.push(pg); else chunks.push({ v: p.vol, pages: [pg] });
  }
  cur.total = plan.reduce((a, p) => a + p.to - p.from + 1, 0); cur.done = cur.total - chunks.reduce((a, c) => a + c.pages.length, 0);
  const failed = [];
  /* «skip this book» pressed, or the site keeps answering this book's pages with its own internal error */
  const halt = () => LIB.stop || LIB.skip === id;
  let siteRun = 0, siteMsg = '';
  const SITE_LIMIT = 6;
  const broken = () => siteRun >= SITE_LIMIT;
  const note = r => { if (r.err && r.err.site) { siteRun++; siteMsg = r.err.message; } else if (r.v) siteRun = 0; };
  const took = (ch, got) => {
    for (const pg of ch.pages) {
      const rec = got.get(pg);
      recs.set(pageKey(id, ch.v, pg), rec || { b: '', r: '', f: '', e: 1 }); cur.done++;
      if (rec) { LIB.sessionPages++; LIB.st.totals.pages++; LIB.st.totals.bytesIn += (rec.b || '').length + (rec.r || '').length + (rec.f || '').length; }
    }
  };
  await pool(chunks, P, async ch => {
    if (halt() || broken()) { failed.push(ch); return; }
    const r = await paced(P, () => fetchPages(vidOf(b, ch.v), ch.pages, 3, halt), ch.pages.length, halt);
    if (r.stopped) return;
    note(r);
    if (r.err) { failed.push(ch); return; }
    took(ch, r.v);
  });
  if (failed.length && !halt() && !broken()) {           // one more, gentle round for batches that failed
    const again = failed.splice(0);
    for (const ch of again) {
      if (halt() || broken()) { failed.push(ch); continue; }
      await waitUnless(800, halt);
      try { took(ch, await fetchPages(vidOf(b, ch.v), ch.pages, 3, halt)); siteRun = 0; }
      catch (e) { failed.push(ch); if (e.site) { siteRun++; siteMsg = e.message; } }
    }
  }
  /* a batch can fail because of a single bad page, so pages one by one get a fresh chance before giving up */
  siteRun = 0;
  /* verification, as in a single extraction: missing pages asked for again one by one, blank pages confirmed */
  for (let round = 1; round <= 3 && !halt() && !broken(); round++) {
    const todo = [];
    for (const p of plan) for (let pg = p.from; pg <= p.to; pg++) { const k = pageKey(id, p.vol, pg); if (!goodRec(recs.get(k))) todo.push([p.vol, pg, k]); }
    if (!todo.length) break;
    cur.phase = `التحقق من الاكتمال: ${pagesTxt(todo.length)} (الجولة ${round})`;
    if (round > 1) for (let t = 0; t < 30 * round && !halt(); t++) await sleep(100);
    for (const [v, pg, k] of todo) {
      if (halt() || broken()) break;
      const r = await paced(P, () => fetchPages(vidOf(b, v), [pg], 3, halt), 1, halt);
      if (r.stopped) break;
      note(r);
      const rec = r.v && r.v.get(pg);
      if (rec && rec.k === 'blank') rec.ok = 1;
      if (rec && rec.k !== 'broken') recs.set(k, rec);
    }
  }
  const missing = [];
  for (const p of plan) for (let pg = p.from; pg <= p.to; pg++) if (!goodRec(recs.get(pageKey(id, p.vol, pg)))) missing.push([p.vol, pg]);
  failed.splice(0, failed.length);
  for (const [k, rec] of recs) if (rec.l) { const [, v, pg] = k.split('|'); const vid = vidOf(b, v); (LABELS[vid] = LABELS[vid] || [])[+pg] = rec.l; }
  return { plan, recs, failed: missing, siteErr: broken() ? siteMsg : '' };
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
const libPagesOf = workPages;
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
  const est = ids.reduce((n, id) => n + workPages(id), 0);
  const estTxt = est >= 1e6 ? `${(est / 1e6).toFixed(2)} مليون صفحة` : `${Math.round(est).toLocaleString('en')} صفحة`;
  $('#libSum').innerHTML = (Object.keys(CAT.works).length ? '' : '<b>اجلب فهرس المكتبة أولاً</b> (في أسفل هذا التبويب). ') + `المختار: <b>${ids.length.toLocaleString('en')}</b> كتاباً، ${estTxt}.` +
    (restIds ? ` المتبقي منها: <b>${restIds.length.toLocaleString('en')}</b> كتاباً، ${pagesShort(restP)} صفحة.` : '') +
    (r ? ` بسرعة ${r.toFixed(1)} صفحة/ث (${LIB.speedSrc === 'run' ? 'متوسط آخر تشغيل فعلي' : 'من اختبار السرعة'}): نحو <b>${fmtDur((restIds ? restP : est) / r)}</b> من التشغيل المتواصل.` : ' شغّل «اختبار السرعة» لتقدير المدة.');
  const st = LIB.st;
  const resumable = st && !st.finished && Object.keys(st.status).length;
  $('#libStart').textContent = LIB.running ? 'يعمل…' : resumable ? 'متابعة التنزيل الشامل' : 'ابدأ تنزيل المكتبة';
  $('#libStart').disabled = LIB.running;
  $('#libReset').hidden = !resumable || LIB.running;
  $('#libPause').disabled = !LIB.running; $('#libStop').disabled = !LIB.running; $('#libSkip').disabled = !LIB.running;
  $('#stop').disabled = !state.runner && !LIB.running;
  $('#libPause').textContent = LIB.paused ? 'متابعة' : 'إيقاف مؤقت';
  const failed = st ? st.order.filter(id => libBad(st.status[id])) : [];
  $('#libRetry').hidden = !failed.length || LIB.running;
  $('#libRetry').textContent = `إعادة محاولة الكتب الناقصة والفاشلة والمتخطاة (${failed.length})`;
  $('#libDirName').textContent = LIB.dir ? 'المجلد: ' + LIB.dir.name : 'لم يُختر مجلد بعد';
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
  if (el.type === 'radio') { if (el.checked) S.lib[k] = el.value; } else if (el.type === 'checkbox') S.lib[k] = el.checked; else S.lib[k] = Math.max(1, Math.min(24, +el.value || 12));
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
  LIB.stop = true; LIB.paused = false;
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
$('#libStart').onclick = () => libStart();

async function libStart() {
  if (LIB.running) return;
  if (state.runner) { toast('قائمة الانتظار تعمل الآن. انتظر انتهاءها أو أوقفها، ثم ابدأ تنزيل المكتبة.', 'err'); return; }
  if (!('showDirectoryPicker' in window)) { toast('تنزيل المكتبة يحتاج Chrome أو Edge لاختيار مجلد الحفظ.', 'err'); return; }
  if (!LIB.dir) { toast('<b>اختر مجلد الحفظ أولاً.</b>', 'err'); return; }
  if (!(await ensurePerm(LIB.dir))) { toast('<b>لم يُسمح بالكتابة في المجلد.</b>', 'err'); return; }
  let st = LIB.st;
  if (!st || st.finished || !Object.keys(st.status).length) {
    const order = libSelection();
    if (!order.length) { toast(Object.keys(CAT.works).length ? 'لم يُختر أي كتاب.' : 'اجلب فهرس المكتبة أولاً.', 'err'); return; }
    const o = JSON.parse(JSON.stringify(S)); delete o.lib;
    st = LIB.st = { v: 1, opts: Object.assign({}, S.lib), fmt: o, order, status: {}, info: {}, totals: { pages: 0, books: 0, bytesIn: 0, bytesOut: 0 }, started: new Date().toISOString(), finished: false };
    const prev = await readLibCsv(LIB.dir);
    if (prev) prev.forEach(id => { if (st.order.includes(id)) st.status[id] = 'done'; });
    if (!(await ask(`سيبدأ تنزيل ${order.length.toLocaleString('en')} كتاباً إلى المجلد «${LIB.dir.name}».\nقد يستغرق ذلك أياماً؛ أبقِ هذا التبويب مفتوحاً والجهاز يعمل. يمكنك الإيقاف والمتابعة في أي وقت.`, 'ابدأ', false))) { LIB.st = null; return; }
  }
  LIB.running = true; LIB.stop = false; LIB.paused = false; LIB.sessionStart = performance.now(); LIB.sessionPages = 0; libMeterReset();
  const P = LIB.P = makePacer(st.opts.maxPar);
  const needToc = st.opts.out === 'subjects' || st.fmt.subjMarks;
  renderLibSummary();
  clearInterval(LIB.timer); LIB.timer = setInterval(renderLibDash, 1000);
  log(`بدء تنزيل المكتبة: ${st.order.length} كتاباً، المتبقي ${st.order.length - Object.keys(st.status).length}.`);
  const pending = () => st.order.filter(id => !st.status[id]);
  let nextPrep = null;
  const startPrep = id => ({ id, p: prepareBook(id, P, needToc).then(x => x, e => ({ id, error: e })) });
  try {
    for (let pass = 0; pass < 2 && !LIB.stop; pass++) {
    if (pass) {
      const bad = st.order.filter(x => st.status[x] === 'incomplete' || st.status[x] === 'failed');
      if (!bad.length) break;
      log(`إعادة محاولة تلقائية لـ ${bad.length} كتاباً لم تكتمل…`);
      for (let t = 0; t < 60 && !LIB.stop; t++) await sleep(500);
      if (LIB.stop) break;
      bad.forEach(x => { delete st.status[x]; });
      nextPrep = null;
    }
    let list = pending(), k = 0;
    while (k < list.length && !LIB.stop) {
      const id = list[k];
      const bookT0 = Date.now();
      LIB.skip = null;
      LIB.cur = { id, title: (CAT.works[id] && CAT.works[id].t) || '', phase: 'تحضير الأجزاء والفهارس…', done: 0, total: 0 };
      const prep = nextPrep && nextPrep.id === id ? await nextPrep.p : await startPrep(id).p;
      nextPrep = list[k + 1] ? startPrep(list[k + 1]) : null;   // the next book gets ready while this one downloads
      if (LIB.stop || prep.stopped) break;
      const skipNote = () => { st.status[id] = 'skipped'; st.info[id] = { t: prep.title || LIB.cur.title, a: prep.author, n: LIB.cur.total, e: 'تُخطّي بطلبك، فلم يُكتب' }; log(`↷ ${prep.title || LIB.cur.title || id}: تُخطّي.`, 'e'); NET.penalty = 0; };
      if (LIB.skip === id) skipNote();
      else if (prep.error) {
        st.status[id] = 'failed'; st.info[id] = { e: friendlyError(prep.error) }; st.lastErr = `${id}: ${st.info[id].e}`;
        log(`✗ الكتاب ${id}: ${st.info[id].e}`, 'e');
      } else {
        LIB.cur.title = prep.title; LIB.cur.phase = 'جلب الصفحات';
        const { plan, recs, failed, siteErr } = await fetchBookPages(prep, P, LIB.cur);
        if (LIB.stop) break;
        if (LIB.skip === id) skipNote();
        else if (siteErr) {                                // the site itself cannot serve this book now: move on at once
          NET.penalty = 0;
          st.status[id] = 'failed'; st.info[id] = { t: prep.title, a: prep.author, n: LIB.cur.total, e: `الموقع نفسه يردّ بخطأ داخلي على صفحات هذا الكتاب (${siteErr})، فتُخطّي ولم يُكتب؛ أعد محاولته لاحقاً` };
          st.lastErr = `${prep.title}: ${st.info[id].e}`; log(`✗ ${prep.title}: ${st.info[id].e}`, 'e');
        } else if (failed.length) {                               // an incomplete book is never written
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
      await saveLib();
      if (Object.keys(st.status).length % 10 === 0) await writeLibCsv();
      k++;
    }
    }
    const nBad = st.order.filter(x => st.status[x] === 'incomplete' || st.status[x] === 'failed').length;
    if (!LIB.stop && !pending().length && nBad) {
      log(`انتهى المرور على الكتب، وبقي ${nBad} كتاباً لم يكتمل ولم يُكتب. اضغط «إعادة محاولة الكتب الناقصة والفاشلة».`, 'e');
      toast(`انتهى المرور على الكتب، وبقي <b>${nBad}</b> كتاباً لم يكتمل فلم يُكتب. أعد المحاولة لاحقاً.`, 'warn', null, 20000);
    } else if (!LIB.stop && !pending().length) {
      st.finished = true; log('✓ اكتمل تنزيل المكتبة.', 's');
      toast(`✓ اكتمل تنزيل المكتبة: ${st.order.length.toLocaleString('en')} كتاباً في «${esc(LIB.dir.name)}».`, 'ok', null, 20000);
    } else if (LIB.stop) { log('أُوقف تنزيل المكتبة. اضغط «متابعة التنزيل الشامل» للإكمال.'); toast('أُوقف تنزيل المكتبة. ما اكتمل محفوظ، و«متابعة» تكمل من حيث توقف.', 'info'); }
  } catch (e) {
    st.lastErr = friendlyError(e); log('توقف تنزيل المكتبة بسبب خطأ: ' + st.lastErr, 'e');
    toast('توقف تنزيل المكتبة: ' + esc(st.lastErr), 'err');
  } finally {
    LIB.stop = true;                          // ends the next book's preparation too
    await saveLib(); await writeLibCsv();
    LIB.running = false; LIB.cur = null; clearInterval(LIB.timer);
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
