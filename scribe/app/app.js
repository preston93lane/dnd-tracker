/* Session Scribe: campaign chronicle, codex and lore-change review for tabletop sessions.
   Storage: the artifact database (db). Brains: Claude through `sample` on the viewer's own plan.
   Data lives under campaigns/<cid>/{players,entities,sessions,changes}, transcript lines under
   campaigns/<cid>/sessions/<sid>/chunks/<nnn> (about 30 minutes each). */
{
/* ======================================================================= helpers */
const $ = (s, r = document) => r.querySelector(s), $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[c]));
const uid = () => Date.now().toString(36).slice(-5) + Math.random().toString(36).slice(2, 7);
const clone = o => JSON.parse(JSON.stringify(o ?? null));
const hms = t => { t = Math.max(0, Math.round(+t || 0)); return `${Math.floor(t / 3600)}:${String(Math.floor(t % 3600 / 60)).padStart(2, '0')}:${String(t % 60).padStart(2, '0')}`; };
const secs = v => { if (typeof v === 'number') return v; const p = String(v || '').trim().split(':').map(Number); if (p.some(isNaN) || !p.length) return 0; return p.reduce((a, b) => a * 60 + b, 0); };
const dur = t => { t = Math.round(+t || 0); if (t < 60) return `${t} s`; const all = Math.round(t / 60), h = Math.floor(all / 60), m = all % 60; return h ? `${h}h ${String(m).padStart(2, '0')}m` : `${m} min`; };
const today = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const niceDate = s => { if (!s) return ''; const [y, m, d] = String(s).split('-').map(Number); if (!y) return s; return new Date(y, (m || 1) - 1, d || 1).toLocaleDateString(undefined, {month: 'short', day: 'numeric', year: 'numeric'}); };
const lget = k => { try { return localStorage.getItem(k); } catch { return null; } };
const lset = (k, v) => { try { localStorage.setItem(k, v); } catch {} };
const PIG = ['#3563e9', '#e2492f', '#1fa37a', '#d4a017', '#c2417f', '#7a5af0', '#179cb3', '#9a6a44'];
const pig = i => PIG[((+i || 0) % PIG.length + PIG.length) % PIG.length];
const TYPES = {pc: 'Player characters', npc: 'NPCs', location: 'Places', faction: 'Factions', item: 'Items', quest: 'Quests', creature: 'Creatures', lore: 'Lore'};
const TYPE1 = {pc: 'Player character', npc: 'NPC', location: 'Place', faction: 'Faction', item: 'Item', quest: 'Quest', creature: 'Creature', lore: 'Lore'};
const STATUS = {quest: ['active', 'completed', 'failed', 'abandoned'], location: ['known', 'visited', 'destroyed'], item: ['owned', 'lost', 'destroyed', 'unknown'], lore: ['known', 'rumour', 'debunked'],
  _: ['alive', 'dead', 'missing', 'captured', 'cursed', 'unknown']};
const statuses = t => STATUS[t] || STATUS._;
const ATT = ['hostile', 'unfriendly', 'indifferent', 'friendly', 'helpful', 'allied'];
const KIND_LABEL = {status: 'Status', attitude: 'Attitude toward the party', level: 'Level', holder: 'Now held by', quest: 'Quest', new: 'New entry', fact: 'New fact', relation: 'Relationship'};
const SEAL = `<svg class="sealmark" viewBox="0 0 16 16" aria-label="DM callout"><circle cx="8" cy="8" r="7" fill="var(--seal)"/><path d="M5 8.2l2 2 4-4.4" stroke="#fff" stroke-width="1.8" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>`;

let toastT;
const toast = (m, ms = 3800) => { const t = $('#toast'); t.textContent = m; t.hidden = false; clearTimeout(toastT); toastT = setTimeout(() => t.hidden = true, ms); };
const copy = async (text, msg = 'Copied') => {
  try { await navigator.clipboard.writeText(text); toast(msg); }
  catch { modal(`<h2>Copy this</h2><p class="mu sm">Select all, then copy.</p><textarea rows="12" readonly>${esc(text)}</textarea><div class="row end"><button class="btn pri" data-x>Done</button></div>`); }
};
/* one overlay at a time; resolves with whatever the handler passes to close() */
function modal(html, onMount) {
  return new Promise(res => {
    const o = document.createElement('div'); o.className = 'mo';
    o.innerHTML = `<div class="mb" role="dialog" aria-modal="true">${html}</div>`;
    document.body.appendChild(o);
    const close = v => { o.remove(); document.removeEventListener('keydown', key); res(v); };
    const key = e => { if (e.key === 'Escape') close(null); };
    document.addEventListener('keydown', key);
    o.addEventListener('click', e => { if (e.target === o || e.target.closest('[data-x]')) close(null); });
    onMount && onMount($('.mb', o), close);
    setTimeout(() => ($('.mb input,.mb textarea,.mb select', o) || $('.mb button', o))?.focus(), 30);
  });
}
const confirmBox = (title, body, ok = 'Yes', danger = false) => modal(`<h2>${esc(title)}</h2><p>${esc(body)}</p><div class="row end"><button class="btn" data-x>Cancel</button><button class="btn ${danger ? 'seal' : 'pri'}" data-ok>${esc(ok)}</button></div>`,
  (m, close) => $('[data-ok]', m).onclick = () => close(true));

/* ======================================================================= in-memory stand-in for db (preview outside Claude) */
function MemDB() {
  const store = new Map(), subs = new Set();
  const seg = p => p.split('/').length;
  const snap = p => { const v = store.get(p); return {id: p.split('/').pop(), exists: store.has(p), data: () => v && clone(v), metadata: {fromCache: false, hasPendingWrites: false}}; };
  const cmp = (a, op, b) => ({'==': a === b, '!=': a !== b, '<': a < b, '<=': a <= b, '>': a > b, '>=': a >= b, 'in': (b || []).includes(a), 'not-in': !(b || []).includes(a), 'array-contains': (a || []).includes(b)}[op]);
  const col = (p, q) => {
    let docs = [...store.keys()].filter(k => k.startsWith(p + '/') && seg(k) === seg(p) + 1).sort().map(snap);
    (q.w || []).forEach(([f, op, v]) => docs = docs.filter(d => cmp(d.data()[f], op, v)));
    if (q.o) { const [f, dir] = q.o; docs.sort((a, b) => ((a.data()[f] ?? Infinity) > (b.data()[f] ?? Infinity) ? 1 : -1) * (dir === 'desc' ? -1 : 1)); }
    if (q.l) docs = docs.slice(0, q.l);
    return {docs, size: docs.length, empty: !docs.length, docChanges: () => [], metadata: {fromCache: false, hasPendingWrites: false}};
  };
  const ping = () => queueMicrotask(() => subs.forEach(s => s.cb(s.doc ? snap(s.p) : col(s.p, s.q))));
  const merge = (a, b) => { for (const [k, v] of Object.entries(b)) { if (v && typeof v === 'object' && !Array.isArray(v) && a[k] && typeof a[k] === 'object' && !Array.isArray(a[k])) merge(a[k], v); else a[k] = v; } return a; };
  const doc = p => ({id: p.split('/').pop(), path: p, get: async () => snap(p),
    set: async d => { store.set(p, clone(d)); ping(); }, update: async d => { if (!store.has(p)) throw {code: 'invalid_argument', message: 'missing'}; store.set(p, merge(clone(store.get(p)), clone(d))); ping(); },
    delete: async () => { store.delete(p); ping(); }, onSnapshot(cb) { const s = {doc: 1, p, cb}; subs.add(s); queueMicrotask(() => cb(snap(p))); return () => subs.delete(s); },
    collection: c => collection(p + '/' + c)});
  const query = (p, q) => ({where: (f, op, v) => query(p, {...q, w: [...(q.w || []), [f, op, v]]}), orderBy: (f, d) => query(p, {...q, o: [f, d]}), limit: n => query(p, {...q, l: n}),
    get: async () => col(p, q), onSnapshot(cb) { const s = {p, q, cb}; subs.add(s); queueMicrotask(() => cb(col(p, q))); return () => subs.delete(s); }});
  const collection = p => Object.assign(query(p, {}), {path: p, doc: id => doc(p + '/' + (id || uid())), add: async d => { const r = doc(p + '/' + uid()); await r.set(d); return r; }});
  return {doc, collection, mem: true};
}

/* ======================================================================= state */
const S = {db: null, sample: null, dl: null, mem: false, tools: false,
  camps: [], campsReady: false, cid: null, camp: null, players: [], ents: [], sessions: [], changes: [],
  ready: {players: false, ents: false, sessions: false, changes: false}, unsub: [], chunks: new Map(),
  view: 'chronicle', arg: null, stab: 'recap', tf: {q: '', spk: ''}, cf: {type: 'all', q: ''}, job: null, ask: [], askBusy: null, slow: false};
const P = {
  camp: c => `campaigns/${c}`, players: c => `campaigns/${c}/players`, ents: c => `campaigns/${c}/entities`,
  sessions: c => `campaigns/${c}/sessions`, chunks: (c, s) => `campaigns/${c}/sessions/${s}/chunks`, changes: c => `campaigns/${c}/changes`,
};
const D = p => S.db.doc(p), C = p => S.db.collection(p);
const sess = id => S.sessions.find(s => s.id === id);
const ent = id => S.ents.find(e => e.id === id);
const player = id => S.players.find(p => p.id === id);
const dm = () => S.players.find(p => p.role === 'dm');
const pending = () => S.changes.filter(c => c.state === 'pending');
const dbErr = e => { const c = e?.code; toast(c === 'quota_exceeded' ? 'The campaign database is full. Delete old sessions or transcripts to make room.' : c === 'resource_exhausted' ? 'Saving too fast; wait a moment and try again.' : `Could not save (${c || 'error'}).`, 6000); };
const save = async (path, data) => { try { await D(path).set(data); return true; } catch (e) { dbErr(e); return false; } };
const patch = async (path, data) => { try { await D(path).update(data); return true; } catch (e) { dbErr(e); return false; } };
const del = async path => { try { await D(path).delete(); return true; } catch (e) { dbErr(e); return false; } };

/* ======================================================================= speakers, names, callouts */
function spkMap(s) {
  const m = {};
  (s?.speakers || []).forEach((sp, i) => {
    const p = sp.playerId && player(sp.playerId);
    const name = p ? p.name : (sp.name || sp.key);
    const label = p ? (p.role === 'dm' ? `${p.name} (DM)` : p.character ? `${p.name} (${p.character})` : p.name) : (sp.name || (sp.guess === 'DM' ? `${sp.key} (DM?)` : sp.key));
    m[sp.key] = {key: sp.key, name, label, color: p ? p.color : i, pid: p?.id || null, ignore: !!sp.ignore, dm: p?.role === 'dm'};
  });
  return m;
}
const spk = (m, k) => m[k] || {key: k, name: k, label: k, color: 0};
const TITLES = /^(lady|lord|sir|dame|brother|sister|father|mother|captain|capt|king|queen|prince|princess|master|mistress|the|old|young|saint|st|abbot|duke|duchess|count|countess|baron|baroness|mr|mrs|ms|dr|elder|high|grand)\s+/;
const norm = s => String(s || '').toLowerCase().replace(/[’`]/g, "'").replace(/[^a-z0-9' ]+/g, ' ').replace(/\s+/g, ' ').trim();
const core = s => { let x = norm(s), p; do { p = x; x = x.replace(TITLES, ''); } while (x !== p); return x; };
function lev(a, b) {
  if (Math.abs(a.length - b.length) > 3) return 9;
  const d = Array.from({length: b.length + 1}, (_, i) => i);
  for (let i = 1; i <= a.length; i++) { let p = d[0]; d[0] = i; for (let j = 1; j <= b.length; j++) { const t = d[j]; d[j] = Math.min(d[j] + 1, d[j - 1] + 1, p + (a[i - 1] !== b[j - 1])); p = t; } }
  return d[b.length];
}
function findEntity(name, type) {
  const n = norm(name), c = core(name); if (!n) return null;
  let best = null, score = 0;
  for (const e of S.ents) for (const x of [e.name, ...(e.aliases || [])]) {
    const xn = norm(x), xc = core(x); if (!xn) continue;
    let sc = xn === n ? 1 : xc && xc === c ? .95 : 0;
    const f1 = c.split(' ')[0], f2 = xc.split(' ')[0];
    if (!sc && f1.length > 3 && f1 === f2) sc = .8;
    if (!sc && c.length > 4 && lev(xc, c) <= (c.length > 8 ? 2 : 1)) sc = .76;
    if (sc && type && e.type !== type && !(type === 'npc' && e.type === 'pc')) sc -= .12;
    if (sc > score) { score = sc; best = e; }
  }
  return score >= .75 ? best : null;
}
const CALLOUTS = [
  /\b(gain|gains|gained|earn|earns|earned|lose|loses|lost|win|wins|won)\b[^.?!]{0,30}\b(favou?r|trust|respect|reputation|renown|standing|influence|friendship|enmity|ally|allies)\b/i,
  /\b(is|are|was|were)\s+(now\s+|officially\s+)?(dead|deceased|slain|killed|missing|captured|imprisoned|cursed|freed|hostile|friendly|unfriendly|indifferent|helpful|allied|your ally|an ally|in your debt|on your side)\b/i,
  /\b(dies|died|has died|is killed|was killed|perishes|perished|passes away|bleeds out)\b/i,
  /\b(level(s|ed)? up|reach(es|ed)? level|(you're|you are|is) now level|gain(s|ed)? a level|advance to level)\b/i,
  /\b(you (receive|obtain|acquire|loot)|add (it|that|this) to your (inventory|sheet)|(it|the [a-z ]{1,30}) is yours|you now (have|own|hold))\b/i,
  /\b(quest|mission|job|bounty|task|contract)\b[^.?!]{0,40}\b(complete|completed|done|finished|failed|accepted|started|begins|abandoned)\b/i,
  /\b(joins?|joined|leaves?|left)\s+(the|your)\s+party\b/i,
  /\b(betray(s|ed)|turns out|was actually|is actually|the truth is)\b/i,
  /\b(for the record|make a note|note that|write (that|this) down|canon(ically)?|officially|lore update|dm note)\b/i,
];
const isCallout = t => CALLOUTS.some(r => r.test(t));
const hi = (raw, rx) => { // escape a line and wrap search hits in <mark>
  if (!rx) return esc(raw);
  let out = '', last = 0;
  for (const m of raw.matchAll(rx)) { if (!m[0]) break; out += esc(raw.slice(last, m.index)) + '<mark>' + esc(m[0]) + '</mark>'; last = m.index + m[0].length; }
  return out + esc(raw.slice(last));
};
const SYN = {deceased: 'dead', slain: 'dead', killed: 'dead', died: 'dead', complete: 'completed', done: 'completed', finished: 'completed', succeeded: 'completed', started: 'active', accepted: 'active', ongoing: 'active', 'in progress': 'active', imprisoned: 'captured', kidnapped: 'captured', lost: 'lost', ally: 'allied', allies: 'allied', neutral: 'indifferent', enemy: 'hostile', unfriendly: 'unfriendly'};

/* ======================================================================= ribbon: who spoke when, in 180 bins */
function ribbonOf(lines, keys, total) {
  const n = 180, T = total || (lines.length ? lines[lines.length - 1].e : 0) || 1, acc = Array.from({length: n}, () => ({}));
  for (const l of lines) {
    const a = Math.max(0, Math.floor(l.s / T * n)), b = Math.min(n - 1, Math.floor(l.e / T * n));
    for (let i = a; i <= b; i++) { const ov = Math.min(l.e, (i + 1) * T / n) - Math.max(l.s, i * T / n); if (ov > 0) acc[i][l.k] = (acc[i][l.k] || 0) + ov; }
  }
  // w: each speaker's share of each slice in tenths, keys.length base-36 digits per slice (mirrors scribe.py)
  const w = acc.map(o => {
    const tot = keys.reduce((a, k) => a + (o[k] || 0), 0);
    if (!(tot > 0)) return '0'.repeat(keys.length);
    const raw = keys.map(k => (o[k] || 0) / tot * 10), base = raw.map(Math.floor);
    const order = keys.map((_, j) => j).sort((a, b) => ((raw[b] - base[b]) - (raw[a] - base[a])) || (a - b));
    for (const j of order.slice(0, 10 - base.reduce((a, b) => a + b, 0))) base[j]++;
    return base.map(b => b.toString(36)).join('');
  }).join('');
  return {keys, s: acc.map(o => { const k = Object.keys(o).sort((x, y) => o[y] - o[x])[0]; const i = keys.indexOf(k); return k == null || i < 0 ? '.' : i.toString(36); }).join(''), w};
}
function ribbonSvg(s, big) {
  const r = s.ribbon, cls = `ribbon${big ? ' big' : ''}`;
  if (!r || !r.s) return `<span class="${cls}"></span>`;
  const m = spkMap(s), n = r.s.length, K = Array.isArray(r.keys) ? r.keys.length : 0; let out = '';
  if (K && typeof r.w === 'string' && r.w.length === n * K) {
    // stacked shares: who talked how much in each slice (60 columns on a card, 180 on the session page)
    const g = big ? 1 : Math.max(1, Math.round(n / 60)), cols = Math.ceil(n / g), sps = r.keys.map(k => spk(m, k));
    for (let c = 0; c < cols; c++) {
      const sum = new Array(K).fill(0);
      for (let i = c * g; i < Math.min(n, (c + 1) * g); i++) for (let j = 0; j < K; j++) { const d = parseInt(r.w[i * K + j], 36); if (d > 0 && !sps[j].ignore) sum[j] += d; }
      const tot = sum.reduce((a, b) => a + b, 0); if (!tot) continue;
      const x = (c / cols * 100).toFixed(3), wd = (100 / cols + .05).toFixed(3), parts = []; let y = 0;
      for (let j = 0; j < K; j++) {
        if (!sum[j]) continue;
        const h = sum[j] / tot * 100;
        out += `<rect x="${x}%" y="${y.toFixed(2)}%" width="${wd}%" height="${(h + .4).toFixed(2)}%" fill="${pig(sps[j].color)}"/>`;
        y += h; parts.push(`${sps[j].label} ${Math.round(h)}%`);
      }
      if (big) out += `<rect x="${x}%" y="0" width="${wd}%" height="100%" fill="transparent"><title>${hms(c / cols * (+s.duration || 0))} · ${esc(parts.join(', '))}</title></rect>`;
    }
    return `<svg class="${cls}" preserveAspectRatio="none" ${big ? 'data-scrub role="img" aria-label="Who spoke when; click to jump"' : 'aria-hidden="true"'}>${out}</svg>`;
  }
  for (let i = 0; i < n;) {
    let j = i; while (j < n && r.s[j] === r.s[i]) j++;
    if (r.s[i] !== '.') { const k = r.keys[parseInt(r.s[i], 36)], sp = spk(m, k); if (!sp.ignore) out += `<rect x="${(i / n * 100).toFixed(3)}%" width="${((j - i) / n * 100 + .05).toFixed(3)}%" height="100%" fill="${pig(sp.color)}"><title>${esc(sp.label)}</title></rect>`; }
    i = j;
  }
  return `<svg class="${cls}" preserveAspectRatio="none" ${big ? 'data-scrub role="img" aria-label="Who spoke when; click to jump"' : 'aria-hidden="true"'}>${out}</svg>`;
}

/* ======================================================================= transcript import */
function linesToChunks(lines, minutes = 30) {
  const out = []; let cur = [], size = 0, start = lines[0]?.s || 0;
  for (const l of lines) {
    const row = {s: +(+l.s).toFixed(2), e: +(+l.e).toFixed(2), k: l.k, t: String(l.t || '')}, n = JSON.stringify(row).length;
    if (cur.length && (l.s - start >= minutes * 60 || size + n > 180000)) { out.push(cur); cur = []; size = 0; start = l.s; }
    cur.push(row); size += n;
  }
  if (cur.length) out.push(cur);
  return out;
}
function keyByName(rows) {
  const talk = {};
  rows.forEach(r => talk[r.who] = (talk[r.who] || 0) + Math.max(.5, r.e - r.s));
  const names = Object.keys(talk).sort((a, b) => talk[b] - talk[a]), key = {};
  names.forEach((n, i) => key[n] = 'S' + (i + 1));
  return {speakers: names.map(n => ({key: key[n], name: /^(speaker|spk|s)[ _-]?\d+$/i.test(n) || n === '?' ? null : n, talk: +talk[n].toFixed(1), turns: rows.filter(r => r.who === n).length})),
    lines: rows.map(r => ({s: r.s, e: r.e, k: key[r.who], t: r.t}))};
}
function timeFill(rows) { // transcripts without times get times from word counts (about 150 words a minute)
  let t = 0;
  rows.forEach(r => { const w = (r.t.match(/\S+/g) || []).length, d = Math.max(1, w / 2.5); if (r.s == null) { r.s = t; r.e = t + d; } else if (r.e == null) r.e = r.s + d; t = Math.max(t, r.e) + .3; });
  return rows;
}
function parseTranscript(text) {
  text = String(text || '').replace(/^﻿/, '');
  try {
    const j = JSON.parse(text);
    if (j && j.format === 'scribe-transcript/1') return {speakers: j.speakers, lines: j.segments, duration: j.source?.duration, file: j.source?.file, engine: j.source?.engine, voiceprintModel: j.voiceprintModel};
    const segs = Array.isArray(j) ? j : j.segments || j.utterances || j.results || [];
    if (segs.length) {
      const rows = segs.map(x => ({s: x.start ?? x.s ?? null, e: x.end ?? x.e ?? null, who: String(x.speaker ?? x.spk ?? x.k ?? x.name ?? 'Speaker'), t: String(x.text ?? x.t ?? x.transcript ?? '').trim()})).filter(r => r.t);
      return {...keyByName(timeFill(rows)), engine: 'imported JSON'};
    }
  } catch {}
  const rows = [];
  if (/-->/.test(text)) {
    for (const block of text.split(/\r?\n\s*\r?\n/)) {
      const ls = block.split(/\r?\n/).map(x => x.trim()).filter(Boolean), ti = ls.findIndex(x => x.includes('-->'));
      if (ti < 0) continue;
      const [a, b] = ls[ti].split('-->').map(x => secs(x.trim().split(' ')[0].replace(',', '.')));
      let body = ls.slice(ti + 1).join(' '), who = 'Speaker';
      const v = body.match(/^<v\s+([^>]+)>(.*)$/i), c = body.match(/^([^:]{1,40}):\s+(.+)$/);
      if (v) { who = v[1].trim(); body = v[2].replace(/<\/v>/i, ''); } else if (c) { who = c[1].trim(); body = c[2]; }
      body = body.replace(/<[^>]+>/g, '').trim();
      if (body) rows.push({s: a, e: b, who, t: body});
    }
  } else {
    let pend = null;
    for (const raw of text.split(/\r?\n/)) {
      const l = raw.trim(); if (!l || /^#|^duration /i.test(l)) continue;
      let m = l.match(/^\*{0,2}\[?((?:\d{1,2}:)?\d{1,2}:\d{2})(?:\.\d+)?\]?\*{0,2}\s*[-–—]?\s*\*{0,2}([^:*\]]{1,40}?):\*{0,2}\s+(.*)$/);
      if (m) { rows.push(pend = {s: secs(m[1]), e: null, who: m[2].trim(), t: m[3].trim()}); continue; }
      m = l.match(/^(.{1,40}?)\s{2,}((?:\d{1,2}:)?\d{1,2}:\d{2})\s*$/);
      if (m) { rows.push(pend = {s: secs(m[2]), e: null, who: m[1].trim(), t: ''}); continue; }
      m = l.match(/^\*{0,2}([A-Z][^:]{0,38}?)\*{0,2}:\s+(.+)$/);
      if (m) { rows.push(pend = {s: null, e: null, who: m[1].trim(), t: m[2].trim()}); continue; }
      if (pend) pend.t = (pend.t + ' ' + l).trim(); else rows.push(pend = {s: null, e: null, who: 'Speaker', t: l});
    }
    rows.forEach((r, i) => { if (r.s != null && r.e == null) r.e = rows[i + 1]?.s ?? null; });
  }
  const ok = rows.filter(r => r.t);
  return ok.length ? {...keyByName(timeFill(ok)), engine: 'imported text'} : null;
}
async function storeSession({no, date, title, parsed}) {
  const sid = 's' + (date || today()).replace(/-/g, '') + '-' + uid().slice(-4);
  const lines = (parsed.lines || []).filter(l => l && String(l.t || '').trim()).sort((a, b) => a.s - b.s);
  const keys = (parsed.speakers || []).map(sp => sp.key), chunks = linesToChunks(lines);
  const speakers = (parsed.speakers || []).map(sp => {
    const o = {key: sp.key, name: sp.name || null, talk: sp.talk ?? 0, turns: sp.turns ?? 0};
    ['guess', 'match', 'candidates', 'embedding', 'playerId'].forEach(k => sp[k] != null && (o[k] = sp[k]));
    if (!o.playerId && o.name) {
      const n = norm(o.name), f = core(o.name).split(' ')[0];
      const p = /^(dm|gm|dungeon master|game master|narrator)$/.test(n) ? dm() : S.players.find(p => norm(p.name) === n || (p.character && norm(p.character) === n) || (f.length > 2 && (f === core(p.name).split(' ')[0] || (p.character && f === core(p.character).split(' ')[0]))));
      if (p) o.playerId = p.id;
    }
    return o;
  });
  const total = parsed.duration || (lines.length ? lines[lines.length - 1].e : 0);
  const doc = {id: sid, no: +no || S.sessions.length + 1, title: title || '', date: date || today(), duration: total, file: parsed.file || '', engine: parsed.engine || '',
    voiceprintModel: parsed.voiceprintModel || null, speakers, chunks: chunks.length, lines: lines.length, status: speakers.every(s => s.playerId) ? 'named' : 'transcribed',
    ribbon: ribbonOf(lines, keys, total), created: Date.now()};
  for (let i = 0; i < chunks.length; i++) if (!await save(`${P.chunks(S.cid, sid)}/${String(i).padStart(3, '0')}`, {i, lines: chunks[i]})) return null;
  if (!await save(`${P.sessions(S.cid)}/${sid}`, doc)) return null;
  S.chunks.set(sid, lines); upsert('sessions', doc);
  return sid;
}
async function loadLines(sid) {
  if (S.chunks.has(sid)) return S.chunks.get(sid);
  const snap = await C(P.chunks(S.cid, sid)).get();
  const lines = snap.docs.sort((a, b) => a.id < b.id ? -1 : 1).flatMap(d => d.data().lines || []);
  S.chunks.set(sid, lines);
  const s = sess(sid);
  if (s && (!s.ribbon || typeof s.ribbon.w !== 'string') && lines.length) patch(`${P.sessions(S.cid)}/${sid}`, {ribbon: ribbonOf(lines, (s.speakers || []).map(x => x.key), s.duration)});
  return lines;
}
async function rewriteLines(sid, fn) { // fn(lines) -> lines, saved back chunk by chunk (only changed chunks)
  const snap = await C(P.chunks(S.cid, sid)).get();
  let changed = 0;
  for (const d of snap.docs.sort((a, b) => a.id < b.id ? -1 : 1)) {
    const before = JSON.stringify(d.data().lines), after = fn(clone(d.data().lines));
    if (JSON.stringify(after) !== before) { await save(`${P.chunks(S.cid, sid)}/${d.id}`, {...d.data(), lines: after}); changed++; }
  }
  S.chunks.delete(sid);
  return changed;
}

/* ======================================================================= Claude */
const tier = () => S.camp?.depth === 'deep' ? 'complex' : 'default';
const claudeErr = e => ({not_granted: 'Claude was not allowed for this page. Reload to be asked again.', rate_limited: e?.reason === 'usage_limit' ? 'You have reached your Claude usage limit for now. Try again later.' : 'Claude is busy; wait a minute and try again.',
  prompt_too_large: 'That was too much text for one request.', refused: 'Claude declined this request.', invalid_json: 'Claude’s answer could not be read. Try again.', sampling_disabled: 'Claude is not available on this account.',
  cancelled: 'Stopped.', session_expired: 'Sign in to Claude again, then retry.'}[e?.code] || 'Claude could not finish (connection or service hiccup). Try again.');
function rosterText() {
  const d = dm();
  const rows = S.players.filter(p => p.role !== 'dm').map(p => `- ${p.name}${p.character ? ` plays ${p.character}` : ''}${p.blurb ? ` (${p.blurb})` : ''}`);
  return `The DM is ${d ? d.name : 'unknown'}.\nPlayers:\n${rows.join('\n') || '- (none listed)'}`;
}
function codexBrief(text, limit = 12000) {
  const low = norm(text);
  const rows = S.ents.map(e => ({e, hit: [e.name, ...(e.aliases || [])].some(n => { const f = core(n).split(' ')[0]; return f.length > 2 && low.includes(f); })}))
    .sort((a, b) => (b.hit - a.hit) || ((b.e.updated || 0) - (a.e.updated || 0)));
  let out = '';
  for (const {e} of rows) {
    const l = `${e.name} | ${e.type} | ${e.status || '-'} | ${e.attitude || '-'}${e.aliases?.length ? ' | aka ' + e.aliases.join(', ') : ''}\n`;
    if (out.length + l.length > limit) break; out += l;
  }
  return out || '(empty: nothing recorded yet)';
}
function splitParts(lines, m, maxChars = 36000) {
  const parts = []; let cur = [], n = 0;
  for (const l of lines) {
    const row = `[${hms(l.s)}] ${spk(m, l.k).label}${isCallout(l.t) ? ' [CALLOUT?]' : ''}: ${l.t}`;
    if (cur.length && n + row.length > maxChars) { parts.push(cur); cur = []; n = 0; }
    cur.push(row); n += row.length + 1;
  }
  if (cur.length) parts.push(cur);
  return parts.map(p => p.join('\n'));
}
const partPrompt = (s, i, n, text, brief) => `You are the chronicler for a tabletop roleplaying campaign. Read part ${i + 1} of ${n} of a session transcript and pull out what happened.

Campaign: ${S.camp.name}${S.camp.system ? ` (${S.camp.system})` : ''}. Session ${s.no}.
${rosterText()}

Codex entries already recorded (name | type | status | attitude toward the party | aliases):
${brief}

The transcript comes from speech-to-text, so names can be misspelled; prefer the codex spelling. Times are h:mm:ss from the start of the session. Lines tagged [CALLOUT?] contain phrases DMs use to announce changes: check each one.

TRANSCRIPT PART ${i + 1}/${n}
${text}
END OF PART

Reply with only one JSON object of this shape:
{"scenes":[{"at":"h:mm:ss","end":"h:mm:ss","kind":"combat|social|exploration|puzzle|downtime|rules|table-talk","title":"short title","summary":"one or two sentences"}],
"events":[{"at":"h:mm:ss","text":"what happened, past tense","weight":1}],
"changes":[{"at":"h:mm:ss","entity":"name as in the codex or as spoken","type":"pc|npc|location|faction|item|quest|creature|lore","kind":"status|attitude|level|holder|quest|new|fact|relation","value":"see rules","text":"one sentence for the codex entry","quote":"the exact words from the transcript","speaker":"who said it","callout":true,"confidence":0.9}],
"quotes":[{"at":"h:mm:ss","speaker":"name","text":"exact words","why":"funny|epic|heartfelt|clever|ominous"}],
"threads":["open question or hook raised in this part"],
"nameFixes":[{"heard":"misheard spelling","means":"correct name"}]}

Rules for changes (things that should update the campaign notes):
- kind "status": value is one of alive, dead, missing, captured, cursed, unknown (quests: active, completed, failed; places: known, visited, destroyed; items: owned, lost, destroyed).
- kind "attitude": an NPC's or faction's attitude toward the party; value one of ${ATT.join(', ')}. "Gains favor with X" usually means one step friendlier.
- kind "level": value is the new level number, one change per character.
- kind "holder": an item changed hands; value is who holds it now.
- kind "quest": a quest started, was completed or failed; value active, completed or failed; entity is the quest's name.
- kind "new": a person, place, faction, item or quest that matters and is not in the codex yet; value "".
- kind "fact": a lasting fact, secret or revelation worth writing on an entry; value "".
- kind "relation": value like "ally of Lady Vale" or "brother of Aldric".
- callout is true only when the DM states the change out loud as a ruling ("the party gains favor with Seraphine", "Aldric is now dead", "you all reach level five").
- confidence 0 to 1. Do not invent anything the transcript does not support. Ignore out-of-game chatter for changes.
- Keep it to at most 12 scenes, 25 events, 25 changes, 6 quotes, 8 threads and 15 name fixes. Use [] for anything with no entries.`;
const synthPrompt = (s, notes, stats, prev) => `You are the chronicler for a tabletop roleplaying campaign. Using the notes taken from each part of session ${s.no}, write the session's records.

Campaign: ${S.camp.name}${S.camp.system ? ` (${S.camp.system})` : ''}. Tone for the recap: ${S.camp.tone || 'vivid and faithful, like a good fantasy novel'}.
${rosterText()}
${prev ? `Last session's recap, for continuity:\n${prev}\n` : ''}
Table stats: ${stats}

NOTES BY PART (JSON)
${JSON.stringify(notes.map(n => ({scenes: n.scenes, events: n.events, quotes: n.quotes, threads: n.threads, changes: (n.changes || []).map(c => `${c.entity}: ${c.text}`)})))}
END OF NOTES

Reply with only one JSON object of this shape:
{"title":"an evocative title for the session, 2 to 6 words",
"short":"a 2 to 3 sentence 'previously on' to read aloud at the start of next session",
"recap":"the player-facing recap: 3 to 6 paragraphs separated by blank lines, past tense, in-world, naming characters (not players), no dice or rules talk, no DM secrets",
"beats":[{"at":"h:mm:ss","text":"what happened, for the DM's notes"}],
"highlights":[{"at":"h:mm:ss","speaker":"name","text":"exact quote","why":"why it stood out"}],
"awards":[{"to":"player (character)","award":"a playful award title","why":"one sentence"}],
"threads":["open hooks and unanswered questions to follow up"],
"prep":["practical suggestions for the DM's next session"],
"spotlight":"one or two sentences on how evenly the spotlight was shared and who might want more next time",
"pacing":"one or two sentences on the session's pacing and balance of combat, roleplay and exploration"}
Use 8 to 20 beats, 3 to 6 highlights, one award per player, 3 to 5 prep ideas. Use only what the notes support.`;

function mergeChanges(list) {
  const out = new Map();
  for (const c of list) {
    if (!c || !c.entity || !c.kind) continue;
    const k = `${core(c.entity)}|${c.kind}|${norm(c.value)}`;
    const o = out.get(k);
    if (!o) out.set(k, {...c});
    else { o.confidence = Math.max(+o.confidence || 0, +c.confidence || 0); o.callout = o.callout || c.callout; if (secs(c.at) < secs(o.at)) { o.at = c.at; o.quote = c.quote || o.quote; } }
  }
  return [...out.values()];
}
async function analyze(sid) {
  const s = sess(sid);
  if (!S.sample) return toast('Open this page inside Claude to have Claude write the recap.');
  if (S.job) return toast('Claude is already working on a session.');
  if ((s.speakers || []).some(sp => !sp.playerId && !sp.ignore)) {
    const go = await modal(`<h2>Name the speakers first?</h2><p>Some voices in this session have no name yet. The recap is better when Claude knows who is the DM and who plays whom.</p><div class="row end"><button class="btn" data-go>Write it anyway</button><button class="btn pri" data-name>Name speakers</button></div>`,
      (m, close) => { $('[data-go]', m).onclick = () => close('go'); $('[data-name]', m).onclick = () => close('name'); });
    if (go === 'name') return whoIsWho(sid);
    if (go !== 'go') return;
  }
  const lines = await loadLines(sid), m = spkMap(s), rewrite = s.status === 'analyzed';
  const use = lines.filter(l => !spk(m, l.k).ignore);
  if (!use.length) return toast('This session has no transcript lines to read.');
  const parts = splitParts(use, m), brief = codexBrief(use.map(l => l.t).join(' '));
  const ctl = new AbortController();
  S.job = {sid, ctl, steps: parts.map((_, i) => ({t: `Read part ${i + 1} of ${parts.length}`, st: ''})).concat([{t: 'Write the recap and awards', st: ''}, {t: 'Save the records and proposed lore changes', st: ''}]), chars: 0};
  render();
  const step = (i, st) => { S.job.steps[i].st = st; paintJob(); };
  try {
    const notes = new Array(parts.length); let next = 0;
    const opts = () => ({signal: ctl.signal, modelTier: tier(), ...(rewrite ? {cache: false} : {})});
    const worker = async () => { while (next < parts.length && !ctl.signal.aborted) { const i = next++; step(i, 'go'); const r = await S.sample.json(partPrompt(s, i, parts.length, parts[i], brief), opts()); notes[i] = r && typeof r === 'object' && !Array.isArray(r) ? r : {}; step(i, 'ok'); } };
    try { await Promise.all([worker(), worker()]); } catch (e) { ctl.abort(); throw e; }
    const talk = {}; use.forEach(l => talk[l.k] = (talk[l.k] || 0) + (l.e - l.s));
    const tot = Object.values(talk).reduce((a, b) => a + b, 0) || 1;
    const stats = `${dur(s.duration)} recorded; talk share: ` + Object.entries(talk).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${spk(m, k).label} ${Math.round(v / tot * 100)}%`).join(', ');
    const prevS = S.sessions.filter(x => x.no < s.no && x.recap?.short).sort((a, b) => b.no - a.no)[0];
    const ns = parts.length + 1, ss = parts.length + 2;
    step(ns - 1, 'go');
    const syn = await S.sample.json(synthPrompt(s, notes, stats, prevS ? `${prevS.recap.short}` : ''), {...opts(), onText: ({text}) => { if (S.job) { S.job.chars = text.length; paintJob(); } }});
    step(ns - 1, 'ok'); step(ss - 1, 'go');
    await saveAnalysis(s, notes, syn || {});
    step(ss - 1, 'ok');
    toast('The recap is written. Review the proposed lore changes.');
    S.stab = 'recap';
  } catch (e) {
    if (e?.code !== 'cancelled') toast(claudeErr(e), 7000);
  } finally { S.job = null; render(); }
}
async function saveAnalysis(s, notes, syn) {
  const arr = k => notes.flatMap(n => Array.isArray(n[k]) ? n[k] : []);
  const changes = mergeChanges(arr('changes'));
  for (const c of S.changes.filter(c => c.sid === s.id && c.state === 'pending')) await del(`${P.changes(S.cid)}/${c.id}`);
  let n = 0;
  for (const c of changes) {
    const e = findEntity(c.entity, c.type);
    const kind = KIND_LABEL[c.kind] ? c.kind : 'fact';
    let value = String(c.value ?? '').trim().toLowerCase();
    value = SYN[value] || value;
    if (kind === 'level') value = String(parseInt(value.replace(/\D+/g, ' ')) || '');
    if (kind === 'attitude' && !ATT.includes(value)) continue;
    if (e && (kind === 'new' || ((kind === 'status' || kind === 'quest') && e.status === value) || (kind === 'attitude' && e.attitude === value) || (kind === 'level' && String(e.level || '') === value))) continue;
    const id = 'x-' + uid();
    await save(`${P.changes(S.cid)}/${id}`, {id, sid: s.id, no: s.no, entity: String(c.entity).slice(0, 120), type: TYPES[c.type] ? c.type : (e?.type || 'lore'), kind, value: kind === 'holder' || kind === 'relation' ? String(c.value || '') : value,
      text: String(c.text || '').slice(0, 600), quote: String(c.quote || '').slice(0, 400), at: secs(c.at), speaker: String(c.speaker || ''), callout: !!c.callout, confidence: Math.max(0, Math.min(1, +c.confidence || .5)),
      entityId: e?.id || null, state: 'pending', created: Date.now()});
    n++;
  }
  const fixes = []; const seen = new Set();
  for (const f of arr('nameFixes')) { if (!f?.heard || !f?.means || norm(f.heard) === norm(f.means) || seen.has(norm(f.heard))) continue; seen.add(norm(f.heard)); fixes.push({heard: String(f.heard), means: String(f.means)}); }
  const list = (v, max) => (Array.isArray(v) ? v : []).slice(0, max);
  await patch(`${P.sessions(S.cid)}/${s.id}`, {
    title: s.title || String(syn.title || '').slice(0, 120),
    recap: {title: String(syn.title || ''), short: String(syn.short || ''), text: String(syn.recap || ''), beats: list(syn.beats, 30), highlights: list(syn.highlights, 8), awards: list(syn.awards, 12),
      threads: list(syn.threads, 12), prep: list(syn.prep, 8), spotlight: String(syn.spotlight || ''), pacing: String(syn.pacing || '')},
    scenes: arr('scenes').slice(0, 80), quotes: arr('quotes').slice(0, 40), threadsRaw: arr('threads').slice(0, 30), nameFixes: fixes.slice(0, 40),
    status: 'analyzed', analyzedAt: Date.now(), proposed: n});
}
function paintJob() {
  const box = $('#job'); if (!box || !S.job) return;
  box.innerHTML = `<div class="prog">${S.job.steps.map(st => `<div><span class="s ${st.st}"></span><span>${esc(st.t)}</span></div>`).join('')}</div>${S.job.chars ? `<p class="tiny mu">Claude has written ${S.job.chars.toLocaleString()} characters…</p>` : ''}`;
}

/* ======================================================================= lore changes: apply / undo */
const pickF = (o, ks) => Object.fromEntries(ks.map(k => [k, o[k] === undefined ? null : clone(o[k])]));
async function applyChange(id, over = {}) {
  const c = {...S.changes.find(x => x.id === id), ...over};
  let e = (c.entityId && ent(c.entityId)) || findEntity(c.entity, c.type), created = false, before = null;
  if (!e) { e = {id: 'e-' + uid(), name: c.entity, type: c.type || 'lore', aliases: [], status: statuses(c.type)[0], attitude: '', summary: c.text || '', notes: '', tags: [], history: [], firstSeen: c.sid, created: Date.now()}; created = true; }
  else { e = clone(e); before = pickF(e, ['status', 'attitude', 'level', 'holder', 'relations', 'lastSeen']); }
  if (c.kind === 'status' || c.kind === 'quest') e.status = c.value || e.status;
  if (c.kind === 'attitude' && ATT.includes(c.value)) e.attitude = c.value;
  if (c.kind === 'level' && +c.value) e.level = +c.value;
  if (c.kind === 'holder') e.holder = c.value;
  if (c.kind === 'relation' && c.value) e.relations = [...(e.relations || []), c.value];
  e.history = [...(e.history || []), {cid: c.id, sid: c.sid, no: c.no, at: c.at, kind: c.kind, value: c.value, text: c.text, quote: c.quote}];
  e.lastSeen = c.sid; e.updated = Date.now();
  if (!await save(`${P.ents(S.cid)}/${e.id}`, e)) return false;
  upsert('ents', e);
  const done = {...c, state: 'applied', entityId: e.id, made: created, before, appliedAt: Date.now()};
  upsert('changes', done); render();
  return save(`${P.changes(S.cid)}/${c.id}`, done);
}
async function undoChange(id) {
  const c = S.changes.find(x => x.id === id), e = c && ent(c.entityId);
  if (e) {
    const rest = (e.history || []).filter(h => h.cid !== c.id);
    if (c.made && !rest.length) { drop('ents', e.id); await del(`${P.ents(S.cid)}/${e.id}`); }
    else { const back = {...clone(e), ...(c.before || {}), history: rest, updated: Date.now()}; upsert('ents', back); await save(`${P.ents(S.cid)}/${e.id}`, back); }
  }
  const undone = {...c, state: 'pending', before: null, made: null, appliedAt: null};
  upsert('changes', undone); render();
  await save(`${P.changes(S.cid)}/${c.id}`, undone);
}
const describe = c => {
  const v = c.value ? ` → ${c.value}` : '';
  return c.kind === 'new' ? `New ${TYPE1[c.type] || 'entry'}` : c.kind === 'fact' ? 'New fact' : `${KIND_LABEL[c.kind] || c.kind}${v}`;
};

/* ======================================================================= boot */
async function boot() {
  const hasClaude = !!(window.claude && typeof window.claude.use === 'function');
  let db = null;
  if (hasClaude) {
    const slowT = setTimeout(() => { S.slow = true; render(); }, 10000);
    db = await window.claude.use('db').catch(() => null);
    clearTimeout(slowT); S.slow = false;
    window.claude.use('sample').then(s => { S.sample = s; s?.limits?.().then(l => { S.tools = !!l?.tools; }).catch(() => {}); render(); }).catch(() => {});
    window.claude.use('downloads').then(d => { S.dl = d; }).catch(() => {});
  }
  if (!db) { db = MemDB(); S.mem = true; $('#previewNote').hidden = false; }
  S.db = db;
  const slowT = setTimeout(() => { if (!S.campsReady) { S.slow = true; render(); } }, 10000);
  C('campaigns').onSnapshot(snap => {
    S.camps = snap.docs.map(d => ({id: d.id, ...d.data()})).sort((a, b) => (a.created || 0) - (b.created || 0));
    if (!snap.metadata?.fromCache || S.camps.length) { S.campsReady = true; clearTimeout(slowT); }
    const want = S.cid && S.camps.find(c => c.id === S.cid) ? S.cid : (S.camps.find(c => c.id === lget('scribe.cid')) || S.camps[0])?.id;
    if (want && want !== S.cid && !S.creating) openCamp(want);
    else { S.camp = S.camps.find(c => c.id === S.cid) || null; render(); }
  }, e => { clearTimeout(slowT); toast(`Could not reach the campaign database (${e.code}).`, 8000); S.campsReady = true; render(); });
  route();
}
function openCamp(cid) {
  S.unsub.forEach(u => u()); S.unsub = []; S.chunks.clear();
  S.cid = cid; S.camp = S.camps.find(c => c.id === cid) || null; lset('scribe.cid', cid);
  S.players = []; S.ents = []; S.sessions = []; S.changes = []; Object.keys(S.ready).forEach(k => S.ready[k] = false);
  const label = {players: 'players', ents: 'the codex', sessions: 'sessions', changes: 'lore changes'};
  const sub = (key, path, sort) => S.unsub.push(C(path).onSnapshot(snap => {
    if (S.cid !== cid) return;
    S[key] = snap.docs.map(d => ({id: d.id, ...d.data()})).sort(sort);
    if (!snap.metadata?.fromCache || snap.docs.length) S.ready[key] = true;
    render();
  }, e => { S.ready[key] = true; toast(`Could not load ${label[key]} (${e.code}).`); render(); }));
  sub('players', P.players(cid), (a, b) => (b.role === 'dm') - (a.role === 'dm') || (a.created || 0) - (b.created || 0));
  sub('ents', P.ents(cid), (a, b) => String(a.name || '').localeCompare(String(b.name || '')));
  sub('sessions', P.sessions(cid), (a, b) => (+b.no || 0) - (+a.no || 0) || (b.created || 0) - (a.created || 0));
  sub('changes', P.changes(cid), (a, b) => (+b.no || 0) - (+a.no || 0) || (+a.at || 0) - (+b.at || 0));
  render();
}

/* ======================================================================= routing + render */
function route() {
  const h = location.hash.slice(1);
  S.dirty = false;
  if (h.startsWith('session-')) { if (S.view !== 'session' || S.arg !== h.slice(8)) { S.stab = 'recap'; S.tf = {q: '', spk: ''}; } S.view = 'session'; S.arg = h.slice(8); }
  else if (h.startsWith('entry-')) { S.view = 'codex'; S.arg = h.slice(6); }
  else { S.view = ['codex', 'changes', 'ask', 'table'].includes(h) ? h : 'chronicle'; S.arg = null; }
  render(); scrollTo(0, 0);
}
addEventListener('hashchange', route);
/* Snapshots re-render the view. A form the DM has typed into (S.dirty) is never rebuilt under them:
   those renders wait until the form is saved or left. A focused search box keeps its focus and caret. */
let deferred = false;
function render(force) {
  if (force) S.dirty = false;
  if (S.dirty) { deferred = true; return; }
  deferred = false;
  const a = document.activeElement;
  const keep = a && a.closest && a.closest('#view') && a.matches('input,textarea,select') ? {id: a.id, name: a.name, form: a.form?.id, s: a.selectionStart, e: a.selectionEnd} : null;
  const camp = $('#camp'), nav = $('#nav');
  camp.hidden = !S.camps.length; nav.hidden = !S.camp;
  if (S.camps.length) {
    camp.innerHTML = (S.camp ? '' : '<option value="" selected>New campaign</option>') + S.camps.map(c => `<option value="${esc(c.id)}"${c.id === S.cid ? ' selected' : ''}>${esc(c.name)}</option>`).join('') + '<option value="+">New campaign…</option>';
  }
  if (S.camp) {
    $$('a', nav).forEach(x => x.classList.toggle('on', x.dataset.v === S.view));
    const n = pending().length, b = $('#pend'); b.hidden = !n; b.textContent = n;
  }
  const v = $('#view');
  if (!S.db || !S.campsReady) v.innerHTML = `<div class="wrap"><div class="hero"><div><h1>Opening the chronicle…</h1><p class="mu">${S.slow ? 'Still connecting to your campaign database. Your campaigns appear here as soon as it answers.' : 'Loading your campaigns.'}</p></div></div></div>`;
  else if (!S.camp) v.innerHTML = viewWelcome();
  else v.innerHTML = `<div class="wrap">${({chronicle: viewChronicle, session: viewSession, codex: viewCodex, changes: viewChanges, ask: viewAsk, table: viewTable}[S.view] || viewChronicle)()}</div>`;
  if (keep) {
    const el = keep.id ? document.getElementById(keep.id) : keep.form && keep.name ? $(`#${keep.form} [name="${keep.name}"]`) : null;
    if (el && !el.disabled) { el.focus({preventScroll: true}); try { if (keep.s != null) el.setSelectionRange(keep.s, keep.e); } catch {} }
  }
  paintJob();
  if (S.view === 'session' && S.camp) fillTranscript();
}
const upsert = (key, doc) => { const i = S[key].findIndex(x => x.id === doc.id); if (i < 0) S[key] = [...S[key], doc]; else S[key] = S[key].map(x => x.id === doc.id ? doc : x); };
const drop = (key, id) => { S[key] = S[key].filter(x => x.id !== id); };

/* ======================================================================= views */
function viewWelcome() {
  return `<div class="wrap"><div class="hero"><div><h1>Start your chronicle</h1><p>Turn each session's recording into a transcript that knows who spoke, a recap Claude writes for you, and a campaign codex that updates itself when you say things like “Aldric is now dead.”</p></div></div>
  <div class="steps"><div class="card"><b>1</b><h3>Record</h3><p class="mu sm">A phone in the middle of the table, or the free Craig bot on Discord (one track per player).</p></div>
  <div class="card"><b>2</b><h3>Transcribe for free</h3><p class="mu sm">The free Session Scribe pipeline runs on your computer or in a Claude Code session: no account, no per-hour fee.</p></div>
  <div class="card"><b>3</b><h3>Let Claude keep the books</h3><p class="mu sm">Recap, highlights, awards, and lore changes you approve with one tap.</p></div></div>
  <form class="card" id="newCamp" style="display:grid;gap:12px;max-width:760px">
   <h2>Your table</h2>
   <div class="grid2"><label class="f"><span>Campaign name</span><input name="name" required placeholder="The Shattered Crown"></label>
   <label class="f"><span>Game system (optional)</span><input name="system" placeholder="D&amp;D 5e (2024)"></label></div>
   <label class="f"><span>Your name (the DM)</span><input name="dm" required placeholder="Your name"></label>
   <div><span class="mu sm">Players and their characters</span><div id="prow" style="display:grid;gap:8px;margin-top:6px">${[0, 1, 2, 3].map(prow).join('')}</div>
   <button type="button" class="btn small ghost" id="addP" style="margin-top:8px">Add another player</button></div>
   <div class="row end"><button class="btn pri">Create campaign</button></div></form></div>`;
}
const prow = () => `<div class="grid2"><input name="pn" placeholder="Player name" aria-label="Player name"><input name="pc" placeholder="Character name" aria-label="Character name"></div>`;

function viewChronicle() {
  const ss = S.sessions, hrs = ss.reduce((a, s) => a + (s.duration || 0), 0), pend = pending();
  const head = `<div class="hero"><div><h1>${esc(S.camp.name)}</h1><p class="mu">${ss.length} session${ss.length === 1 ? '' : 's'} · ${dur(hrs)} recorded · ${S.ents.length} codex entr${S.ents.length === 1 ? 'y' : 'ies'}</p></div>
   <div class="row"><a class="btn" href="#table">How to transcribe for free</a><button class="btn pri" data-a="import">Add a session</button></div></div>`;
  const note = pend.length ? `<div class="notice"><span><b>${pend.length} lore change${pend.length === 1 ? '' : 's'}</b> waiting for your nod${pend.some(c => c.callout) ? `, including ${pend.filter(c => c.callout).length} DM callout${pend.filter(c => c.callout).length === 1 ? '' : 's'}` : ''}.</span><a class="btn seal" href="#changes">Review changes</a></div>` : '';
  if (!S.ready.sessions) return head + `<p class="mu">Loading sessions…</p>`;
  if (!ss.length) return head + `<div class="empty"><h2>No sessions yet</h2><p>Add a transcript from the free pipeline (transcript.json), or paste any transcript with “Name: line” or subtitle times.</p><button class="btn pri" data-a="import">Add your first session</button></div>`;
  return head + note + `<div class="chapters">${ss.map(s => {
    const m = spkMap(s), pc = S.changes.filter(c => c.sid === s.id && c.state === 'pending').length;
    const st = s.status === 'analyzed' ? `<span class="tag completed">Recap written</span>` : (s.speakers || []).some(sp => !sp.playerId && !sp.ignore) ? `<span class="tag">Needs speaker names</span>` : `<span class="tag">Ready for the recap</span>`;
    return `<a class="chapter" href="#session-${esc(s.id)}"><div class="no">${esc(s.no ?? '–')}<small>${esc(niceDate(s.date))}<br>${esc(dur(s.duration))}</small></div>
     <div><h3>${esc(s.title || 'Untitled session')}</h3></div>
     <div class="row">${st}${pc ? `<span class="tag hostile">${pc} change${pc === 1 ? '' : 's'} to review</span>` : ''}<span class="tiny mu">${Object.values(m).filter(x => !x.ignore).map(x => esc(x.name)).join(', ')}</span></div>
     <div>${ribbonSvg(s)}${s.recap?.short ? `<p class="sm" style="margin:8px 0 0">${esc(s.recap.short)}</p>` : ''}</div></a>`;
  }).join('')}</div>`;
}

function viewSession() {
  const s = sess(S.arg);
  if (!s) return S.ready.sessions ? `<div class="empty" style="margin-top:30px"><h2>That session isn't here</h2><a class="btn" href="#chronicle">Back to the chronicle</a></div>` : `<p class="mu" style="margin-top:30px">Loading…</p>`;
  const m = spkMap(s), pc = S.changes.filter(c => c.sid === s.id);
  const tabs = [['recap', 'Recap'], ['transcript', 'Transcript'], ['changes', `Lore changes${pc.filter(c => c.state === 'pending').length ? ` (${pc.filter(c => c.state === 'pending').length})` : ''}`], ['insights', 'Insights']];
  const job = S.job && S.job.sid === s.id;
  return `<div class="shead"><div class="tiny mu"><a href="#chronicle">Chronicle</a> · Session ${esc(s.no ?? '?')} · ${esc(niceDate(s.date))} · ${esc(dur(s.duration))}</div>
   <input class="ttl" id="sTitle" value="${esc(s.title)}" placeholder="Untitled session" aria-label="Session title">
   <div style="margin-top:12px">${ribbonSvg(s, true)}<div class="legend">${Object.values(m).filter(x => !x.ignore).map(x => `<span><i class="dot" style="background:${pig(x.color)}"></i>${esc(x.label)}</span>`).join('')}</div></div>
   <div class="row" style="margin-top:14px"><button class="btn" data-a="who">Who's who</button>
   <button class="btn pri" data-a="analyze" ${job || S.job ? 'disabled' : ''}>${s.status === 'analyzed' ? 'Rewrite with Claude' : 'Write the recap with Claude'}</button>
   ${s.recap?.text ? `<button class="btn" data-a="copyRecap">Copy recap for players</button>` : ''}
   <button class="btn ghost dg" data-a="delSession">Delete session</button></div>
   ${job ? `<div class="card" style="margin-top:14px"><div class="row" style="justify-content:space-between"><h3>Claude is reading the session</h3><button class="btn small" data-a="stop">Stop</button></div><div id="job" style="margin-top:10px"></div></div>` : ''}
   ${!S.sample && !S.mem ? `<p class="tiny mu">Claude features light up once this page is opened inside Claude.</p>` : ''}
   <div class="stabs">${tabs.map(([k, l]) => `<button data-stab="${k}" class="${S.stab === k ? 'on' : ''}">${esc(l)}</button>`).join('')}</div></div>
   <div class="pane">${({recap: paneRecap, transcript: paneTranscript, changes: paneChanges, insights: paneInsights}[S.stab] || paneRecap)(s, m)}</div>`;
}
const atBtn = t => `<button class="at" data-jump="${+secs(t)}">${hms(secs(t))}</button>`;
function paneRecap(s) {
  const r = s.recap;
  if (!r) return `<div class="empty"><h2>No recap yet</h2><p>Claude reads the whole transcript in parts, then writes a player-facing recap, DM beats with timestamps, the best quotes, an award for each player, open threads, and the lore changes it heard, for you to approve.</p>
   <p class="tiny">Runs on your own Claude plan. A four-hour session takes a few minutes.</p><button class="btn pri" data-a="analyze" ${S.job ? 'disabled' : ''}>Write the recap with Claude</button></div>`;
  const fixes = (s.nameFixes || []).length ? `<div class="card"><h3>Misheard names</h3><p class="tiny mu">Speech-to-text guessed these spellings. Fix them across the transcript in one go.</p>${s.nameFixes.map((f, i) => `<div class="row" style="justify-content:space-between;margin-top:6px"><span><s class="mu">${esc(f.heard)}</s> → <b>${esc(f.means)}</b></span><button class="btn small" data-fix="${i}">Fix</button></div>`).join('')}</div>` : '';
  return `<div class="two"><div class="prose">
   ${r.short ? `<blockquote style="border-left-color:var(--lapis);margin-bottom:18px"><b>Previously…</b> ${esc(r.short)}</blockquote>` : ''}
   ${String(r.text || '').split(/\n\s*\n/).filter(Boolean).map(p => `<p>${esc(p)}</p>`).join('')}
   ${r.beats?.length ? `<h2 style="margin:26px 0 12px">What happened</h2><ul class="beats">${r.beats.map(b => `<li>${atBtn(b.at)}<span>${esc(b.text)}</span></li>`).join('')}</ul>` : ''}
   ${r.highlights?.length ? `<h2 style="margin:26px 0 12px">Highlights</h2><div class="list">${r.highlights.map(h => `<blockquote>“${esc(h.text)}”<footer>${esc(h.speaker)} · ${atBtn(h.at)}${h.why ? ` · ${esc(h.why)}` : ''}</footer></blockquote>`).join('')}</div>` : ''}
  </div><aside class="rail">
   ${r.awards?.length ? `<div class="card"><h3>Awards</h3><div class="list" style="margin-top:10px">${r.awards.map(a => `<div><b style="font-family:var(--title);font-size:18px">${esc(a.award)}</b><div class="sm">${esc(a.to)}</div><div class="tiny mu">${esc(a.why)}</div></div>`).join('')}</div></div>` : ''}
   ${r.threads?.length ? `<div class="card"><h3>Open threads</h3><ul class="sm" style="padding-left:18px;margin:8px 0 0">${r.threads.map(t => `<li>${esc(t)}</li>`).join('')}</ul></div>` : ''}
   ${r.prep?.length ? `<div class="card"><h3>For next session</h3><ul class="sm" style="padding-left:18px;margin:8px 0 0">${r.prep.map(t => `<li>${esc(t)}</li>`).join('')}</ul></div>` : ''}
   ${fixes}</aside></div>`;
}
function paneTranscript(s, m) {
  return `<div class="tools"><input type="search" id="tq" data-live placeholder="Search the transcript" value="${esc(S.tf.q)}" aria-label="Search the transcript">
   <span class="chip${!S.tf.spk ? ' on' : ''}" data-spk="">Everyone</span>${Object.values(m).filter(x => !x.ignore).map(x => `<span class="chip${S.tf.spk === x.key ? ' on' : ''}" data-spk="${esc(x.key)}"><i class="dot" style="background:${pig(x.color)}"></i>${esc(x.name)}</span>`).join('')}
   <span class="chip${S.tf.spk === '!callouts' ? ' on' : ''}" data-spk="!callouts">${SEAL} Callouts</span>
   <button class="btn small" data-a="replace">Find &amp; replace</button></div>
   <p class="tiny mu" id="tcount"></p><div class="lines" id="lines"><p class="mu">Loading transcript…</p></div>`;
}
async function fillTranscript() {
  const box = $('#lines'), s = sess(S.arg); if (!box || !s) return;
  const lines = await loadLines(s.id); if (!$('#lines') || S.arg !== s.id) return;
  const m = spkMap(s), q = norm(S.tf.q), f = S.tf.spk;
  const rx = S.tf.q.trim() ? new RegExp(S.tf.q.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'ig') : null;
  let shown = 0;
  const html = lines.map((l, i) => {
    const sp = spk(m, l.k), co = isCallout(l.t);
    if (sp.ignore && f !== l.k) return '';
    if (f === '!callouts' ? !co : f && l.k !== f) return '';
    if (q && !norm(l.t).includes(q) && !norm(sp.name).includes(q)) return '';
    shown++;
    const at = +l.s || 0;
    return `<div class="ln${rx ? ' hit' : ''}" id="L${i}" data-s="${at}"><button class="at" data-jump="${at}">${hms(at)}</button><button class="who" data-line="${i}" style="color:${pig(sp.color)}" title="Change who said this">${esc(sp.label)}</button><div class="t">${co ? SEAL : ''}${hi(String(l.t ?? ''), rx)}</div></div>`;
  }).join('');
  box.innerHTML = html || `<p class="mu">Nothing matches.</p>`;
  const c = $('#tcount'); if (c) c.textContent = `${shown.toLocaleString()} of ${lines.length.toLocaleString()} lines`;
  if (S.pendingJump != null) { const t = S.pendingJump; S.pendingJump = null; jumpTo(t); }
}
function jumpTo(t) {
  if (S.stab !== 'transcript' || S.tf.q || S.tf.spk) { S.stab = 'transcript'; S.tf = {q: '', spk: ''}; S.pendingJump = t; render(true); return; }
  const rows = $$('#lines .ln'); if (!rows.length) { S.pendingJump = t; return; }
  let best = rows[0]; for (const r of rows) { if (+r.dataset.s <= t + .5) best = r; else break; }
  best.scrollIntoView({block: 'center', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth'});
  best.classList.remove('flash'); void best.offsetWidth; best.classList.add('flash');
}
function changeCard(c, withSession) {
  const e = c.entityId && ent(c.entityId), applied = c.state === 'applied', gone = c.state === 'rejected';
  return `<div class="chg${c.callout ? ' callout' : ''}${applied || gone ? ' done' : ''}">
   <div><div class="row" style="gap:8px"><h4>${e ? `<a href="#entry-${esc(e.id)}">${esc(c.entity)}</a>` : esc(c.entity)}</h4><span class="tag">${esc(TYPE1[c.type] || c.type)}</span>${c.callout ? `<span class="tag hostile">${SEAL}DM callout</span>` : ''}${!e && c.kind !== 'new' && !applied ? '<span class="tag">creates an entry</span>' : ''}</div>
   <div style="margin-top:4px"><b>${esc(describe(c))}</b>${c.text ? ` · ${esc(c.text)}` : ''}</div>
   ${c.quote ? `<p class="q">“${esc(c.quote)}”${c.speaker ? ` · ${esc(c.speaker)}` : ''}</p>` : ''}
   <div class="tiny mu" style="margin-top:4px">${withSession ? `<a href="#session-${esc(c.sid)}">Session ${esc(c.no)}</a> · ` : ''}<button class="at" data-go="${esc(c.sid)}" data-t="${+c.at}">${hms(c.at)}</button>${c.confidence < .6 ? ' · Claude was unsure' : ''}</div></div>
   <div class="acts">${applied ? `<span class="tag completed">Applied</span><button class="btn small" data-undo="${esc(c.id)}">Undo</button>` : gone ? `<span class="tag">Dismissed</span><button class="btn small" data-restore="${esc(c.id)}">Restore</button>`
     : `<button class="btn small pri" data-apply="${esc(c.id)}">Apply</button><button class="btn small" data-edit="${esc(c.id)}">Edit</button><button class="btn small ghost" data-reject="${esc(c.id)}">Dismiss</button>`}</div></div>`;
}
function paneChanges(s) {
  const list = S.changes.filter(c => c.sid === s.id);
  if (!list.length) return `<div class="empty">${s.status === 'analyzed' ? 'Claude found no lore changes in this session.' : 'Lore changes appear here after Claude writes the recap.'}</div>`;
  const p = list.filter(c => c.state === 'pending');
  return `${p.length ? `<div class="row" style="margin-bottom:12px"><button class="btn seal" data-bulk="callouts:${esc(s.id)}">Apply all DM callouts</button><button class="btn" data-bulk="all:${esc(s.id)}">Apply all ${p.length}</button></div>` : ''}<div class="list">${list.map(c => changeCard(c)).join('')}</div>`;
}
function paneInsights(s, m) {
  const lines = S.chunks.get(s.id);
  if (!lines) { loadLines(s.id).then(() => S.stab === 'insights' && render()); return `<p class="mu">Counting…</p>`; }
  const talk = {}, turns = {}, words = {};
  lines.forEach(l => { talk[l.k] = (talk[l.k] || 0) + (l.e - l.s); turns[l.k] = (turns[l.k] || 0) + 1; words[l.k] = (words[l.k] || 0) + (l.t.match(/\S+/g) || []).length; });
  const keys = Object.keys(talk).filter(k => !spk(m, k).ignore).sort((a, b) => talk[b] - talk[a]), tot = keys.reduce((a, k) => a + talk[k], 0) || 1, max = Math.max(...keys.map(k => talk[k]), 1);
  const kinds = {}; (s.scenes || []).forEach(sc => { const d = Math.max(0, secs(sc.end) - secs(sc.at)); kinds[sc.kind] = (kinds[sc.kind] || 0) + d; });
  const kt = Object.values(kinds).reduce((a, b) => a + b, 0) || 1, kc = {combat: 1, social: 0, exploration: 2, puzzle: 5, downtime: 3, rules: 7, 'table-talk': 6};
  const callouts = lines.filter(l => isCallout(l.t)).length;
  return `<div class="two"><div style="display:grid;gap:22px">
   <section><h2>Who talked</h2><p class="tiny mu">Share of speaking time. Spotlight is more than talk time, but big gaps are worth a look.</p><div class="bars" style="margin-top:10px">${keys.map(k => { const x = spk(m, k); return `<div class="bar"><span>${esc(x.name)}</span><span class="tr"><i style="width:${(talk[k] / max * 100).toFixed(1)}%;background:${pig(x.color)}"></i></span><span class="v">${Math.round(talk[k] / tot * 100)}% · ${dur(talk[k])}</span></div>`; }).join('')}</div></section>
   ${Object.keys(kinds).length ? `<section><h2>How the time was spent</h2><div class="bars" style="margin-top:10px">${Object.entries(kinds).sort((a, b) => b[1] - a[1]).map(([k, v]) => `<div class="bar"><span>${esc(k)}</span><span class="tr"><i style="width:${(v / kt * 100).toFixed(1)}%;background:${pig(kc[k] ?? 4)}"></i></span><span class="v">${Math.round(v / kt * 100)}% · ${dur(v)}</span></div>`).join('')}</div></section>` : ''}
   ${s.scenes?.length ? `<section><h2>Scenes</h2><ul class="beats" style="margin-top:10px">${s.scenes.map(sc => `<li>${atBtn(sc.at)}<span><b>${esc(sc.title)}</b> <span class="tag">${esc(sc.kind)}</span><br><span class="sm mu">${esc(sc.summary)}</span></span></li>`).join('')}</ul></section>` : ''}
  </div><aside class="rail"><div class="card"><h3>By the numbers</h3><div class="sm" style="display:grid;gap:4px;margin-top:8px">
   <span>${dur(s.duration)} recorded, ${dur(tot)} of talk</span><span>${lines.length.toLocaleString()} lines, ${Object.values(words).reduce((a, b) => a + b, 0).toLocaleString()} words</span><span>${callouts} line${callouts === 1 ? '' : 's'} that sound like DM callouts</span>
   ${keys.map(k => `<span class="mu">${esc(spk(m, k).name)}: ${turns[k]} turns, ${words[k].toLocaleString()} words</span>`).join('')}</div></div>
   ${s.recap?.spotlight ? `<div class="card"><h3>Spotlight</h3><p class="sm">${esc(s.recap.spotlight)}</p></div>` : ''}
   ${s.recap?.pacing ? `<div class="card"><h3>Pacing</h3><p class="sm">${esc(s.recap.pacing)}</p></div>` : ''}</aside></div>`;
}

function viewCodex() {
  const f = S.cf, q = norm(f.q);
  const list = S.ents.filter(e => (f.type === 'all' || e.type === f.type) && (!q || norm([e.name, ...(e.aliases || []), e.summary].join(' ')).includes(q)));
  const counts = {}; S.ents.forEach(e => counts[e.type] = (counts[e.type] || 0) + 1);
  const sel = S.arg && ent(S.arg);
  const groups = Object.keys(TYPES).map(t => [t, list.filter(e => e.type === t)]).filter(([, l]) => l.length);
  return `<div class="hero"><div><h1>Codex</h1><p class="mu">Everyone and everything your table has met. Approved lore changes write themselves in here, with the session and the moment they came from.</p></div>
   <div class="row"><button class="btn" data-a="importNotes">Import notes with Claude</button><button class="btn pri" data-a="newEntry">New entry</button></div></div>
   <div class="tools"><input type="search" id="cq" data-live placeholder="Search the codex" value="${esc(f.q)}" aria-label="Search the codex">
   <span class="chip${f.type === 'all' ? ' on' : ''}" data-ct="all">All ${S.ents.length}</span>${Object.entries(TYPES).filter(([t]) => counts[t]).map(([t, l]) => `<span class="chip${f.type === t ? ' on' : ''}" data-ct="${t}">${esc(l)} ${counts[t]}</span>`).join('')}</div>
   ${!S.ents.length ? `<div class="empty"><h2>The codex is empty</h2><p>It fills up as you approve lore changes. You can also add entries by hand, or import your existing notes (Obsidian or any text) and let Claude sort them into entries.</p></div>` :
   `<div class="codex"><div class="elist">${groups.map(([t, l]) => `<h5>${esc(TYPES[t])}</h5>${l.map(e => `<a href="#entry-${esc(e.id)}" class="${sel && sel.id === e.id ? 'on' : ''}"><b>${esc(e.name)}</b>${e.status && !['alive', 'known', 'active', 'owned'].includes(e.status) ? `<span class="tag ${esc(e.status)}">${esc(e.status)}</span>` : e.attitude ? `<span class="tag ${esc(e.attitude)}">${esc(e.attitude)}</span>` : '<span></span>'}<small>${esc((e.summary || '').slice(0, 90))}</small></a>`).join('')}`).join('') || '<p class="mu" style="padding:14px">Nothing matches.</p>'}</div>
   <div>${sel ? entryEditor(sel) : `<div class="empty">Pick an entry to read or edit it.</div>`}</div></div>`}`;
}
function entryEditor(e) {
  const hist = [...(e.history || [])].sort((a, b) => (b.no || 0) - (a.no || 0) || (b.at || 0) - (a.at || 0));
  return `<form class="card" id="entryForm" data-id="${esc(e.id)}" style="display:grid;gap:12px">
   <div class="row" style="justify-content:space-between"><span class="tag">${esc(TYPE1[e.type] || e.type)}</span><span class="tiny mu">${e.firstSeen && sess(e.firstSeen) ? `First seen in session ${esc(sess(e.firstSeen).no)}` : ''}</span></div>
   <input name="name" class="ttl" value="${esc(e.name)}" aria-label="Name" required>
   <div class="grid2"><label class="f"><span>Type</span><select name="type">${Object.keys(TYPE1).map(t => `<option value="${t}"${t === e.type ? ' selected' : ''}>${TYPE1[t]}</option>`).join('')}</select></label>
   <label class="f"><span>Status</span><select name="status">${[...new Set([...statuses(e.type), e.status].filter(Boolean))].map(x => `<option${x === e.status ? ' selected' : ''}>${esc(x)}</option>`).join('')}</select></label>
   ${['npc', 'faction', 'creature', 'pc'].includes(e.type) ? `<label class="f"><span>Attitude toward the party</span><select name="attitude"><option value="">—</option>${ATT.map(a => `<option${a === e.attitude ? ' selected' : ''}>${a}</option>`).join('')}</select></label>` : ''}
   ${e.type === 'pc' ? `<label class="f"><span>Level</span><input name="level" type="number" min="1" max="30" value="${esc(e.level || '')}"></label>` : ''}
   ${e.type === 'item' ? `<label class="f"><span>Held by</span><input name="holder" value="${esc(e.holder || '')}"></label>` : ''}
   <label class="f"><span>Also known as (comma separated)</span><input name="aliases" value="${esc((e.aliases || []).join(', '))}"></label></div>
   <label class="f"><span>Summary</span><textarea name="summary" rows="4">${esc(e.summary || '')}</textarea></label>
   <label class="f"><span>DM notes (kept out of player recaps)</span><textarea name="notes" rows="3">${esc(e.notes || '')}</textarea></label>
   ${(e.relations || []).length ? `<div class="sm"><b>Relationships:</b> ${e.relations.map(esc).join(' · ')}</div>` : ''}
   <div class="row end"><button type="button" class="btn ghost dg" data-a="delEntry">Delete</button><button type="button" class="btn" data-a="mergeEntry">Merge into…</button>${S.sample ? `<button type="button" class="btn" data-a="sumEntry">Rewrite summary with Claude</button>` : ''}<button class="btn pri">Save</button></div>
   <div><h3 style="margin-bottom:12px">History</h3>${hist.length ? `<ul class="hist">${hist.map(h => `<li><div class="tiny mu">${sess(h.sid) ? `<a href="#session-${esc(h.sid)}">Session ${esc(h.no)}</a> · <button type="button" class="at" data-go="${esc(h.sid)}" data-t="${+h.at}">${hms(h.at)}</button>` : `Session ${esc(h.no)}`}${h.kind && h.kind !== 'fact' && h.kind !== 'new' ? ` · ${esc(KIND_LABEL[h.kind] || h.kind)}${h.value ? ` → ${esc(h.value)}` : ''}` : ''}</div><div>${esc(h.text)}</div>${h.quote ? `<div class="q sm mu"><i>“${esc(h.quote)}”</i></div>` : ''}</li>`).join('')}</ul>` : `<p class="mu sm">No history yet. Approved lore changes land here.</p>`}</div></form>`;
}
function viewChanges() {
  const p = pending(), done = S.changes.filter(c => c.state !== 'pending').sort((a, b) => (b.appliedAt || b.created || 0) - (a.appliedAt || a.created || 0)).slice(0, 40);
  const bySess = {}; p.forEach(c => (bySess[c.sid] = bySess[c.sid] || []).push(c));
  return `<div class="hero"><div><h1>Lore changes</h1><p class="mu">What Claude heard that should change your notes. A red seal marks things you said out loud as rulings. Nothing touches the codex until you apply it, and every change can be undone.</p></div>
   ${p.length ? `<div class="row"><button class="btn seal" data-bulk="callouts:">Apply all DM callouts</button><button class="btn" data-bulk="all:">Apply all ${p.length}</button></div>` : ''}</div>
   ${p.length ? Object.entries(bySess).map(([sid, l]) => `<h2 style="margin:18px 0 10px">Session ${esc(l[0].no)}${sess(sid)?.title ? `: ${esc(sess(sid).title)}` : ''}</h2><div class="list">${l.map(c => changeCard(c)).join('')}</div>`).join('') : `<div class="empty">Nothing waiting. New proposals appear after Claude writes a session's recap.</div>`}
   ${done.length ? `<h2 style="margin:30px 0 10px">Recently handled</h2><div class="list">${done.map(c => changeCard(c, true)).join('')}</div>` : ''}`;
}
function viewAsk() {
  const sug = ['What happened last session?', 'Who is hostile to the party right now?', 'What open threads have we left hanging?', S.ents.find(e => e.type === 'npc') ? `What do we know about ${S.ents.find(e => e.type === 'npc').name}?` : 'Which NPCs have we met?'];
  return `<div class="hero"><div><h1>Ask the archive</h1><p class="mu">Claude answers from your codex, recaps and transcripts, and says which session it found things in.</p></div>${S.ask.length ? `<button class="btn ghost" data-a="clearAsk">New conversation</button>` : ''}</div>
   ${!S.sample ? `<div class="empty">Open this page inside Claude to ask questions.</div>` : `<div class="chat" id="chat">${S.ask.map(t => `<div class="msg ${t.role === 'user' ? 'me' : 'cl'}">${esc(t.content)}</div>`).join('')}${S.askBusy ? `<div class="msg cl" id="askLive">${esc(S.askBusy.text || 'Looking through the archive…')}</div>` : ''}</div>
   ${!S.ask.length ? `<div class="row" style="margin:6px 0 14px">${sug.map(q => `<button class="chip" data-q="${esc(q)}">${esc(q)}</button>`).join('')}</div>` : ''}
   <form id="askForm" class="row" style="max-width:820px;margin-top:14px;flex-wrap:nowrap"><input name="q" id="askQ" value="${esc(S.askDraft || '')}" placeholder="Ask about your campaign" autocomplete="off" aria-label="Question" ${S.askBusy ? 'disabled' : ''}><button class="btn pri" ${S.askBusy ? 'disabled' : ''}>Ask</button>${S.askBusy ? `<button type="button" class="btn" data-a="stopAsk">Stop</button>` : ''}</form>`}`;
}
function viewTable() {
  const c = S.camp;
  const voices = S.players.filter(p => p.voice?.embedding);
  return `<div class="hero"><div><h1>The table</h1><p class="mu">Who plays, how recordings get in, and your exports.</p></div></div>
  <div class="two"><div style="display:grid;gap:22px">
   <form class="card" id="campForm" style="display:grid;gap:12px"><h2>Campaign</h2>
    <div class="grid2"><label class="f"><span>Name</span><input name="name" value="${esc(c.name)}" required></label><label class="f"><span>Game system</span><input name="system" value="${esc(c.system || '')}"></label></div>
    <label class="f"><span>Recap tone</span><input name="tone" value="${esc(c.tone || '')}" placeholder="vivid and faithful, like a good fantasy novel"></label>
    <label class="f"><span>How hard Claude thinks</span><select name="depth"><option value="">Standard (faster, uses less of your plan)</option><option value="deep"${c.depth === 'deep' ? ' selected' : ''}>Deeper (most capable model, slower)</option></select></label>
    <div class="row end"><button class="btn pri">Save</button></div></form>
   <section class="card"><div class="row" style="justify-content:space-between"><h2>Players</h2><button class="btn small" data-a="addPlayer">Add player</button></div>
    <div class="list" style="margin-top:12px">${S.players.map(p => `<div class="row" style="justify-content:space-between;border-bottom:1px solid var(--line);padding-bottom:10px"><span class="row" style="gap:10px"><i class="dot" style="background:${pig(p.color)};width:16px;height:16px"></i><span><b>${esc(p.name)}</b>${p.role === 'dm' ? ' · DM' : p.character ? ` · ${esc(p.character)}` : ''}<br><span class="tiny mu">${p.voice?.embedding ? `Voice known from ${esc(p.voice.n)} session${p.voice.n === 1 ? '' : 's'}` : 'Voice not learned yet'}</span></span></span><button class="btn small" data-editp="${esc(p.id)}">Edit</button></div>`).join('') || '<p class="mu">No players yet.</p>'}</div></section>
   <section class="card" style="display:grid;gap:10px"><h2>Getting recordings in, free</h2>
    <p class="sm"><b>Record:</b> a phone in the middle of the table (voice memo is fine), or the free <b>Craig</b> bot on Discord, which records one track per person so every line is named for certain.</p>
    <p class="sm"><b>Transcribe with Claude Code (no install):</b> start a Claude Code session on your dnd-tracker repository and paste this, with a link to the recording (Dropbox or Google Drive) or a Craig zip:</p>
    <pre>Use the session-scribe skill to transcribe my session recording: PASTE-LINK-HERE
Session Scribe campaign id: ${esc(S.cid)}</pre><button class="btn small" data-a="copyPrompt" style="justify-self:start">Copy prompt</button>
    <p class="sm"><b>Or on your own computer:</b> install Python 3.10 or newer, then, in your dnd-tracker folder:</p>
    <pre>pip install -r scribe/pipeline/requirements.txt
python scribe/pipeline/scribe.py transcribe session.m4a --speakers ${Math.max(2, S.players.length)} --voices voices.json --out out</pre>
    <p class="sm">and add <code>out/transcript.json</code> with <b>Add a session</b>. ${voices.length ? 'Download voices.json below so known voices are named automatically.' : 'After you name speakers once, voices.json lets the next session name them automatically.'}</p>
    <p class="sm"><b>Already have a transcript?</b> Paste anything with “Name: line” or subtitle times (Otter, Zoom, Discord bots, Gemini).</p></section></div>
  <aside class="rail"><div class="card" style="display:grid;gap:10px"><h3>Exports</h3>
    <button class="btn" data-a="obsidian">Obsidian vault (.zip)</button><button class="btn" data-a="backup">Full backup (.json)</button><button class="btn" data-a="voices" ${voices.length ? '' : 'disabled'}>voices.json for the pipeline</button>
    <label class="btn" style="justify-content:center">Restore a backup<input type="file" accept=".json" id="restore" hidden></label>
    <p class="tiny mu">Campaign id: <code>${esc(S.cid)}</code></p></div>
   <div class="card"><h3>Danger zone</h3><p class="tiny mu">Deletes this campaign's sessions, transcripts, codex and changes from the database.</p><button class="btn dg" data-a="delCamp">Delete campaign</button></div></aside></div>`;
}

/* ======================================================================= dialogs */
async function importDialog() {
  let parsed = null;
  const nextNo = Math.max(0, ...S.sessions.map(s => +s.no || 0)) + 1;
  await modal(`<h2>Add a session</h2>
   <div class="drop" id="drop" tabindex="0" role="button"><b>Drop a transcript here</b><br><span class="sm mu">transcript.json from the pipeline, or .txt, .md, .vtt, .srt, .json from anywhere</span><input type="file" id="f" accept=".json,.txt,.md,.vtt,.srt" hidden></div>
   <label class="f"><span>…or paste the transcript</span><textarea id="paste" rows="5" placeholder="DM: You reach the gates of Highmoor.&#10;Alex: Thorin knocks."></textarea></label>
   <div class="grid2"><label class="f"><span>Session number</span><input id="no" type="number" min="0" value="${nextNo}"></label><label class="f"><span>Played on</span><input id="date" type="date" value="${today()}"></label></div>
   <label class="f"><span>Title (optional; Claude can name it)</span><input id="title"></label>
   <p id="pv" class="sm mu">Nothing loaded yet.</p>
   <div class="row end"><button class="btn" data-x>Cancel</button><button class="btn pri" id="go" disabled>Add session</button></div>`, (m, close) => {
    const show = (txt, src) => {
      parsed = parseTranscript(txt);
      $('#pv', m).innerHTML = parsed ? `<b>${parsed.lines.length.toLocaleString()} lines</b> · ${parsed.speakers.length} speakers (${parsed.speakers.map(s => esc(s.name || s.key)).join(', ')}) · ${dur(parsed.duration || parsed.lines.at(-1)?.e)}${src ? ` · ${esc(src)}` : ''}` : `<span style="color:var(--seal)">Couldn't find any lines in that. Use “Name: text” lines, subtitles, or transcript.json.</span>`;
      $('#go', m).disabled = !parsed;
    };
    const read = f => f && f.text().then(t => { show(t, f.name); if (parsed?.file == null && parsed) parsed.file = f.name; });
    const drop = $('#drop', m);
    drop.onclick = () => $('#f', m).click(); drop.onkeydown = e => (e.key === 'Enter' || e.key === ' ') && $('#f', m).click();
    $('#f', m).onchange = e => read(e.target.files[0]);
    drop.ondragover = e => { e.preventDefault(); drop.classList.add('over'); }; drop.ondragleave = () => drop.classList.remove('over');
    drop.ondrop = e => { e.preventDefault(); drop.classList.remove('over'); read(e.dataTransfer.files[0]); };
    let t, fromPaste = false;
    $('#paste', m).oninput = e => { fromPaste = true; clearTimeout(t); t = setTimeout(() => e.target.value.trim() && show(e.target.value), 300); };
    $('#f', m).addEventListener('change', () => { fromPaste = false; });
    drop.addEventListener('drop', () => { fromPaste = false; });
    $('#go', m).onclick = async () => {
      if (fromPaste) { clearTimeout(t); show($('#paste', m).value); if (!parsed) return; } // never store a parse older than the text
      $('#go', m).disabled = true; $('#go', m).textContent = 'Saving…';
      const sid = await storeSession({no: $('#no', m).value, date: $('#date', m).value, title: $('#title', m).value.trim(), parsed});
      close(sid);
      if (sid) { location.hash = 'session-' + sid; setTimeout(() => { const s = sess(sid); if (s && s.speakers.some(sp => !sp.playerId)) whoIsWho(sid); }, 600); }
    };
  });
}
async function whoIsWho(sid) {
  const s = sess(sid); if (!s) return;
  const lines = await loadLines(sid), m = spkMap(s);
  const samples = k => { const ls = lines.filter(l => l.k === k).sort((a, b) => b.t.length - a.t.length); return [ls[0], ls[Math.floor(ls.length / 2)], ls[ls.length - 1]].filter(Boolean).filter((v, i, a) => a.indexOf(v) === i).slice(0, 3); };
  const opts = sel => `<option value="">Not sure yet</option>${S.players.map(p => `<option value="${esc(p.id)}"${p.id === sel ? ' selected' : ''}>${esc(p.name)}${p.role === 'dm' ? ' (DM)' : p.character ? ` (${esc(p.character)})` : ''}</option>`).join('')}<option value="+new">Someone new…</option><option value="!ignore"${sel === '!ignore' ? ' selected' : ''}>Not a person (noise, music, TV)</option>`;
  const total = (s.speakers || []).reduce((a, x) => a + (x.talk || 0), 0) || 1;
  await modal(`<h2>Who's who</h2><p class="sm mu">Match each voice to a person. ${s.voiceprintModel ? 'Voices you name here are remembered, so the pipeline can name them itself next time.' : ''}</p>
   <div id="spks">${(s.speakers || []).map(sp => { const x = spk(m, sp.key); const sel = sp.ignore ? '!ignore' : sp.playerId || (sp.match && S.players.find(p => p.name === sp.match.name)?.id) || ''; return `<div class="spk" data-k="${esc(sp.key)}"><div><b style="color:${pig(x.color)}">${esc(sp.key)}</b> <span class="tiny mu">${Math.round((sp.talk || 0) / total * 100)}% of talk · ${esc(sp.turns || 0)} turns${sp.match ? ` · voice sounds like ${esc(sp.match.name)}${sp.match.unsure ? ' (close call)' : ''}` : ''}${sp.guess === 'DM' ? ' · talks most, probably the DM' : ''}${sp.name && !sp.playerId ? ` · labelled “${esc(sp.name)}”` : ''}</span>
    ${samples(sp.key).map(l => `<p class="ex">“${esc(l.t.slice(0, 160))}${l.t.length > 160 ? '…' : ''}”</p>`).join('')}<p class="tiny mu" data-why></p></div>
    <div style="display:grid;gap:6px;align-content:start"><select aria-label="Who is ${esc(sp.key)}">${opts(sel)}</select><input placeholder="New person's name" hidden aria-label="New person's name"></div></div>`; }).join('')}</div>
   <div class="row end">${S.sample ? `<button class="btn" id="guess">Let Claude guess</button>` : ''}<button class="btn" data-x>Cancel</button><button class="btn pri" id="ok">Save names</button></div>`, (mm, close) => {
    $$('.spk select', mm).forEach(sel => sel.onchange = () => { const i = sel.nextElementSibling; i.hidden = sel.value !== '+new'; if (!i.hidden) i.focus(); });
    const g = $('#guess', mm);
    if (g) g.onclick = async () => {
      g.disabled = true; g.textContent = 'Claude is listening…';
      const body = (s.speakers || []).map(sp => `${sp.key} (${Math.round((sp.talk || 0) / total * 100)}% of talk${sp.match ? `, voice resembles ${sp.match.name}` : ''}):\n${lines.filter(l => l.k === sp.key).slice(0, 14).map(l => '  - ' + l.t.slice(0, 220)).join('\n')}`).join('\n\n');
      try {
        const r = await S.sample.json(`Work out who is who in a tabletop roleplaying session transcript.\n${rosterText()}\nThe DM narrates, voices NPCs and asks for rolls; players speak for their characters (often naming them) or get addressed by name.\n\nSample lines by unnamed speaker:\n${body}\n\nReply with only a JSON array: [{"key":"S1","name":"exact player name from the list, or null","confidence":0.8,"why":"short reason"}]`, {modelTier: 'default'});
        for (const x of Array.isArray(r) ? r : []) {
          const row = $(`.spk[data-k="${CSS.escape(String(x.key))}"]`, mm); if (!row) continue;
          const p = S.players.find(p => norm(p.name) === norm(x.name)); if (p) $('select', row).value = p.id;
          $('[data-why]', row).textContent = x.name ? `Claude: ${x.name}${x.confidence < .6 ? '?' : ''}: ${x.why || ''}` : `Claude: not sure. ${x.why || ''}`;
        }
      } catch (e) { toast(claudeErr(e)); }
      g.disabled = false; g.textContent = 'Let Claude guess';
    };
    $('#ok', mm).onclick = async () => {
      $('#ok', mm).disabled = true;
      const speakers = clone(s.speakers || []);
      for (const row of $$('.spk', mm)) {
        const sp = speakers.find(x => x.key === row.dataset.k), v = $('select', row).value;
        sp.ignore = v === '!ignore'; sp.playerId = null;
        if (v === '+new') { const name = $('input', row).value.trim(); if (name) { const id = 'p-' + uid(); await save(`${P.players(S.cid)}/${id}`, {id, name, role: 'player', character: '', color: S.players.length % 8, created: Date.now()}); sp.playerId = id; } }
        else if (v && v !== '!ignore') sp.playerId = v;
      }
      await patch(`${P.sessions(S.cid)}/${sid}`, {speakers, status: s.status === 'analyzed' ? 'analyzed' : speakers.every(x => x.playerId || x.ignore) ? 'named' : 'transcribed'});
      for (const sp of speakers) { // learn voiceprints: running average per player
        if (!sp.playerId || !sp.embedding || !s.voiceprintModel || sp.voiceLearned) continue;
        const p = player(sp.playerId) || (await D(`${P.players(S.cid)}/${sp.playerId}`).get()).data(); if (!p) continue;
        const old = p.voice && p.voice.model === s.voiceprintModel ? p.voice : null, n = old ? old.n : 0;
        let v = sp.embedding.map((x, i) => old ? (old.embedding[i] * n + x) / (n + 1) : x); const len = Math.hypot(...v) || 1; v = v.map(x => +(x / len).toFixed(5));
        await patch(`${P.players(S.cid)}/${sp.playerId}`, {voice: {model: s.voiceprintModel, embedding: v, n: n + 1, updated: Date.now()}});
        sp.voiceLearned = true;
      }
      if (speakers.some(x => x.voiceLearned)) await patch(`${P.sessions(S.cid)}/${sid}`, {speakers});
      close(true); toast('Speakers saved.');
    };
  });
}
async function lineSpeaker(i) {
  const s = sess(S.arg), lines = await loadLines(s.id), l = lines[i], m = spkMap(s); if (!l) return;
  await modal(`<h2>Who said this?</h2><p>“${esc(l.t.slice(0, 300))}”</p><label class="f"><span>Speaker</span><select id="w">${Object.values(m).map(x => `<option value="${esc(x.key)}"${x.key === l.k ? ' selected' : ''}>${esc(x.label)}</option>`).join('')}</select></label>
   <label class="f"><span>Text</span><textarea id="t" rows="4">${esc(l.t)}</textarea></label><div class="row end"><button class="btn" data-x>Cancel</button><button class="btn pri" id="ok">Save line</button></div>`, (mm, close) => {
    $('#ok', mm).onclick = async () => {
      const k = $('#w', mm).value, t = $('#t', mm).value.trim(); close(true);
      await rewriteLines(s.id, ls => ls.map(x => x.s === l.s && x.t === l.t && x.k === l.k ? {...x, k, t: t || x.t} : x));
      render();
    };
  });
}
async function replaceDialog(pre) {
  const s = sess(S.arg);
  await modal(`<h2>Find &amp; replace</h2><p class="sm mu">Fix a misheard name everywhere in this session's transcript.</p>
   <div class="grid2"><label class="f"><span>Find</span><input id="a" value="${esc(pre?.heard || '')}"></label><label class="f"><span>Replace with</span><input id="b" value="${esc(pre?.means || '')}"></label></div>
   <p class="sm mu" id="cnt"></p><div class="row end"><button class="btn" data-x>Cancel</button><button class="btn pri" id="ok">Replace all</button></div>`, async (mm, close) => {
    const lines = await loadLines(s.id);
    const rx = () => { const a = $('#a', mm).value.trim(); return a ? new RegExp(`\\b${a.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'gi') : null; };
    const count = () => { const r = rx(); $('#cnt', mm).textContent = r ? `${lines.reduce((n, l) => n + (l.t.match(r) || []).length, 0)} matches` : ''; };
    $('#a', mm).oninput = count; count();
    $('#ok', mm).onclick = async () => {
      const r = rx(), b = $('#b', mm).value; if (!r) return; close(true);
      const n = await rewriteLines(s.id, ls => ls.map(l => ({...l, t: l.t.replace(r, b)})));
      if (pre) await patch(`${P.sessions(S.cid)}/${s.id}`, {nameFixes: (s.nameFixes || []).filter(f => f.heard !== pre.heard)});
      toast(n ? 'Replaced.' : 'Nothing to replace.'); render();
    };
  });
}
async function editChange(id) {
  const c = S.changes.find(x => x.id === id);
  await modal(`<h2>Edit lore change</h2>
   <div class="grid2"><label class="f"><span>Entry</span><input id="en" value="${esc(c.entity)}" list="ents"><datalist id="ents">${S.ents.map(e => `<option value="${esc(e.name)}">`).join('')}</datalist></label>
   <label class="f"><span>Type</span><select id="ty">${Object.keys(TYPE1).map(t => `<option value="${t}"${t === c.type ? ' selected' : ''}>${TYPE1[t]}</option>`).join('')}</select></label>
   <label class="f"><span>Change</span><select id="k">${Object.entries(KIND_LABEL).map(([k, l]) => `<option value="${k}"${k === c.kind ? ' selected' : ''}>${l}</option>`).join('')}</select></label>
   <label class="f"><span>New value</span><input id="v" value="${esc(c.value)}" placeholder="dead, friendly, 5, Kestrel…"></label></div>
   <label class="f"><span>What to write in the codex</span><textarea id="tx" rows="3">${esc(c.text)}</textarea></label>
   <div class="row end"><button class="btn" data-x>Cancel</button><button class="btn" id="sv">Save</button><button class="btn pri" id="ap">Save and apply</button></div>`, (mm, close) => {
    const get = () => { const name = $('#en', mm).value.trim(), e = S.ents.find(x => norm(x.name) === norm(name)); return {entity: name, entityId: e?.id || null, type: $('#ty', mm).value, kind: $('#k', mm).value, value: $('#v', mm).value.trim(), text: $('#tx', mm).value.trim()}; };
    $('#sv', mm).onclick = async () => { const v = get(); close(true); await save(`${P.changes(S.cid)}/${id}`, {...c, ...v}); };
    $('#ap', mm).onclick = async () => { const v = get(); close(true); await applyChange(id, v); };
  });
}
async function playerDialog(id) {
  const p = id ? player(id) : {name: '', role: 'player', character: '', blurb: '', color: S.players.length % 8};
  await modal(`<h2>${id ? 'Edit player' : 'Add player'}</h2><div class="grid2"><label class="f"><span>Name</span><input id="n" value="${esc(p.name)}" required></label>
   <label class="f"><span>Role</span><select id="r"><option value="player">Player</option><option value="dm"${p.role === 'dm' ? ' selected' : ''}>DM</option><option value="guest"${p.role === 'guest' ? ' selected' : ''}>Guest</option></select></label>
   <label class="f"><span>Character</span><input id="c" value="${esc(p.character || '')}"></label><label class="f"><span>Character in a few words</span><input id="b" value="${esc(p.blurb || '')}" placeholder="dwarf fighter"></label></div>
   <div><span class="sm mu">Colour</span><div class="row" style="margin-top:6px">${PIG.map((c, i) => `<label class="chip"><input type="radio" name="col" value="${i}"${i === p.color ? ' checked' : ''} style="width:auto;min-height:0"><i class="dot" style="background:${c}"></i></label>`).join('')}</div></div>
   ${p.voice ? `<p class="sm">Voice learned from ${esc(p.voice.n)} session${p.voice.n === 1 ? '' : 's'}. <button class="btn small" id="fv">Forget voice</button></p>` : ''}
   <div class="row end">${id ? '<button class="btn ghost dg" id="rm">Remove</button>' : ''}<button class="btn" data-x>Cancel</button><button class="btn pri" id="ok">Save</button></div>`, (mm, close) => {
    $('#ok', mm).onclick = async () => {
      const name = $('#n', mm).value.trim(); if (!name) return $('#n', mm).focus();
      const pid = id || 'p-' + uid(), character = $('#c', mm).value.trim();
      const d = {...clone(p), id: pid, name, role: $('#r', mm).value, character, blurb: $('#b', mm).value.trim(), color: +($('input[name=col]:checked', mm)?.value || 0), created: p.created || Date.now()};
      close(true); await save(`${P.players(S.cid)}/${pid}`, d);
      if (character && d.role === 'player' && !findEntity(character, 'pc')) { const eid = 'e-' + uid(); await save(`${P.ents(S.cid)}/${eid}`, {id: eid, name: character, type: 'pc', status: 'alive', attitude: '', aliases: [], summary: `${d.blurb ? d.blurb[0].toUpperCase() + d.blurb.slice(1) + ', ' : ''}played by ${name}.`, notes: '', tags: [], history: [], created: Date.now(), updated: Date.now()}); }
    };
    $('#fv', mm) && ($('#fv', mm).onclick = async () => { close(true); await patch(`${P.players(S.cid)}/${id}`, {voice: null}); });
    $('#rm', mm) && ($('#rm', mm).onclick = async () => { close(true); if (await confirmBox('Remove player?', `${p.name} will be removed from the table. Their lines in old transcripts stay.`, 'Remove', true)) await del(`${P.players(S.cid)}/${id}`); });
  });
}
async function newEntry() {
  await modal(`<h2>New codex entry</h2><div class="grid2"><label class="f"><span>Name</span><input id="n" required></label><label class="f"><span>Type</span><select id="t">${Object.keys(TYPE1).map(t => `<option value="${t}"${t === 'npc' ? ' selected' : ''}>${TYPE1[t]}</option>`).join('')}</select></label></div>
   <label class="f"><span>Summary</span><textarea id="s" rows="3"></textarea></label><div class="row end"><button class="btn" data-x>Cancel</button><button class="btn pri" id="ok">Add</button></div>`, (mm, close) => {
    $('#ok', mm).onclick = async () => {
      const name = $('#n', mm).value.trim(); if (!name) return $('#n', mm).focus();
      const t = $('#t', mm).value, id = 'e-' + uid(); close(true);
      await save(`${P.ents(S.cid)}/${id}`, {id, name, type: t, status: statuses(t)[0], attitude: '', aliases: [], summary: $('#s', mm).value.trim(), notes: '', tags: [], history: [], created: Date.now(), updated: Date.now()});
      location.hash = 'entry-' + id;
    };
  });
}
async function importNotes() {
  if (!S.sample) return toast('Open this page inside Claude to import notes with Claude.');
  await modal(`<h2>Import your notes</h2><p class="sm mu">Pick Markdown or text files (an Obsidian vault's notes work well) or paste notes. Claude sorts them into codex entries; you check the list before anything is added.</p>
   <label class="btn" style="justify-content:center">Choose files<input type="file" id="f" multiple accept=".md,.txt,.markdown" hidden></label>
   <textarea id="p" rows="6" placeholder="Paste notes here"></textarea><p class="sm mu" id="st"></p><div id="res" class="list"></div>
   <div class="row end"><button class="btn" data-x>Close</button><button class="btn" id="go">Read with Claude</button><button class="btn pri" id="add" hidden>Add checked entries</button></div>`, (mm, close) => {
    let files = [], found = [];
    $('#f', mm).onchange = e => { files = [...e.target.files]; $('#st', mm).textContent = `${files.length} file${files.length === 1 ? '' : 's'} chosen.`; };
    $('#go', mm).onclick = async () => {
      const texts = [...await Promise.all(files.map(async f => `## FILE: ${f.name}\n${await f.text()}`)), $('#p', mm).value.trim()].filter(Boolean);
      if (!texts.length) return toast('Choose files or paste notes first.');
      const batches = []; let cur = '';
      for (const t of texts.map(t => t.slice(0, 60000))) { if (cur && cur.length + t.length > 60000) { batches.push(cur); cur = ''; } cur += t + '\n\n'; }
      if (cur) batches.push(cur);
      $('#go', mm).disabled = true; found = [];
      try {
        for (let i = 0; i < batches.length; i++) {
          $('#st', mm).textContent = `Claude is reading part ${i + 1} of ${batches.length}…`;
          const r = await S.sample.json(`Turn these tabletop campaign notes into codex entries.\nAlready in the codex: ${S.ents.map(e => e.name).join(', ') || 'nothing'}.\n\nNOTES\n${batches[i]}\nEND\n\nReply with only a JSON array: [{"name":"...","type":"pc|npc|location|faction|item|quest|creature|lore","status":"alive|dead|missing|captured|unknown|active|completed|failed|known|visited|owned|lost","attitude":"hostile|unfriendly|indifferent|friendly|helpful|allied or empty","aliases":["..."],"summary":"two or three sentences"}]. One entry per distinct person, place, faction, item, quest or piece of lore. Skip what is already in the codex.`, {modelTier: 'default'});
          (Array.isArray(r) ? r : []).forEach(x => x && x.name && !findEntity(x.name) && !found.some(f => norm(f.name) === norm(x.name)) && found.push(x));
        }
        $('#res', mm).innerHTML = found.map((x, i) => `<label class="row" style="flex-wrap:nowrap;align-items:flex-start;gap:10px"><input type="checkbox" checked data-i="${i}" style="width:auto;min-height:0;margin-top:5px"><span><b>${esc(x.name)}</b> <span class="tag">${esc(TYPE1[x.type] || x.type)}</span><br><span class="sm mu">${esc(x.summary)}</span></span></label>`).join('') || '<p class="mu">No new entries found.</p>';
        $('#st', mm).textContent = `${found.length} new entr${found.length === 1 ? 'y' : 'ies'} found.`; $('#add', mm).hidden = !found.length;
      } catch (e) { $('#st', mm).textContent = claudeErr(e); }
      $('#go', mm).disabled = false;
    };
    $('#add', mm).onclick = async () => {
      const pick = $$('input[data-i]:checked', mm).map(x => found[+x.dataset.i]); close(true);
      for (const x of pick) { const id = 'e-' + uid(), t = TYPE1[x.type] ? x.type : 'lore'; await save(`${P.ents(S.cid)}/${id}`, {id, name: String(x.name).slice(0, 120), type: t, status: statuses(t).includes(x.status) ? x.status : statuses(t)[0], attitude: ATT.includes(x.attitude) ? x.attitude : '', aliases: (Array.isArray(x.aliases) ? x.aliases : []).map(String).slice(0, 8), summary: String(x.summary || ''), notes: '', tags: [], history: [], created: Date.now(), updated: Date.now()}); }
      toast(`Added ${pick.length} entr${pick.length === 1 ? 'y' : 'ies'}.`);
    };
  });
}

/* ======================================================================= ask the archive */
async function ask(q) {
  if (!q.trim() || S.askBusy) return;
  S.ask.push({role: 'user', content: q.trim()});
  const ctl = new AbortController(); S.askBusy = {ctl, text: ''}; render(true);
  const recaps = S.sessions.filter(s => s.recap).sort((a, b) => a.no - b.no).map(s => `Session ${s.no} (${s.date})${s.title ? ` "${s.title}"` : ''}: ${s.recap.short || ''}`).join('\n');
  const rules = `You are the archivist of the tabletop campaign "${S.camp.name}". Answer the DM's questions from the campaign records only. Cite the session number (and time, when you have it) for facts. If the records don't say, say so plainly. Be concise.\n${rosterText()}\n\nSession summaries:\n${recaps || '(none yet)'}\n\nCodex (name | type | status | attitude):\n${codexBrief(q, 9000)}`;
  const tools = S.tools ? [
    {name: 'get_entry', description: 'Read one codex entry in full: summary, DM notes and its dated history. Input: the entry name.', inputSchema: {type: 'object', properties: {name: {type: 'string'}}, required: ['name']},
      execute: ({name}) => { const e = findEntity(String(name)); if (!e) throw new Error('No entry by that name'); return {name: e.name, type: e.type, status: e.status, attitude: e.attitude, level: e.level, holder: e.holder, aliases: e.aliases, summary: e.summary, notes: e.notes, relations: e.relations, history: (e.history || []).map(h => `S${h.no} ${hms(h.at)}: ${h.text}`).slice(-30)}; }},
    {name: 'search_transcripts', description: 'Search every session transcript for words or a name. Returns up to 25 matching lines with session number, time and speaker.', inputSchema: {type: 'object', properties: {query: {type: 'string'}}, required: ['query']},
      execute: async ({query}) => { const qn = norm(query), out = []; for (const s of [...S.sessions].sort((a, b) => b.no - a.no)) { const ls = await loadLines(s.id), m = spkMap(s); for (const l of ls) if (norm(l.t).includes(qn)) { out.push(`S${s.no} ${hms(l.s)} ${spk(m, l.k).label}: ${l.t.slice(0, 300)}`); if (out.length >= 25) return out; } } return out.length ? out : 'No matches'; }},
    {name: 'get_recap', description: 'Read the full recap, beats and open threads of one session. Input: the session number.', inputSchema: {type: 'object', properties: {number: {type: 'number'}}, required: ['number']},
      execute: ({number}) => { const s = S.sessions.find(x => +x.no === +number); if (!s) throw new Error('No such session'); return s.recap ? {title: s.title, recap: s.recap.text, beats: (s.recap.beats || []).map(b => `${b.at} ${b.text}`), threads: s.recap.threads} : 'That session has no recap yet.'; }},
  ] : undefined;
  try {
    // standing instructions lead as a user turn; failed replies are shown but never sent back
    const turns = [{role: 'user', content: rules}, ...S.ask.filter(t => !t.err && t.content).slice(-12)];
    const opts = {signal: ctl.signal, cache: false, onText: ({text}) => { if (S.askBusy) S.askBusy.text = text; const el = $('#askLive'); if (el) el.textContent = text; }};
    if (tools) opts.tools = tools;
    const {text} = await S.sample(turns, opts);
    S.ask.push({role: 'assistant', content: text});
  } catch (e) {
    if (e?.code === 'tools_unavailable') S.tools = false;
    if (e?.code !== 'cancelled') S.ask.push({role: 'assistant', content: (e?.text ? e.text + '\n\n' : '') + claudeErr(e), err: true});
    else if (e?.text) S.ask.push({role: 'assistant', content: e.text, err: true});
  }
  S.askBusy = null; render(); const box = $('#askQ'); box && box.focus();
}

/* ======================================================================= exports */
const loadZip = () => window.JSZip ? Promise.resolve(window.JSZip) : new Promise((ok, no) => { const sc = document.createElement('script'); sc.src = 'https://cdnjs.cloudflare.com/ajax/libs/jszip/3.10.1/jszip.min.js'; sc.onload = () => ok(window.JSZip); sc.onerror = no; document.head.appendChild(sc); });
const fileSafe = s => String(s || 'Untitled').replace(/[\\/:*?"<>|#^[\]]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 90);
async function offer(filename, data, type) {
  if (!S.dl) { if (typeof data === 'string') return copy(data, 'Copied to the clipboard (downloads are not available here).'); return toast('Downloads are not available in this view.'); }
  try { await S.dl.save({filename, data: data instanceof Blob ? data : new Blob([data], {type})}); } catch (e) { if (e?.code !== 'cancelled' && e?.code !== 'declined') toast('The download did not go through.'); }
}
const sessName = s => `Session ${s.no}${s.title ? ' - ' + fileSafe(s.title) : ''}`;
function recapMd(s, forPlayers) {
  const r = s.recap || {}, m = spkMap(s);
  let md = forPlayers ? `**${S.camp.name}: Session ${s.no}${s.title ? `, ${s.title}` : ''}**\n\n` : `---\nsession: ${s.no}\ndate: ${s.date}\nduration: "${dur(s.duration)}"\nplayers: [${Object.values(m).filter(x => !x.ignore).map(x => JSON.stringify(x.name)).join(', ')}]\n---\n# ${sessName(s)}\n\n`;
  if (r.short) md += `> **Previously…** ${r.short}\n\n`;
  if (r.text) md += r.text.trim() + '\n\n';
  if (forPlayers) { if (r.awards?.length) md += `**Awards**\n${r.awards.map(a => `- **${a.award}**: ${a.to}. ${a.why}`).join('\n')}\n`; return md; }
  if (r.beats?.length) md += `## What happened\n${r.beats.map(b => `- \`${hms(secs(b.at))}\` ${b.text}`).join('\n')}\n\n`;
  if (r.highlights?.length) md += `## Highlights\n${r.highlights.map(h => `> “${h.text}” (${h.speaker}, ${hms(secs(h.at))})`).join('\n\n')}\n\n`;
  if (r.awards?.length) md += `## Awards\n${r.awards.map(a => `- **${a.award}**: ${a.to}. ${a.why}`).join('\n')}\n\n`;
  if (r.threads?.length) md += `## Open threads\n${r.threads.map(t => `- ${t}`).join('\n')}\n\n`;
  if (r.prep?.length) md += `## For next session\n${r.prep.map(t => `- ${t}`).join('\n')}\n\n`;
  const ch = S.changes.filter(c => c.sid === s.id && c.state === 'applied');
  if (ch.length) md += `## Lore changes\n${ch.map(c => `- [[${fileSafe(ent(c.entityId)?.name || c.entity)}]]: ${describe(c)}. ${c.text}`).join('\n')}\n\n`;
  return md;
}
async function exportObsidian() {
  let JSZip; try { JSZip = await loadZip(); } catch { return toast('Could not load the zip library.'); }
  toast('Building your vault…');
  const z = new JSZip(), root = fileSafe(S.camp.name);
  for (const s of S.sessions) {
    z.file(`${root}/Sessions/${sessName(s)}.md`, recapMd(s));
    const lines = await loadLines(s.id), m = spkMap(s);
    z.file(`${root}/Transcripts/${sessName(s)} (transcript).md`, `# ${sessName(s)}: transcript\n\n` + lines.filter(l => !spk(m, l.k).ignore).map(l => `**[${hms(l.s)}] ${spk(m, l.k).label}:** ${l.t}`).join('\n\n'));
  }
  for (const e of S.ents) {
    const hist = [...(e.history || [])].sort((a, b) => (a.no || 0) - (b.no || 0) || (a.at || 0) - (b.at || 0));
    const fm = `---\ntype: ${e.type}\nstatus: ${e.status || ''}\n${e.attitude ? `attitude: ${e.attitude}\n` : ''}${e.level ? `level: ${e.level}\n` : ''}${e.holder ? `holder: ${JSON.stringify(e.holder)}\n` : ''}aliases: [${(e.aliases || []).map(a => JSON.stringify(a)).join(', ')}]\ntags: [${['codex', e.type, ...(e.tags || [])].map(t => JSON.stringify(t)).join(', ')}]\n---\n`;
    const body = `# ${e.name}\n\n${e.summary || ''}\n\n${(e.relations || []).length ? `**Relationships:** ${e.relations.join(' · ')}\n\n` : ''}${e.notes ? `> [!secret] DM notes\n> ${e.notes.replace(/\n/g, '\n> ')}\n\n` : ''}${hist.length ? `## History\n${hist.map(h => { const s = sess(h.sid); return `- ${s ? `[[${sessName(s)}]]` : `Session ${h.no}`} \`${hms(h.at)}\`: ${h.text}${h.quote ? `\n  > “${h.quote}”` : ''}`; }).join('\n')}\n` : ''}`;
    z.file(`${root}/Codex/${TYPES[e.type] || 'Lore'}/${fileSafe(e.name)}.md`, fm + body);
  }
  z.file(`${root}/${root}.md`, `# ${S.camp.name}\n\n## Sessions\n${[...S.sessions].sort((a, b) => a.no - b.no).map(s => `- [[${sessName(s)}]] (${s.date})`).join('\n')}\n\n## Codex\n${Object.entries(TYPES).map(([t, l]) => { const es = S.ents.filter(e => e.type === t); return es.length ? `### ${l}\n${es.map(e => `- [[${fileSafe(e.name)}]]${e.status && !['alive', 'known', 'active', 'owned'].includes(e.status) ? ` (${e.status})` : ''}`).join('\n')}` : ''; }).filter(Boolean).join('\n\n')}\n`);
  await offer(`${root}.zip`, await z.generateAsync({type: 'blob'}), 'application/zip');
}
async function backupJson() {
  toast('Gathering everything…');
  const sessions = [];
  for (const s of S.sessions) sessions.push({...s, lines: await loadLines(s.id)});
  const out = {format: 'session-scribe-backup/1', exported: new Date().toISOString(), campaign: S.camp, players: S.players, entities: S.ents, changes: S.changes, sessions};
  await offer(`${fileSafe(S.camp.name)} backup ${today()}.json`, JSON.stringify(out), 'application/json');
}
async function restore(file) {
  let b; try { b = JSON.parse(await file.text()); } catch { return toast('That file is not a backup.'); }
  if (b?.format !== 'session-scribe-backup/1') return toast('That file is not a Session Scribe backup.');
  if (!await confirmBox('Restore backup?', `This creates a new campaign "${b.campaign?.name} (restored)" with ${b.sessions?.length || 0} sessions and ${b.entities?.length || 0} codex entries. Your current campaigns are not touched.`, 'Restore')) return;
  const cid = 'c-' + uid(); toast('Restoring… keep this page open.', 60000);
  await save(P.camp(cid), {...b.campaign, id: cid, name: `${b.campaign?.name || 'Campaign'} (restored)`, created: Date.now()});
  const prevCid = S.cid; S.cid = cid;
  for (const p of b.players || []) await save(`${P.players(cid)}/${p.id}`, p);
  for (const e of b.entities || []) await save(`${P.ents(cid)}/${e.id}`, e);
  for (const c of b.changes || []) await save(`${P.changes(cid)}/${c.id}`, c);
  for (const s of b.sessions || []) { const {lines, ...doc} = s; const ch = linesToChunks(lines || []); for (let i = 0; i < ch.length; i++) await save(`${P.chunks(cid, s.id)}/${String(i).padStart(3, '0')}`, {i, lines: ch[i]}); await save(`${P.sessions(cid)}/${s.id}`, {...doc, chunks: ch.length}); }
  S.cid = prevCid; openCamp(cid); toast('Restored.');
}
async function deleteSession(sid) {
  const s = sess(sid);
  if (!await confirmBox('Delete this session?', `Session ${s.no}, its transcript and its unapplied lore changes will be deleted. Lore already applied to the codex stays.`, 'Delete', true)) return;
  location.hash = 'chronicle';
  const snap = await C(P.chunks(S.cid, sid)).get();
  for (const d of snap.docs) await del(`${P.chunks(S.cid, sid)}/${d.id}`);
  for (const c of S.changes.filter(c => c.sid === sid && c.state !== 'applied')) await del(`${P.changes(S.cid)}/${c.id}`);
  await del(`${P.sessions(S.cid)}/${sid}`); S.chunks.delete(sid);
}
async function deleteCampaign() {
  const name = S.camp.name;
  const ok = await modal(`<h2>Delete “${esc(name)}”?</h2><p>Every session, transcript, codex entry and lore change of this campaign will be deleted. Export a backup first if you might want it back.</p><label class="f"><span>Type the campaign name to confirm</span><input id="n"></label><div class="row end"><button class="btn" data-x>Cancel</button><button class="btn seal" id="ok">Delete everything</button></div>`,
    (mm, close) => $('#ok', mm).onclick = () => $('#n', mm).value.trim() === name ? close(true) : toast('The name does not match.'));
  if (!ok) return;
  const cid = S.cid; toast('Deleting… keep this page open.', 60000);
  for (const s of S.sessions) { const snap = await C(P.chunks(cid, s.id)).get(); for (const d of snap.docs) await del(`${P.chunks(cid, s.id)}/${d.id}`); await del(`${P.sessions(cid)}/${s.id}`); }
  for (const k of ['players', 'ents', 'changes']) for (const x of S[k]) await del(`${P[k](cid)}/${x.id}`);
  await del(P.camp(cid)); S.cid = null; S.camp = null; lset('scribe.cid', ''); location.hash = 'chronicle'; toast('Campaign deleted.');
}

/* ======================================================================= events */
document.addEventListener('click', async e => {
  const t = e.target.closest('button,[data-a],[data-stab],[data-spk],[data-ct],[data-q],.chip,[data-scrub]');
  if (!t) return;
  const d = t.dataset;
  if (t.matches('[data-scrub]')) { const r = t.getBoundingClientRect(), s = sess(S.arg); return jumpTo((e.clientX - r.left) / r.width * (s?.duration || 0)); }
  if (d.stab) { S.stab = d.stab; return render(true); }
  if (d.spk !== undefined && t.closest('#view')) { S.tf.spk = d.spk; return fillTranscript().then(() => $$('[data-spk]').forEach(c => c.classList.toggle('on', c.dataset.spk === S.tf.spk))); }
  if (d.ct) { S.cf.type = d.ct; return render(true); }
  if (d.q) return ask(d.q);
  if (d.jump !== undefined) return jumpTo(+d.jump);
  if (d.go) { const sid = d.go; S.stab = 'transcript'; S.tf = {q: '', spk: ''}; S.pendingJump = +d.t; if (S.view === 'session' && S.arg === sid) return render(true); location.hash = 'session-' + sid; return; }
  if (d.line) return lineSpeaker(+d.line);
  if (d.apply) { t.disabled = true; return applyChange(d.apply); }
  if (d.reject) { const c = S.changes.find(x => x.id === d.reject); return save(`${P.changes(S.cid)}/${c.id}`, {...c, state: 'rejected'}); }
  if (d.restore) { const c = S.changes.find(x => x.id === d.restore); return save(`${P.changes(S.cid)}/${c.id}`, {...c, state: 'pending'}); }
  if (d.undo) { t.disabled = true; return undoChange(d.undo); }
  if (d.edit) return editChange(d.edit);
  if (d.fix !== undefined) return replaceDialog(sess(S.arg).nameFixes[+d.fix]);
  if (d.editp) return playerDialog(d.editp);
  if (d.bulk) {
    const [mode, sid] = d.bulk.split(':'), list = pending().filter(c => (!sid || c.sid === sid) && (mode === 'all' || c.callout));
    if (!list.length) return toast('Nothing to apply.');
    t.disabled = true; for (const c of list) await applyChange(c.id); return toast(`Applied ${list.length} change${list.length === 1 ? '' : 's'}.`);
  }
  switch (d.a) {
    case 'import': return importDialog();
    case 'who': return whoIsWho(S.arg);
    case 'analyze': return analyze(S.arg);
    case 'stop': return S.job?.ctl.abort();
    case 'copyRecap': return copy(recapMd(sess(S.arg), true), 'Recap copied: paste it into Discord or your group chat.');
    case 'delSession': return deleteSession(S.arg);
    case 'replace': return replaceDialog();
    case 'newEntry': return newEntry();
    case 'importNotes': return importNotes();
    case 'addPlayer': return playerDialog();
    case 'copyPrompt': return copy(`Use the session-scribe skill to transcribe my session recording: PASTE-LINK-HERE\nSession Scribe campaign id: ${S.cid}`, 'Prompt copied. Paste it into Claude Code with your link.');
    case 'obsidian': return exportObsidian();
    case 'backup': return backupJson();
    case 'voices': { const v = {model: S.players.find(p => p.voice)?.voice.model, voices: S.players.filter(p => p.voice?.embedding).map(p => ({name: p.name, playerId: p.id, character: p.character || '', embedding: p.voice.embedding}))}; return offer('voices.json', JSON.stringify(v), 'application/json'); }
    case 'delCamp': return deleteCampaign();
    case 'clearAsk': S.ask = []; return render(true);
    case 'stopAsk': return S.askBusy?.ctl.abort();
    case 'delEntry': { const id = $('#entryForm').dataset.id, en = ent(id); if (await confirmBox('Delete entry?', `${en.name} and its history will be removed from the codex.`, 'Delete', true)) { await del(`${P.ents(S.cid)}/${id}`); location.hash = 'codex'; } return; }
    case 'mergeEntry': return mergeEntry($('#entryForm').dataset.id);
    case 'sumEntry': return summarizeEntry($('#entryForm').dataset.id, t);
  }
});
async function mergeEntry(id) {
  const a = ent(id);
  await modal(`<h2>Merge “${esc(a.name)}” into…</h2><p class="sm mu">Use this when the same person or place got two entries. History, aliases and notes move to the one you pick.</p><select id="to">${S.ents.filter(e => e.id !== id).map(e => `<option value="${esc(e.id)}">${esc(e.name)} (${esc(TYPE1[e.type])})</option>`).join('')}</select><div class="row end"><button class="btn" data-x>Cancel</button><button class="btn pri" id="ok">Merge</button></div>`, (mm, close) => {
    $('#ok', mm).onclick = async () => {
      const b = clone(ent($('#to', mm).value)); close(true);
      b.aliases = [...new Set([...(b.aliases || []), a.name, ...(a.aliases || [])])].filter(x => norm(x) !== norm(b.name));
      b.history = [...(b.history || []), ...(a.history || [])]; b.notes = [b.notes, a.notes].filter(Boolean).join('\n\n'); b.summary = b.summary || a.summary; b.updated = Date.now();
      await save(`${P.ents(S.cid)}/${b.id}`, b);
      for (const c of S.changes.filter(c => c.entityId === a.id)) await save(`${P.changes(S.cid)}/${c.id}`, {...c, entityId: b.id});
      await del(`${P.ents(S.cid)}/${a.id}`); location.hash = 'entry-' + b.id;
    };
  });
}
async function summarizeEntry(id, btn) {
  const e = ent(id); btn.disabled = true; btn.textContent = 'Claude is writing…';
  try {
    const r = await S.sample(`Write a codex summary for this ${TYPE1[e.type]} from a tabletop campaign: two to four sentences, present tense, the current state first (status, attitude toward the party, who holds it), then who or what it is. Plain text only.\n\nName: ${e.name}\nCurrent summary: ${e.summary || '(none)'}\nStatus: ${e.status || '-'}; attitude: ${e.attitude || '-'}${e.holder ? `; held by ${e.holder}` : ''}\nHistory:\n${(e.history || []).map(h => `- Session ${h.no}: ${h.text}`).join('\n') || '(none)'}`, {modelTier: 'quick'});
    await patch(`${P.ents(S.cid)}/${id}`, {summary: r.text.trim(), updated: Date.now()});
  } catch (err) { toast(claudeErr(err)); }
  btn.disabled = false; btn.textContent = 'Rewrite summary with Claude';
}
document.addEventListener('submit', async e => {
  e.preventDefault();
  const f = e.target, fd = new FormData(f), str = k => String(fd.get(k) ?? '').trim();
  if (f.id === 'newCamp') {
    const cid = 'c-' + uid(), name = str('name'), dmName = str('dm');
    if (!name || !dmName) return;
    f.querySelector('button.pri').disabled = true; S.creating = true;
    if (!await save(P.camp(cid), {id: cid, name, system: str('system'), tone: '', created: Date.now()})) { f.querySelector('button.pri').disabled = false; return; }
    const pid = 'p-' + uid(); await save(`${P.players(cid)}/${pid}`, {id: pid, name: dmName, role: 'dm', character: '', color: 0, created: Date.now()});
    const pn = fd.getAll('pn'), pc = fd.getAll('pc');
    for (let i = 0; i < pn.length; i++) {
      const n = String(pn[i]).trim(), ch = String(pc[i] || '').trim(); if (!n) continue;
      const id = 'p-' + uid(); await save(`${P.players(cid)}/${id}`, {id, name: n, role: 'player', character: ch, color: (i + 1) % 8, created: Date.now() + i});
      if (ch) { const eid = 'e-' + uid(); await save(`${P.ents(cid)}/${eid}`, {id: eid, name: ch, type: 'pc', status: 'alive', attitude: '', aliases: [], summary: `Played by ${n}.`, notes: '', tags: [], history: [], created: Date.now(), updated: Date.now()}); }
    }
    S.creating = false; S.dirty = false;
    if (!S.camps.some(c => c.id === cid)) S.camps = [...S.camps, {id: cid, name, system: str('system'), tone: ''}];
    if (S.cid !== cid) openCamp(cid);
    if (location.hash !== '#chronicle') location.hash = 'chronicle'; else render(true);
    return;
  }
  if (f.id === 'campForm') {
    const d = {name: str('name') || S.camp.name, system: str('system'), tone: str('tone'), depth: str('depth')};
    S.dirty = false; S.camp = {...S.camp, ...d}; upsert('camps', S.camp);
    await patch(P.camp(S.cid), d); render(); return toast('Saved.');
  }
  if (f.id === 'askForm') { const q = str('q'); S.askDraft = ''; return ask(q); }
  if (f.id === 'entryForm') {
    const id = f.dataset.id, e0 = ent(id); if (!e0) return;
    const d = {...clone(e0), name: str('name') || e0.name, type: str('type'), status: str('status'), summary: str('summary'), notes: str('notes'),
      aliases: str('aliases').split(',').map(x => x.trim()).filter(Boolean), updated: Date.now()};
    if (fd.has('attitude')) d.attitude = str('attitude');
    if (fd.has('level')) d.level = +str('level') || null;
    if (fd.has('holder')) d.holder = str('holder');
    if (!statuses(d.type).includes(d.status) && d.type !== e0.type) d.status = statuses(d.type)[0];
    S.dirty = false; upsert('ents', d);
    if (await save(`${P.ents(S.cid)}/${id}`, d)) toast('Saved.');
    return render();
  }
});
document.addEventListener('input', e => {
  const t = e.target;
  if (!t.closest('#view')) return;
  if (t.id === 'tq') { S.tf.q = t.value; clearTimeout(S.tqT); S.tqT = setTimeout(fillTranscript, 200); return; }
  if (t.id === 'cq') { S.cf.q = t.value; clearTimeout(S.cqT); S.cqT = setTimeout(() => render(true), 250); return; }
  if (t.id === 'askQ') { S.askDraft = t.value; return; }
  if (t.matches('input,textarea,select')) S.dirty = true; // an unsaved edit: snapshots wait until it is saved or left
});
document.addEventListener('change', async e => {
  const t = e.target;
  if (t.id === 'camp') {
    if (!t.value) return;
    if (t.value === '+') { S.creating = true; S.cid = null; S.camp = null; S.unsub.forEach(u => u()); S.unsub = []; if (location.hash !== '#chronicle') location.hash = 'chronicle'; return render(true); }
    S.creating = false; openCamp(t.value); if (location.hash !== '#chronicle') location.hash = 'chronicle'; return;
  }
  if (t.id === 'sTitle') {
    const s = sess(S.arg), v = t.value.trim();
    S.dirty = false;
    if (s && v !== (s.title || '')) { upsert('sessions', {...s, title: v}); await patch(`${P.sessions(S.cid)}/${s.id}`, {title: v}); }
    if (deferred) render();
    return;
  }
  if (t.id === 'restore' && t.files[0]) return restore(t.files[0]);
});
document.addEventListener('click', e => { if (e.target.id === 'addP') { const box = $('#prow'); box.insertAdjacentHTML('beforeend', prow()); box.lastElementChild.querySelector('input').focus(); } });
document.addEventListener('keydown', e => { if (e.key === 'Enter' && e.target.id === 'sTitle') e.target.blur(); });

boot();
}
