#!/usr/bin/env node
/* Desktop test harness for Archive Player: serves the web UI, emulates the Android bridge with Node fs
 * and simulates the audio engine (positions advance in real time; no sound).
 * Usage: node tools/dev-server.js /path/to/music [port]
 * Then open http://localhost:8765/assets/www/index.html
 */
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(process.argv[2] || '.');
const PORT = +(process.argv[3] || 8765);
const WWW = path.join(__dirname, '..', 'app', 'src', 'main', 'assets', 'www');
const BACKUP = path.join(require('os').tmpdir(), 'tagforge-undo');
const FIXTURES = process.env.FIXTURES || '';
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg' };

const ss = (b, o) => ((b[o] & 0x7f) << 21) | ((b[o + 1] & 0x7f) << 14) | ((b[o + 2] & 0x7f) << 7) | (b[o + 3] & 0x7f);
function tagSize(fd, len) {
  const h = Buffer.alloc(10);
  if (len < 10) return 0;
  fs.readSync(fd, h, 0, 10, 0);
  if (h.toString('latin1', 0, 3) !== 'ID3') return 0;
  let n = 10 + ss(h, 6) + ((h[3] === 4 && (h[5] & 0x10)) ? 10 : 0);
  return Math.min(n, len);
}
function hasV1(fd, len) {
  if (len < 128) return false;
  const b = Buffer.alloc(3);
  fs.readSync(fd, b, 0, 3, len - 128);
  return b.toString('latin1') === 'TAG';
}
const validId = (b, p) => { for (let i = 0; i < 4; i++) { const c = b[p + i]; if (!((c >= 65 && c <= 90) || (c >= 48 && c <= 57))) return false; } return true; };
function frameSize4(b, pos, end) {
  const s1 = ss(b, pos + 4), s2 = b.readUInt32BE(pos + 4);
  if (s1 === s2) return s1;
  if ((b[pos + 4] | b[pos + 5] | b[pos + 6] | b[pos + 7]) & 0x80) return s2;
  const ok = p => p === end || (p < end && b[p] === 0) || (p + 10 <= end && validId(b, p));
  if (ok(pos + 10 + s1)) return s1;
  if (ok(pos + 10 + s2)) return s2;
  return s1;
}
// strip APIC frames (v2.3/v2.4 without tag-level unsync); mirrors the Kotlin implementation
function stripArt(tag) {
  const ver = tag[3], flags = tag[5];
  if ((ver !== 3 && ver !== 4) || (flags & 0x80)) return { tag, art: -1, stripped: false };
  let pos = 10;
  const end = tag.length;
  if (flags & 0x40) pos += ver === 3 ? 4 + tag.readUInt32BE(10) : ss(tag, 10);
  const parts = [tag.subarray(10, Math.min(pos, end))];
  let art = 0;
  while (pos + 10 <= end && tag[pos] !== 0 && validId(tag, pos)) {
    const fsz = ver === 4 ? frameSize4(tag, pos, end) : tag.readUInt32BE(pos + 4);
    const fend = Math.min(end, pos + 10 + fsz);
    if (tag.toString('latin1', pos, pos + 4) === 'APIC') art++;
    else parts.push(tag.subarray(pos, fend));
    pos = fend;
  }
  const body = Buffer.concat(parts);
  const head = Buffer.from(tag.subarray(0, 10));
  head[5] = flags & ~0x10;
  const n = body.length;
  head[6] = (n >> 21) & 0x7f; head[7] = (n >> 14) & 0x7f; head[8] = (n >> 7) & 0x7f; head[9] = n & 0x7f;
  return { tag: Buffer.concat([head, body]), art, stripped: true };
}
function tagResponse(p, withArt) {
  try {
    const st = fs.statSync(p);
    const fd = fs.openSync(p, 'r');
    const len = st.size;
    const old = tagSize(fd, len);
    let tag = Buffer.alloc(old);
    if (old) fs.readSync(fd, tag, 0, old, 0);
    let art = 0, stripped = false;
    if (!withArt && old > 2048) { const r = stripArt(tag); tag = r.tag; art = r.art; stripped = r.stripped; }
    const v1 = hasV1(fd, len);
    const headLen = Math.max(0, Math.min(16384, len - old - (v1 ? 128 : 0)));
    const head = Buffer.alloc(headLen);
    if (headLen) fs.readSync(fd, head, 0, headLen, old);
    const v1b = Buffer.alloc(v1 ? 128 : 0);
    if (v1) fs.readSync(fd, v1b, 0, 128, len - 128);
    fs.closeSync(fd);
    const meta = Buffer.from(JSON.stringify({ size: len, mtime: Math.floor(st.mtimeMs), oldTag: old, tagLen: tag.length, headLen, v1Len: v1b.length, artCount: Math.max(0, art), stripped }));
    const l = Buffer.alloc(4); l.writeUInt32BE(meta.length);
    return Buffer.concat([l, meta, tag, head, v1b]);
  } catch (e) {
    const meta = Buffer.from(JSON.stringify({ error: e.message }));
    const l = Buffer.alloc(4); l.writeUInt32BE(meta.length);
    return Buffer.concat([l, meta]);
  }
}

function writeTag(p, tag, v1mode, v1, backupFile) {
  const st = fs.statSync(p);
  const len = st.size;
  const fd = fs.openSync(p, 'r');
  const old = tagSize(fd, len);
  const v1present = hasV1(fd, len);
  const oldTag = Buffer.alloc(old); if (old) fs.readSync(fd, oldTag, 0, old, 0);
  const oldV1 = Buffer.alloc(v1present ? 128 : 0); if (v1present) fs.readSync(fd, oldV1, 0, 128, len - 128);
  fs.closeSync(fd);
  if (backupFile) {
    fs.mkdirSync(path.dirname(backupFile), { recursive: true });
    const hd = Buffer.alloc(9); hd.write('TFB1', 0, 'latin1'); hd.writeUInt32BE(old, 4); hd[8] = v1present ? 1 : 0;
    fs.writeFileSync(backupFile, Buffer.concat([hd, oldTag, oldV1]));
  }
  let newV1 = v1present ? oldV1 : null;
  if (v1mode === 'strip') newV1 = null;
  if (v1mode === 'write') newV1 = v1 && v1.length === 128 ? v1 : null;
  if (tag.length === old && !!newV1 === v1present) {
    const w = fs.openSync(p, 'r+');
    if (tag.length) fs.writeSync(w, tag, 0, tag.length, 0);
    if (newV1) fs.writeSync(w, newV1, 0, 128, len - 128);
    fs.closeSync(w);
  } else {
    const tmp = path.join(path.dirname(p), '.' + path.basename(p) + '.tftmp');
    const r = fs.openSync(p, 'r'), w = fs.openSync(tmp, 'w');
    fs.writeSync(w, tag);
    const end = len - (v1present ? 128 : 0);
    const buf = Buffer.alloc(1 << 20);
    for (let o = old; o < end;) { const n = fs.readSync(r, buf, 0, Math.min(buf.length, end - o), o); if (!n) break; fs.writeSync(w, buf, 0, n); o += n; }
    if (newV1) fs.writeSync(w, newV1);
    fs.closeSync(r); fs.closeSync(w);
    fs.renameSync(tmp, p);
  }
  const s2 = fs.statSync(p);
  return { size: s2.size, mtime: Math.floor(s2.mtimeMs), backup: backupFile || '' };
}

let bseq = 0;
// ---- simulated engine ----
const E = { q: [], idx: 0, playing: false, base: 0, at: 0, repeat: 0, sleepMode: '', loopA: -1, loopB: -1, hist: [] };
const epos = () => E.playing ? E.base + (Date.now() - E.at) : E.base;
function eadvance() {
  while (E.q.length) {
    const it = E.q[E.idx]; const d = (it && it.dur) || 180000;
    if (epos() < d) break;
    E.hist.push({ id: it.id, t: Date.now() });
    if (E.repeat === 2) { E.base = 0; E.at = Date.now(); continue; }
    if (E.idx + 1 < E.q.length) { E.idx++; E.base = 0; E.at = Date.now(); }
    else if (E.repeat === 1) { E.idx = 0; E.base = 0; E.at = Date.now(); }
    else { E.playing = false; E.base = d; break; }
  }
}
function estate() {
  eadvance();
  const it = E.q[E.idx];
  return { playing: E.playing, want: E.playing, ps: E.q.length ? 3 : 1, idx: E.q.length ? E.idx : -1, count: E.q.length, id: it ? it.id : '', pos: Math.round(epos()), dur: it ? (it.dur || 180000) : 0, repeat: E.repeat, sleepMode: E.sleepMode, sleepLeft: 0, loopA: E.loopA, loopB: E.loopB, err: '' };
}
function player(a) {
  eadvance();
  const setPos = ms => { E.base = ms; E.at = Date.now(); };
  switch (a.cmd) {
    case 'setQueue': E.q = a.items; E.idx = a.index || 0; setPos(a.pos || 0); E.playing = a.play !== false; break;
    case 'insert': E.q.splice(a.at, 0, ...a.items); break;
    case 'replace': a.items.forEach(x => { if (E.q[x.index] && E.q[x.index].id === x.was) E.q[x.index] = x.item; }); break;
    case 'replaceAfter': E.q = E.q.slice(0, E.idx + 1).concat(a.items); break;
    case 'remove': E.q.splice(a.index, 1); if (a.index < E.idx) E.idx--; break;
    case 'move': { const [x] = E.q.splice(a.from, 1); E.q.splice(a.to, 0, x); break; }
    case 'clear': E.q = []; E.idx = 0; E.playing = false; break;
    case 'play': E.base = epos(); E.at = Date.now(); E.playing = true; break;
    case 'pause': E.base = epos(); E.playing = false; break;
    case 'toggle': E.base = epos(); E.at = Date.now(); E.playing = !E.playing; break;
    case 'seek': setPos(a.ms); break;
    case 'skipTo': E.idx = a.index; setPos(0); E.playing = true; break;
    case 'next': if (E.idx + 1 < E.q.length) { E.idx++; setPos(0); } break;
    case 'prev': if (epos() > 3000 || E.idx === 0) setPos(0); else { E.idx--; setPos(0); } break;
    case 'repeat': E.repeat = a.mode; break;
    case 'sleep': E.sleepMode = a.mode; break;
    case 'loop': E.loopA = a.a; E.loopB = a.b; break;
    case 'queue': return E.q.map(x => x.id);
    case 'history': { const h = E.hist; E.hist = []; return h; }
  }
  return estate();
}
let pendingBack = null, lastTF = null;
const methods = {
  hasAccess: () => true,
  requestAccess: () => true,
  roots: () => [{ name: 'Test music', path: ROOT }],
  listDir: ({ path: d }) => {
    const ents = fs.readdirSync(d, { withFileTypes: true });
    return { dirs: ents.filter(e => e.isDirectory()).map(e => e.name), mp3: ents.filter(e => e.isFile() && /\.(mp3|flac|m4a|ogg|opus|wav)$/i.test(e.name)).length };
  },
  scan: ({ path: d, skipHidden }) => {
    const out = [];
    const walk = x => {
      for (const e of fs.readdirSync(x, { withFileTypes: true })) {
        if (skipHidden && e.name[0] === '.') continue;
        const f = path.join(x, e.name);
        if (e.isDirectory()) walk(f);
        else if (/\.(mp3|flac|m4a|ogg|opus|wav|m3u8?)$/i.test(e.name)) { const s = fs.statSync(f); out.push([f, s.size, Math.floor(s.mtimeMs)]); }
      }
    };
    walk(d);
    return out;
  },
  exists: ({ paths }) => paths.map(p => fs.existsSync(p)),
  writeTag: ({ path: p, tag, v1mode, v1, batch }) => writeTag(p, Buffer.from(tag, 'base64'), v1mode, v1 ? Buffer.from(v1, 'base64') : null, batch ? path.join(BACKUP, batch, (++bseq) + '.bin') : null),
  restoreTag: ({ path: p, backup }) => {
    const b = fs.readFileSync(backup);
    const n = b.readUInt32BE(4), hv = b[8] === 1;
    return writeTag(p, b.subarray(9, 9 + n), hv ? 'write' : 'strip', hv ? b.subarray(9 + n, 9 + n + 128) : null, null);
  },
  move: ({ from, to, copy, overwrite }) => {
    if (!fs.existsSync(from)) throw new Error('Source missing');
    const caseOnly = from.toLowerCase() === to.toLowerCase();
    if (fs.existsSync(to) && !overwrite && !caseOnly) throw new Error('Target exists');
    fs.mkdirSync(path.dirname(to), { recursive: true });
    if (copy) fs.copyFileSync(from, to); else fs.renameSync(from, to);
    const s = fs.statSync(to);
    return { size: s.size, mtime: Math.floor(s.mtimeMs) };
  },
  delete: ({ path: p }) => { fs.unlinkSync(p); return true; },
  rmdirIfEmpty: ({ path: d, stopAt }) => {
    let cur = d, n = 0;
    while (cur && cur !== stopAt && cur.startsWith(stopAt) && fs.existsSync(cur) && fs.readdirSync(cur).length === 0) { fs.rmdirSync(cur); n++; cur = path.dirname(cur); }
    return n;
  },
  mkdirs: ({ path: d }) => { fs.mkdirSync(d, { recursive: true }); return true; },
  writeFile: ({ path: p, b64 }) => { fs.writeFileSync(p, Buffer.from(b64, 'base64')); return true; },
  openUrl: ({ url }) => { console.log('[openUrl]', url); return true; },
  purgeBackups: () => true,
  player,
  openTagForge: a => { lastTF = a.paths; console.log('OPEN_TF', JSON.stringify(a.paths)); return 'ok'; },
  takeHandback: () => { const o = pendingBack; pendingBack = null; return o; },
  _setHandback: a => { pendingBack = a; return true; },
  _queue: () => E.q.map(x => x.id + ' | ' + x.title),
  readText: ({ path: p }) => fs.readFileSync(p, 'utf8'),
  writeText: ({ path: p, text }) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); return true; },
  output: () => ({ name: 'Test speaker', kind: 'Speaker' }),
  http: async ({ url, binary }) => {
    if (FIXTURES) {
      const key = url.replace(/[^a-z0-9]+/gi, '_').slice(0, 180);
      const fx = fs.readdirSync(FIXTURES).find(f => key.includes(f.replace(/\.(json|jpg)$/, '')));
      if (fx) { const b = fs.readFileSync(path.join(FIXTURES, fx)); return binary ? { status: 200, type: 'image/jpeg', b64: b.toString('base64') } : { status: 200, body: b.toString('utf8') }; }
      return { status: 404, body: '{}' };
    }
    const r = await fetch(url, { headers: { 'User-Agent': 'TagForge/1.0 (dev)' } });
    if (binary) return { status: r.status, type: r.headers.get('content-type'), b64: Buffer.from(await r.arrayBuffer()).toString('base64') };
    return { status: r.status, body: await r.text() };
  }
};

http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  try {
    if (u.pathname === '/fs/tag') { const b = tagResponse(u.searchParams.get('p'), u.searchParams.get('art') === '1'); res.writeHead(200, { 'content-type': 'application/octet-stream' }); return res.end(b); }
    if (u.pathname === '/fs/meta') {
      const p = u.searchParams.get('p'); const st = fs.statSync(p);
      let tags = {};
      try { const o = JSON.parse(require('child_process').execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration,bit_rate:format_tags:stream=sample_rate', '-of', 'json', p]).toString()); const t = {}; for (const k in (o.format.tags || {})) t[k.toLowerCase()] = o.format.tags[k]; tags = { title: t.title, artist: t.artist, album: t.album, albumartist: t.album_artist, track: t.track, disc: t.disc, year: t.date, genre: t.genre, duration: String(Math.round(o.format.duration * 1000)), bitrate: o.format.bit_rate, rate: (o.streams[0] || {}).sample_rate }; } catch (e) { /* none */ }
      res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify(Object.assign({ size: st.size, mtime: Math.floor(st.mtimeMs), art: false }, tags)));
    }
    if (u.pathname === '/fs/art') { res.writeHead(404); return res.end(); }
    if (u.pathname === '/fs/raw') {
      const p = u.searchParams.get('p'); const st = fs.statSync(p);
      const m = /bytes=(\d*)-(\d*)/.exec(req.headers.range || '');
      if (m) { const a = +m[1] || 0, b = m[2] ? +m[2] : st.size - 1; res.writeHead(206, { 'content-type': /\.flac$/i.test(p) ? 'audio/flac' : 'audio/mpeg', 'accept-ranges': 'bytes', 'content-range': `bytes ${a}-${b}/${st.size}`, 'content-length': b - a + 1 }); return fs.createReadStream(p, { start: a, end: b }).pipe(res); }
      res.writeHead(200, { 'content-type': /\.flac$/i.test(p) ? 'audio/flac' : 'audio/mpeg', 'accept-ranges': 'bytes', 'content-length': st.size }); return fs.createReadStream(p).pipe(res);
    }
    if (u.pathname === '/dev/invoke') {
      let body = ''; for await (const c of req) body += c;
      const { method, args } = JSON.parse(body);
      try { const r = await methods[method](args || {}); res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true, r })); }
      catch (e) { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: false, err: e.message })); }
      return;
    }
    if (u.pathname.startsWith('/assets/www/')) {
      const f = path.join(WWW, decodeURIComponent(u.pathname.slice('/assets/www/'.length)));
      if (!f.startsWith(WWW)) throw new Error('bad path');
      res.writeHead(200, { 'content-type': MIME[path.extname(f)] || 'application/octet-stream' });
      return res.end(fs.readFileSync(f));
    }
    res.writeHead(302, { location: '/assets/www/index.html' }); res.end();
  } catch (e) { res.writeHead(500); res.end(String(e.message)); }
}).listen(PORT, () => console.log(`TagForge dev: http://localhost:${PORT}/assets/www/index.html  (music: ${ROOT})`));
