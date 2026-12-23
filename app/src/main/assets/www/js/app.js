/* Archive Player: library, navigation and views */
(function () {
  'use strict';
  const { h, $, $$, icon, btn, toast, sheet, confirmBox, progress, settings, saveSettings, DB } = UI;
  const coll = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

  const S = {
    by: new Map(), files: [], albums: [], albumBy: new Map(), artists: [], m3u: [],
    stats: new Map(), playlists: [], nav: [], view: { name: 'albums' }, queue: [], queueKind: 'list', origQueue: null
  };
  window.S = S;

  // ---------- entries ----------
  const num = v => parseInt(Core.splitNum(v).n, 10) || 0;
  const name = p => Core.baseName(p);
  const dirOf = p => Core.dirName(p);
  const ext = p => (Core.extOf(p) || '').toLowerCase();
  function compact(f) { const o = {}; for (const k in f) if (f[k]) o[k] = f[k]; return o; }
  function rg(v) { const m = /(-?\d+(?:\.\d+)?)/.exec(v || ''); return m ? parseFloat(m[1]) : null; }

  async function readEntry(p) {
    if (ext(p) === 'mp3') {
      const info = await Native.readFile(p, false);
      const tag = info.tag || (info.v1 ? ID3.fromV1(info.v1) : null);
      const a = info.audio || {};
      const e = {
        p, v: 2, size: info.size, mtime: info.mtime, fmt: 'MP3', f: compact(ID3.toFields(tag)),
        art: info.artCount > 0 || (tag ? ID3.pictures(tag).length > 0 : false),
        dur: a.duration || 0, kbps: a.kbps || 0, vbr: !!a.vbr, sr: a.sampleRate || 0, ch: a.channels || '', enc: a.encoder || '', ver: info.tag ? info.tag.version : 0
      };
      if (tag) { e.rgT = rg(ID3.getTXXX(tag, 'REPLAYGAIN_TRACK_GAIN')); e.rgA = rg(ID3.getTXXX(tag, 'REPLAYGAIN_ALBUM_GAIN')); }
      return e;
    }
    const r = await fetch('/fs/meta?p=' + encodeURIComponent(p), { cache: 'no-store' });
    const m = await r.json();
    if (m.error) throw new Error(m.error);
    const f = compact({ title: m.title, artist: m.artist, album: m.album, albumartist: m.albumartist, track: m.track, disc: m.disc, year: m.year, genre: m.genre, composer: m.composer });
    return { p, v: 2, size: m.size, mtime: m.mtime, fmt: ext(p).toUpperCase(), f, art: !!m.art, dur: (+m.duration || 0) / 1000, kbps: Math.round((+m.bitrate || 0) / 1000), sr: +m.rate || 0 };
  }

  // ---------- scanning ----------
  let scanning = false, lastScan = 0;
  async function scan(opts) {
    opts = opts || {};
    const root = settings.root;
    if (!root || scanning) return;
    scanning = true;
    lastScan = Date.now();
    try { await scanInner(opts, root); } finally { scanning = false; }
  }
  async function scanInner(opts, root) {
    let list;
    const pr = opts.quiet ? null : progress('Finding music…', 0);
    try { list = await Native.call('scan', { path: root, skipHidden: settings.skipHidden }); }
    catch (e) { if (pr) pr.done(); toast(e.message, 'err', 5000); return; }
    if (pr) pr.done();
    const seen = new Set(), todo = [];
    S.m3u = [];
    for (const [p, size, mtime] of list) {
      if (p.includes('/.ArchiveBin/')) continue;
      const x = ext(p);
      if (x === 'm3u' || x === 'm3u8') { S.m3u.push({ p, mtime }); continue; }
      seen.add(p);
      const e = S.by.get(p);
      if (opts.full || !e || e.v !== 2 || e.size !== size || e.mtime !== mtime || e.err) todo.push(p);
    }
    const gone = [];
    S.by.forEach(e => { if (e.p.startsWith(root + '/') && !seen.has(e.p)) gone.push(e.p); });
    gone.forEach(p => S.by.delete(p));
    if (gone.length) DB.delMany('files', gone);
    rebuild();
    // a handful of changed files (e.g. just edited in TagForge) are read without the progress overlay
    if (todo.length) await readMany(todo, 'Reading your library', opts.quiet && todo.length <= 40);
    if (opts.quiet && todo.length) toast(`Updated ${todo.length} changed file${todo.length > 1 ? 's' : ''}`);
  }

  async function readMany(paths, label, silent) {
    const pr = silent ? { set() {}, done() {}, cancelled: false } : progress(label, paths.length);
    let done = 0, idx = 0, buf = [], last = performance.now();
    const fresh = S.by.size === 0;   // first ever scan: use file dates rather than "now" for every track
    const worker = async () => {
      while (idx < paths.length && !pr.cancelled) {
        const p = paths[idx++];
        let e;
        try { e = await readEntry(p); }
        catch (err) { const o = S.by.get(p) || {}; e = { p, v: 2, size: o.size || 0, mtime: o.mtime || 0, f: o.f || {}, fmt: ext(p).toUpperCase(), err: String(err.message || err) }; }
        { const o = S.by.get(p); e.added = (o && (o.added || o.mtime)) || (fresh ? e.mtime : Date.now()); }
        S.by.set(p, e); buf.push(e); done++;
        if (buf.length >= 250) { DB.putMany('files', buf); buf = []; }
        if (performance.now() - last > 600) { last = performance.now(); pr.set(done); rebuild(); }
      }
    };
    await Promise.all([worker(), worker(), worker(), worker()]);
    if (buf.length) await DB.putMany('files', buf);
    pr.done();
    rebuild();
  }

  // ---------- library model ----------
  const artistOf = e => (e.f.albumartist || e.f.artist || 'Unknown artist');
  const albumKey = e => e.f.album ? artistOf(e) + '\u0001' + e.f.album : 'dir:' + dirOf(e.p);
  const cmpTrack = (a, b) => (num(a.f.disc) - num(b.f.disc)) || (num(a.f.track) - num(b.f.track)) || coll.compare(name(a.p), name(b.p));

  let rebuildT = null;
  function rebuild() {
    clearTimeout(rebuildT);
    rebuildT = setTimeout(rebuildNow, 60);
  }
  function rebuildNow() {
    const root = settings.root;
    S.files = [];
    S.by.forEach(e => { if (root && e.p.startsWith(root + '/')) S.files.push(e); });
    const map = new Map();
    for (const e of S.files) {
      const k = albumKey(e);
      let a = map.get(k);
      if (!a) {
        a = { key: k, title: e.f.album || Core.baseName(dirOf(e.p)) || 'Folder', artist: e.f.album ? artistOf(e) : (e.f.artist || ''), isDir: !e.f.album, tracks: [], year: '', added: 0, dur: 0 };
        map.set(k, a);
      }
      a.tracks.push(e);
      a.dur += e.dur || 0;
      if (e.mtime > a.added) a.added = e.mtime;
      const y = (e.f.year || '').slice(0, 4);
      if (y && (!a.year || y < a.year)) a.year = y;
    }
    S.albums = [...map.values()];
    S.albums.forEach(a => { a.tracks.sort(cmpTrack); a.artE = a.tracks.find(t => t.art) || null; });
    sortAlbums();
    S.albumBy = map;
    const am = new Map();
    for (const a of S.albums) {
      if (a.isDir && !a.artist) continue;
      const n = a.artist || 'Unknown artist';
      let x = am.get(n.toLowerCase());
      if (!x) { x = { name: n, albums: [], count: 0 }; am.set(n.toLowerCase(), x); }
      x.albums.push(a); x.count += a.tracks.length;
    }
    S.artists = [...am.values()].sort((a, b) => coll.compare(a.name.replace(/^the /i, ''), b.name.replace(/^the /i, '')));
    $('#libCount').textContent = S.files.length ? `${S.files.length.toLocaleString()} tracks · ${S.albums.length.toLocaleString()} albums` : '';
    renderView(true);
    Now.refreshMeta();
  }
  function sortAlbums() {
    const by = settings.albumSort;
    const f = {
      artist: (a, b) => coll.compare(a.artist.replace(/^the /i, ''), b.artist.replace(/^the /i, '')) || coll.compare(a.year || '9999', b.year || '9999') || coll.compare(a.title, b.title),
      title: (a, b) => coll.compare(a.title.replace(/^the /i, ''), b.title.replace(/^the /i, '')),
      year: (a, b) => coll.compare(a.year || '0', b.year || '0') || coll.compare(a.title, b.title),
      added: (a, b) => a.added - b.added
    }[by] || ((a, b) => 0);
    const d = sortDesc('album', by) ? -1 : 1;
    S.albums.sort((a, b) => (a.isDir - b.isDir) || d * f(a, b));
  }

  // ---------- stats & playlists ----------
  function stat(p) { let s = S.stats.get(p); if (!s) { s = { p, plays: 0, last: 0, fav: false }; S.stats.set(p, s); } return s; }
  async function drainHistory() {
    let h0 = [];
    try { h0 = await Player.cmd('history'); } catch (e) { return; }
    if (!Array.isArray(h0) || !h0.length) return;
    const ch = [];
    h0.forEach(x => { const s = stat(x.id); s.plays++; s.last = Math.max(s.last, x.t); ch.push(s); });
    DB.putMany('stats', ch);
  }
  function isFav(p) { const s = S.stats.get(p); return !!(s && s.fav); }
  function toggleFav(p) { const s = stat(p); s.fav = !s.fav; DB.put('stats', s); toast(s.fav ? 'Added to Favourites' : 'Removed from Favourites'); return s.fav; }
  async function savePlaylist(pl) { await DB.put('playlists', pl); const i = S.playlists.findIndex(x => x.id === pl.id); if (i >= 0) S.playlists[i] = pl; else S.playlists.push(pl); }

  async function addToPlaylist(paths) {
    const pick = await new Promise(res => {
      let done = false;
      const s = sheet('Add to playlist', [
        btn('New playlist…', () => { done = true; s.close(); res('new'); }, { icon: 'plus' }),
        ...S.playlists.slice().sort((a, b) => (settings.playlistDesc ? -1 : 1) * coll.compare(a.name, b.name)).map(pl => h('button.menu-item', { type: 'button', onclick: () => { done = true; s.close(); res(pl); } }, icon('list'), h('span', null, pl.name, h('small', null, `${pl.items.length} tracks`))))
      ], null, { small: true, onClose: () => { if (!done) res(null); } });
    });
    if (!pick) return;
    let pl = pick;
    if (pick === 'new') {
      const n = prompt('Playlist name');
      if (!n || !n.trim()) return;
      pl = { id: 'pl' + Date.now().toString(36), name: n.trim(), items: [], created: Date.now() };
    }
    pl.items = pl.items.concat(paths.filter(p => !pl.items.includes(p)));
    await savePlaylist(pl);
    toast(`Added ${paths.length} to ${pl.name}`, 'ok');
  }

  async function readM3U(p) {
    const txt = await Native.call('readText', { path: p });
    const base = dirOf(p);
    const out = [];
    for (let line of txt.split(/\r?\n/)) {
      line = line.trim();
      if (!line || line[0] === '#') continue;
      line = line.replace(/\\/g, '/').replace(/^file:\/\//, '');
      try { line = decodeURIComponent(line); } catch (e) { /* keep */ }
      let abs = line[0] === '/' ? line : base + '/' + line;
      const parts = [];
      abs.split('/').forEach(seg => { if (seg === '..') parts.pop(); else if (seg !== '.') parts.push(seg); });
      abs = parts.join('/');
      if (S.by.has(abs)) out.push(abs);
      else {
        // fall back to matching by file name
        const fn = name(abs).toLowerCase();
        const hit = S.files.find(e => name(e.p).toLowerCase() === fn);
        if (hit) out.push(hit.p);
      }
    }
    return out;
  }
  async function exportM3U(title, paths) {
    const dir = settings.root + '/Playlists';
    const fname = title.replace(/[\\/:*?"<>|]/g, '').trim() || 'Playlist';
    const lines = ['#EXTM3U'];
    paths.forEach(p => { const e = S.by.get(p); if (!e) return; lines.push(`#EXTINF:${Math.round(e.dur || 0)},${e.f.artist || ''} - ${e.f.title || name(p)}`); lines.push(p); });
    try { await Native.call('writeText', { path: `${dir}/${fname}.m3u8`, text: lines.join('\n') + '\n' }); toast(`Saved Playlists/${fname}.m3u8`, 'ok'); }
    catch (e) { toast(e.message, 'err'); }
  }

  // ---------- smart lists ----------
  const st = e => (e.f.status || '').toLowerCase();
  const SMART = [
    { id: 'recent', name: 'Recently added', sub: 'Newest files first', fn: () => S.files.slice().sort((a, b) => b.mtime - a.mtime).slice(0, 500) },
    { id: 'played', name: 'Recently played', sub: 'Last 300 plays', fn: () => [...S.stats.values()].filter(s => s.last && S.by.has(s.p)).sort((a, b) => b.last - a.last).slice(0, 300).map(s => S.by.get(s.p)) },
    { id: 'most', name: 'Most played', fn: () => [...S.stats.values()].filter(s => s.plays && S.by.has(s.p)).sort((a, b) => b.plays - a.plays).slice(0, 300).map(s => S.by.get(s.p)) },
    { id: 'never', name: 'Never played', fn: () => S.files.filter(e => !(S.stats.get(e.p) || {}).plays).sort((a, b) => b.mtime - a.mtime) },
    { id: 'check', name: 'Needs check', sub: 'Needs check · Unverified · Needs editing', fn: () => S.files.filter(e => /needs check|unverified|needs editing/.test(st(e))) },
    { id: 'boot', name: 'Bootlegs & fan edits', fn: () => S.files.filter(e => /bootleg|fan edit/.test(st(e))) },
    { id: 'verified', name: 'Verified', fn: () => S.files.filter(e => st(e) === 'verified') },
    { id: 'remix', name: 'Remixes & mixes', sub: 'Title, subtitle or remixer mention a mix', fn: () => S.files.filter(e => /\b(remix|mix|edit|dub|version)\b/i.test((e.f.title || '') + ' ' + (e.f.subtitle || '')) || e.f.remixer) },
    { id: 'noart', name: 'No artwork', fn: () => S.files.filter(e => !e.art) }
  ];

  // ---------- thumbnails ----------
  const thumbMem = new Map();
  const thumbQ = [];
  let thumbBusy = 0;
  async function artBytes(e) {
    if (e.fmt === 'MP3') {
      const info = await Native.readFile(e.p, true);
      const pic = info.tag && ID3.frontPicture(info.tag);
      return pic ? { data: pic.data, mime: pic.mime, tag: info.tag } : { tag: info.tag };
    }
    const r = await fetch('/fs/art?p=' + encodeURIComponent(e.p), { cache: 'no-store' });
    if (!r.ok) return {};
    return { data: new Uint8Array(await r.arrayBuffer()), mime: r.headers.get('content-type') || 'image/jpeg' };
  }
  async function toDataURL(bytes, mime, px) {
    const bm = await createImageBitmap(new Blob([bytes], { type: mime }));
    const sc = Math.min(1, px / Math.max(bm.width, bm.height));
    const c = document.createElement('canvas');
    c.width = Math.round(bm.width * sc); c.height = Math.round(bm.height * sc);
    const x = c.getContext('2d'); x.imageSmoothingQuality = 'high'; x.drawImage(bm, 0, 0, c.width, c.height);
    bm.close && bm.close();
    return c.toDataURL('image/jpeg', 0.82);
  }
  function thumbImg(e, cls) {
    const img = h('img.th' + (cls ? '.' + cls : ''), { alt: '', loading: 'lazy', decoding: 'async' });
    if (!e || !e.art) { img.classList.add('none'); return img; }
    const k = e.p + '|' + e.mtime;
    img.dataset.k = k;
    const m = thumbMem.get(k);
    if (m) { if (m === 'none') img.classList.add('none'); else img.src = m; return img; }
    thumbQ.push(e);
    schedulePump();
    return img;
  }
  // rows are inserted after they're built, so look for their images on the next frame
  let pumpT = null;
  function schedulePump() { if (!pumpT) pumpT = requestAnimationFrame(() => { pumpT = null; pumpThumbs(); }); }
  function pumpThumbs() {
    while (thumbBusy < 3 && thumbQ.length) {
      const e = thumbQ.pop();
      const k = e.p + '|' + e.mtime;
      if (thumbMem.has(k)) { applyThumb(k); continue; }
      if (!document.querySelector(`img[data-k="${CSS.escape(k)}"]`)) continue;
      thumbBusy++;
      (async () => {
        let url = await DB.get('thumbs', k);
        if (!url) { const b = await artBytes(e); url = b.data ? await toDataURL(b.data, b.mime, 320) : 'none'; DB.put('thumbs', url, k); }
        if (thumbMem.size > 2500) thumbMem.delete(thumbMem.keys().next().value);
        thumbMem.set(k, url);
      })().catch(() => thumbMem.set(k, 'none')).finally(() => { thumbBusy--; applyThumb(k); pumpThumbs(); });
    }
    if (thumbQ.length > 500) thumbQ.splice(0, thumbQ.length - 250);
  }
  function applyThumb(k) {
    const url = thumbMem.get(k);
    $$(`img[data-k="${CSS.escape(k)}"]`).forEach(i => { if (url && url !== 'none') { i.src = url; i.classList.remove('none'); } else i.classList.add('none'); });
  }
  function cover(e, cls, label) {
    return h('div.cover' + (cls ? '.' + cls : ''), null, h('div.cover-fb', null, h('span', null, label || '')), thumbImg(e));
  }

  // ---------- virtual block ----------
  // renders `count` rows of fixed height inside the scrolling #content element
  function vblock(count, rowH, render) {
    const inner = h('div.vinner');
    const el = h('div.vblock', { style: { height: count * rowH + 'px' } }, inner);
    let a0 = -1, b0 = -1;
    const draw = () => {
      if (!el.isConnected) return;
      const sc = $('#content');
      const top = sc.scrollTop - el.offsetTop, hh = sc.clientHeight || 800;
      const a = Math.max(0, Math.floor(top / rowH) - 4), b = Math.min(count, Math.ceil((top + hh) / rowH) + 4);
      if (a === a0 && b === b0) return;
      a0 = a; b0 = b;
      const out = [];
      for (let i = a; i < b; i++) { const r = render(i); r.style.position = 'absolute'; r.style.top = i * rowH + 'px'; r.style.left = '0'; r.style.right = '0'; r.style.height = rowH + 'px'; out.push(r); }
      inner.replaceChildren(...out);
    };
    el._draw = draw;
    el._redraw = () => { a0 = -1; draw(); };
    requestAnimationFrame(draw);
    return el;
  }
  function drawBlocks() { $$('.vblock', $('#content')).forEach(b => b._draw && b._draw()); }
  function redrawBlocks() { $$('.vblock', $('#content')).forEach(b => b._redraw && b._redraw()); }

  // ---------- play helpers ----------
  function itemFor(p) {
    const e = S.by.get(p) || { f: {} };
    return { id: p, title: e.f.title || Core.stripExt(name(p)), artist: e.f.artist || '', album: e.f.album || '', albumArtist: e.f.albumartist || '', albumKey: e.f ? albumKey(e) : '', gain: gainFor(e), dur: Math.round((e.dur || 0) * 1000) };
  }
  function gainFor(e) {
    if (!e || settings.rgMode === 'off') return 0;
    const t = e.rgT, a = e.rgA;
    const useAlbum = settings.rgMode === 'album' || (settings.rgMode === 'smart' && S.queueKind === 'album');
    const v = useAlbum ? (a != null ? a : t) : (t != null ? t : a);
    return v != null ? v : 0;
  }
  function shuffled(arr) { const a = arr.slice(); for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; }

  async function playList(paths, index, kind, opts) {
    opts = opts || {};
    if (!paths.length) return;
    index = Math.max(0, Math.min(index || 0, paths.length - 1));
    // keep queues manageable: up to 2000 items around the chosen track
    if (paths.length > 2000) { const s0 = Math.max(0, index - 200); paths = paths.slice(s0, s0 + 2000); index -= s0; }
    S.queueKind = kind || 'list';
    let q = paths.slice();
    if (opts.shuffle || settings.shuffle) {
      const first = q[index];
      S.origQueue = q.slice();
      q = [first].concat(shuffled(q.filter((_, i) => i !== index)));
      index = 0;
      if (opts.shuffle && !settings.shuffle) { settings.shuffle = true; saveSettings(); }
    } else S.origQueue = null;
    S.queue = q;
    try { await Player.cmd('setQueue', { items: q.map(itemFor), index, pos: 0, play: true }); }
    catch (e) { toast(e.message, 'err'); }
    saveQueueSoon();
    Now.update();
  }
  async function playNext(paths) {
    if (!S.queue.length) return playList(paths, 0, 'list');
    const at = Math.max(0, (Player.st.idx | 0) + 1);
    S.queue.splice(at, 0, ...paths);
    await Player.cmd('insert', { items: paths.map(itemFor), at });
    toast(paths.length > 1 ? `${paths.length} tracks play next` : 'Plays next');
    saveQueueSoon(); Now.update();
  }
  async function addQueue(paths) {
    if (!S.queue.length) return playList(paths, 0, 'list');
    S.queue.push(...paths);
    await Player.cmd('insert', { items: paths.map(itemFor), at: S.queue.length - paths.length });
    toast(`Added ${paths.length} to queue`);
    saveQueueSoon(); Now.update();
  }
  async function setShuffle(on) {
    settings.shuffle = on; saveSettings();
    const idx = Player.st.idx | 0;
    if (!S.queue.length) { Now.update(); return; }
    const cur = S.queue[idx];
    if (on) {
      S.origQueue = S.queue.slice();
      const rest = shuffled(S.queue.filter((_, i) => i !== idx));
      S.queue = S.queue.slice(0, idx + 1).concat(rest.filter(p => !S.queue.slice(0, idx + 1).includes(p)));
    } else if (S.origQueue) {
      const k = S.origQueue.indexOf(cur);
      const before = S.queue.slice(0, idx + 1);
      S.queue = before.concat(S.origQueue.slice(k + 1).filter(p => !before.includes(p)));
      S.origQueue = null;
    }
    await Player.cmd('replaceAfter', { items: S.queue.slice(idx + 1).map(itemFor) });
    saveQueueSoon(); Now.update();
  }
  async function sendGains() {
    const map = {};
    S.queue.forEach(p => (map[p] = gainFor(S.by.get(p))));
    try { await Player.cmd('gains', { preamp: +settings.preamp || 0, map }); } catch (e) { /* ignore */ }
  }
  function sendEq() { Player.cmd('eq', { enabled: !!settings.eqOn, gains: settings.eq }).catch(() => {}); }

  let saveQT = null;
  function saveQueueSoon() {
    clearTimeout(saveQT);
    saveQT = setTimeout(() => {
      try { localStorage.setItem('ap.queue', JSON.stringify({ q: S.queue, orig: S.origQueue, idx: Player.st.idx, pos: Player.pos(), kind: S.queueKind })); } catch (e) { /* quota */ }
    }, 800);
  }

  // ---------- track rows & menus ----------
  function trackRow(e, opts) {
    opts = opts || {};
    const f = e.f || {};
    const cur = Player.st.id === e.p;
    const sub = opts.album ? (f.artist && f.artist !== opts.album.artist ? f.artist : (f.subtitle || f.remixer || '')) : [f.artist, f.album].filter(Boolean).join(' · ');
    return h('div.trow' + (cur ? '.cur' : ''), { 'data-p': e.p },
      opts.album ? h('div.tnum', null, cur ? eqBars() : (Core.splitNum(f.track).n || '–')) : h('div.tthumb', null, thumbImg(e), cur ? h('div.tplay', null, eqBars()) : null),
      h('div.tmeta', null,
        h('div.t1', null, f.title || h('span.fn', null, Core.stripExt(name(e.p)))),
        sub ? h('div.t2', null, sub) : null),
      f.status ? h('span.badge.st', { 'data-st': f.status.toLowerCase() }, f.status) : null,
      h('div.tdur', null, Core.fmtDur(e.dur)),
      h('button.icon-btn.tmore', { type: 'button', 'aria-label': 'Track options', 'data-more': e.p }, icon('more')));
  }
  function eqBars() { return h('span.eqbars' + (Player.st.playing ? '.on' : ''), { 'aria-label': 'Playing' }, h('i'), h('i'), h('i')); }

  function trackMenu(p, ctx) {
    ctx = ctx || {};
    const e = S.by.get(p);
    if (!e) return;
    const f = e.f;
    const item = (ic, label, fn) => h('button.menu-item', { type: 'button', onclick: () => { s.close(); fn(); } }, icon(ic), h('span', null, label));
    const al = S.albumBy.get(albumKey(e));
    const s = sheet(f.title || name(p), [
      h('div.mhead', null, cover(e, 'sm'), h('div', null, h('div.t1', null, f.title || name(p)), h('div.t2', null, [f.artist, f.album].filter(Boolean).join(' · ')))),
      item('playf', 'Play next', () => playNext([p])),
      item('queue', 'Add to queue', () => addQueue([p])),
      item('list', 'Add to playlist…', () => addToPlaylist([p])),
      item(isFav(p) ? 'heartf' : 'heart', isFav(p) ? 'Remove from Favourites' : 'Add to Favourites', () => { toggleFav(p); renderView(); Now.update(); }),
      ctx.playlist ? item('trash', 'Remove from this playlist', async () => { ctx.playlist.items = ctx.playlist.items.filter(x => x !== p); await savePlaylist(ctx.playlist); renderView(true); }) : null,
      al && !ctx.inAlbum ? item('disc', 'Go to album', () => go({ name: 'album', key: al.key })) : null,
      f.albumartist || f.artist ? item('user', 'Go to artist', () => go({ name: 'artist', artist: f.albumartist || f.artist })) : null,
      item('info', 'File info', () => Sheets.fileInfo(p)),
      item('edit', 'Edit tags in TagForge', () => openTagForge([p])),
      item('trash', 'Delete file…', () => deleteFiles([p]))
    ], null, { small: true });
  }
  async function openTagForge(paths) {
    paths = (paths || []).filter(p => S.by.has(p));
    try {
      const r = await Native.call('openTagForge', { paths });
      if (r === 'missing' || r === false) toast('TagForge isn\u2019t installed on this phone', 'err');
      else if (r === 'old') toast('Update TagForge to open tracks directly', 'err', 5000);
    } catch (e) { toast(e.message, 'err'); }
  }
  // back from TagForge: follow renames everywhere, then re-read just those files
  // "Open with" from another app: play that track, then the rest of its folder
  async function checkOpen() {
    if (!ready) return false;
    let o = null;
    try { o = await Native.call('takeOpen'); } catch (e) { return false; }
    if (!o) return false;
    if (o.path) {
      let paths = [];
      try { paths = await Native.call('audioIn', { path: Core.dirName(o.path) }); } catch (e) { paths = [o.path]; }
      if (!paths.includes(o.path)) paths.push(o.path);
      paths.sort((a, b) => coll.compare(name(a), name(b)));
      const missing = paths.filter(p => !S.by.has(p));
      const inLib = settings.root && missing.filter(p => p.startsWith(settings.root + '/'));
      if (inLib && inLib.length) await readMany(inLib, 'Reading', true);
      for (const p of missing.filter(p => !S.by.has(p))) { try { S.by.set(p, Object.assign(await readEntry(p), { temp: true })); } catch (e) { /* plays without tags */ } }
      // follow album order when the tracks carry numbers
      const tn = p => { const e = S.by.get(p); return e && e.f ? [num(e.f.disc), num(e.f.track)] : [0, 0]; };
      if (paths.every(p => tn(p)[1] > 0)) paths.sort((a, b) => (tn(a)[0] - tn(b)[0]) || (tn(a)[1] - tn(b)[1]) || coll.compare(name(a), name(b)));
      await playList(paths, paths.indexOf(o.path), 'folder');
    } else {
      S.queue = [o.uri]; S.origQueue = null; S.queueKind = 'list';
      try { await Player.cmd('setQueue', { items: [{ id: o.uri, title: Core.stripExt(o.name || 'Track'), artist: '', album: '', albumArtist: '', albumKey: '', gain: 0, dur: 0 }], index: 0, pos: 0, play: true }); } catch (e) { toast(e.message, 'err'); }
    }
    Now.open();
    return true;
  }
  let ready = false;
  async function checkHandback() {
    if (!ready) return false;
    let o = null;
    try { o = await Native.call('takeHandback'); } catch (e) { return false; }
    if (!o) return false;
    const ren = new Map();
    (o.from || []).forEach((f, i) => { const t = (o.to || [])[i]; if (t && t !== f) ren.set(f, t); });
    const changed = new Set(o.changed || []);
    const was = new Map();   // new path -> path the native queue still knows it by
    for (const [f, t] of ren) {
      S.by.delete(f); DB.del('files', f); changed.add(t); was.set(t, f);
      const s0 = S.stats.get(f);
      if (s0) {
        S.stats.delete(f); DB.del('stats', f);
        const ex = S.stats.get(t), ns = Object.assign({}, s0, { p: t });
        if (ex) { ns.plays += ex.plays || 0; ns.last = Math.max(ns.last || 0, ex.last || 0); ns.fav = ns.fav || ex.fav; }
        S.stats.set(t, ns); DB.put('stats', ns);
      }
    }
    if (ren.size) {
      for (const pl of S.playlists) if (pl.items.some(x => ren.has(x))) { pl.items = pl.items.map(x => ren.get(x) || x); await savePlaylist(pl); }
      S.queue = S.queue.map(x => ren.get(x) || x);
      if (S.origQueue) S.origQueue = S.origQueue.map(x => ren.get(x) || x);
    }
    const paths = [...changed];
    if (!paths.length) return true;
    const oldKeys = new Map(paths.map(p => { const e = S.by.get(p) || S.by.get(was.get(p)); return [p, e ? albumKey(e) : '']; }));
    await readMany(paths, 'Updating', true);
    const reps = [];
    S.queue.forEach((p, i) => { if (changed.has(p) && S.by.has(p)) reps.push({ index: i, was: was.get(p) || p, item: itemFor(p) }); });
    if (reps.length) await Player.cmd('replace', { items: reps }).catch(() => {});
    saveQueueSoon();
    // stay on the album you were looking at even if its name changed
    const v = S.view;
    rebuildNow();
    if (v.name === 'album' && !S.albumBy.has(v.key)) {
      const p = paths.find(p => S.by.has(p));
      if (p) { v.key = albumKey(S.by.get(p)); renderView(true); }
    }
    Now.update();
    lastScan = Date.now();
    toast(`Updated from TagForge${ren.size ? ` · ${ren.size} renamed` : ''}`, 'ok');
    return true;
  }

  // list click handling (delegated on #content)
  function setupContent() {
    const c = $('#content');
    c.addEventListener('scroll', () => requestAnimationFrame(drawBlocks), { passive: true });
    c.addEventListener('click', ev => {
      const more = ev.target.closest('[data-more]');
      if (more) { ev.stopPropagation(); trackMenu(more.dataset.more, S.view.ctx || {}); return; }
      const row = ev.target.closest('.trow');
      if (row && S.view.list) {
        const i = S.view.list.indexOf(row.dataset.p);
        if (i >= 0) playList(S.view.list, i, S.view.kind);
        return;
      }
      const al = ev.target.closest('[data-album]');
      if (al) { go({ name: 'album', key: al.dataset.album }); return; }
      const ar = ev.target.closest('[data-artist]');
      if (ar) { go({ name: 'artist', artist: ar.dataset.artist }); return; }
      const dir = ev.target.closest('[data-dir]');
      if (dir) { go({ name: 'folder', dir: dir.dataset.dir }); return; }
      const lst = ev.target.closest('[data-list]');
      if (lst) { go({ name: 'list', id: lst.dataset.list }); return; }
    });
    let pt = null;
    c.addEventListener('pointerdown', ev => {
      const row = ev.target.closest('.trow');
      if (!row) return;
      clearTimeout(pt);
      pt = setTimeout(() => { pt = 'fired'; trackMenu(row.dataset.p, S.view.ctx || {}); if (navigator.vibrate) navigator.vibrate(12); }, 520);
    });
    ['pointerup', 'pointercancel', 'pointermove'].forEach(t => c.addEventListener(t, ev => { if (t === 'pointermove' && Math.abs(ev.movementY) < 4) return; if (pt !== 'fired') clearTimeout(pt); }));
    c.addEventListener('click', ev => { if (pt === 'fired') { ev.stopPropagation(); ev.preventDefault(); pt = null; } }, true);
  }

  // ---------- navigation ----------
  const TABS = [['albums', 'Albums', 'disc'], ['artists', 'Artists', 'user'], ['songs', 'Songs', 'music'], ['playlists', 'Playlists', 'list'], ['folders', 'Folders', 'folder']];
  function tab(nm) { S.nav = []; S.view = { name: nm }; renderView(); $('#content').scrollTop = 0; drawTabs(); }
  function go(v) { S.nav.push({ view: S.view, scroll: $('#content').scrollTop }); S.view = v; renderView(); $('#content').scrollTop = 0; drawTabs(); }
  function back() {
    const x = S.nav.pop();
    if (!x) return false;
    S.view = x.view; renderView(); $('#content').scrollTop = x.scroll; drawBlocks(); drawTabs();
    return true;
  }
  function rootTab() { return (S.nav[0] ? S.nav[0].view.name : S.view.name); }
  function drawTabs() {
    const cur = rootTab();
    $$('[data-tab]').forEach(b => b.classList.toggle('on', b.dataset.tab === cur));
  }

  // ---------- views ----------
  function head(title, sub, extra) {
    return h('div.vhead', null,
      S.nav.length ? h('button.icon-btn.backbtn', { type: 'button', 'aria-label': 'Back', onclick: back }, icon('back')) : null,
      h('div.vtitle', null, h('h1', null, title), sub ? h('div.vsub', null, sub) : null), extra || null);
  }
  // [id, label, key, newest/biggest first by default, kind of value for the A→Z label]
  const lower = v => String(v || '').toLowerCase();
  const SONG_SORTS = [
    ['title', 'Title', e => e.f.title || name(e.p), false, 'text'],
    ['file', 'File name', e => name(e.p), false, 'text'],
    ['path', 'File address', e => e.p, false, 'text'],
    ['folder', 'Folder name', e => Core.baseName(dirOf(e.p)), false, 'text'],
    ['folderpath', 'Folder address', e => dirOf(e.p), false, 'text'],
    ['album', 'Album', e => lower(e.f.album) + '\u0001' + String(num(e.f.disc)).padStart(3, '0') + String(num(e.f.track)).padStart(4, '0'), false, 'text'],
    ['artist', 'Artist', e => e.f.artist || '', false, 'text'],
    ['albumartist', 'Album artist', e => e.f.albumartist || e.f.artist || '', false, 'text'],
    ['composer', 'Composer', e => e.f.composer || '', false, 'text'],
    ['genre', 'Genre', e => e.f.genre || '', false, 'text'],
    ['track', 'Track number', e => num(e.f.disc) * 10000 + num(e.f.track), false, 'num'],
    ['duration', 'Duration', e => e.dur || 0, false, 'len'],
    ['year', 'Year', e => parseInt(e.f.year, 10) || 0, false, 'year'],
    ['modified', 'Date modified', e => e.mtime || 0, true, 'date'],
    ['added', 'Date added to library', e => e.added || e.mtime || 0, true, 'date'],
    ['lastplayed', 'Date last played', e => (S.stats.get(e.p) || {}).last || 0, true, 'date'],
    ['plays', 'Play count', e => (S.stats.get(e.p) || {}).plays || 0, true, 'count']
  ];
  function dirLabel(pick, desc) {
    const k = pick[4];
    if (k === 'date') return desc ? 'Newest first' : 'Oldest first';
    if (k === 'year') return desc ? 'Latest first' : 'Earliest first';
    if (k === 'len') return desc ? 'Longest first' : 'Shortest first';
    if (k === 'count') return desc ? 'Most first' : 'Least first';
    if (k === 'num') return desc ? 'Highest first' : 'Lowest first';
    return desc ? 'Z → A' : 'A → Z';
  }
  // newest / biggest first by default; text A→Z
  const DESC_DEFAULT = { album: { year: true, added: true }, artist: { albums: true, tracks: true } };
  function sortDesc(view, by) {
    const v = settings[view + 'Desc'];
    if (v != null) return v;
    return !!((DESC_DEFAULT[view] || {})[by]);
  }
  function dirButton(view, by, kind, after) {
    const desc = sortDesc(view, by);
    return h('button.chip.dirbtn', { type: 'button', title: 'Reverse order', onclick: () => { settings[view + 'Desc'] = !desc; saveSettings(); after(); } },
      icon(desc ? 'down' : 'up'), dirLabel([null, null, null, null, kind], desc));
  }
  function chips(opts, value, on) {
    return h('div.chips', null, opts.map(([v, l]) => h('button.chip' + (v === value ? '.on' : ''), { type: 'button', onclick: () => on(v) }, l)));
  }
  function albumsGrid(list) {
    const W = $('#content').clientWidth || 380;
    const min = W < 500 ? 150 : 172;
    const cols = Math.max(2, Math.floor((W - 24) / min));
    const tile = Math.floor((W - 24 - (cols - 1) * 14) / cols);
    const rowH = tile + 62;
    const rows = Math.ceil(list.length / cols);
    return vblock(rows, rowH, i => h('div.grow', { style: { gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))` } },
      list.slice(i * cols, i * cols + cols).map(a => h('button.tile', { type: 'button', 'data-album': a.key },
        cover(a.artE, null, a.title), h('div.tt1', null, a.title), h('div.tt2', null, [a.artist, a.year].filter(Boolean).join(' · '))))));
  }
  function songList(list, opts) {
    return vblock(list.length, 60, i => trackRow(list[i], opts));
  }

  function renderView(keepScroll) {
    const c = $('#content');
    const sc = c.scrollTop;
    const v = S.view;
    v.list = null; v.ctx = null; v.kind = 'list';
    let kids = [];
    if (!settings.root) { kids = [welcome()]; }
    else switch (v.name) {
      case 'albums': {
        kids = [head('Albums', null, h('div.sortrow', null, chips([['artist', 'Artist'], ['title', 'Title'], ['year', 'Year'], ['added', 'Date added']], settings.albumSort, x => { settings.albumSort = x; settings.albumDesc = null; saveSettings(); sortAlbums(); renderView(); }),
          dirButton('album', settings.albumSort, { year: 'year', added: 'date' }[settings.albumSort] || 'text', () => { sortAlbums(); renderView(); })))];
        kids.push(S.albums.length ? albumsGrid(S.albums) : emptyMsg());
        break;
      }
      case 'artists': {
        const by = settings.artistSort || 'name', d = sortDesc('artist', by) ? -1 : 1;
        const key = { name: a => a.name.replace(/^the /i, ''), albums: a => a.albums.length, tracks: a => a.count }[by] || (a => a.name);
        const arts = S.artists.slice().sort((a, b) => { const x = key(a), y = key(b); return d * (typeof x === 'number' ? x - y : coll.compare(x, y)) || coll.compare(a.name, b.name); });
        kids = [head('Artists', `${S.artists.length.toLocaleString()} album artists`, h('div.sortrow', null, chips([['name', 'Name'], ['albums', 'Albums'], ['tracks', 'Tracks']], by, x => { settings.artistSort = x; settings.artistDesc = null; saveSettings(); renderView(); }),
          dirButton('artist', by, by === 'name' ? 'text' : 'count', () => renderView())))];
        kids.push(vblock(arts.length, 64, i => { const a = arts[i]; return h('button.arow', { type: 'button', 'data-artist': a.name }, cover((a.albums.find(x => x.artE) || {}).artE, 'round', a.name[0]), h('div.tmeta', null, h('div.t1', null, a.name), h('div.t2', null, `${a.albums.length} album${a.albums.length > 1 ? 's' : ''} · ${a.count} tracks`))); }));
        break;
      }
      case 'songs': {
        const pick = SONG_SORTS.find(x => x[0] === settings.songSort) || SONG_SORTS[0];
        const desc = settings.songDesc != null ? settings.songDesc : pick[3];
        const key = pick[2], byTitle = (a, b) => coll.compare(a.f.title || name(a.p), b.f.title || name(b.p));
        const list = S.files.slice().sort((a, b) => { const x = key(a), y = key(b); const c = typeof x === 'number' ? x - y : coll.compare(x, y); return (desc ? -c : c) || byTitle(a, b); });
        v.list = list.map(e => e.p);
        const sel = h('select.sortsel', { onchange: e => { settings.songSort = e.target.value; settings.songDesc = null; saveSettings(); renderView(); } },
          SONG_SORTS.map(([id, label]) => h('option', { value: id, selected: id === pick[0] }, label)));
        const dirBtn = h('button.chip.dirbtn', { type: 'button', title: 'Reverse order', onclick: () => { settings.songDesc = !desc; saveSettings(); renderView(); } }, icon(desc ? 'down' : 'up'), dirLabel(pick, desc));
        kids = [head('Songs', `${list.length.toLocaleString()} tracks`, h('div', null, h('div.sortrow', null, h('span.muted.small', null, 'Sort by'), sel, dirBtn),
          h('div.actrow', null, btn('Shuffle all', () => playList(v.list, Math.floor(Math.random() * v.list.length), 'list', { shuffle: true }), { icon: 'shuffle', cls: 'small' }))))];
        kids.push(songList(list));
        break;
      }
      case 'playlists': kids = playlistsView(); break;
      case 'folders': v.dir = settings.root; kids = folderView(settings.root, true); break;
      case 'folder': kids = folderView(v.dir); break;
      case 'album': kids = albumView(v); break;
      case 'artist': kids = artistView(v); break;
      case 'list': kids = listView(v); break;
      case 'search': kids = searchView(v); break;
    }
    c.replaceChildren(...kids);
    if (keepScroll) { c.scrollTop = sc; }
    requestAnimationFrame(drawBlocks);
  }
  function emptyMsg() { return h('div.empty', null, S.files.length ? 'Nothing here.' : 'No music found yet — scanning…'); }
  function welcome() {
    return h('div.card', null, h('h3', null, 'Choose your music folder'),
      h('p', null, 'Archive Player scans the folder and its sub-folders once, remembers the tags, and only re-reads files that change.'),
      btn('Choose folder', chooseRoot, { cls: 'primary', icon: 'folder' }));
  }

  function albumView(v) {
    const a = S.albumBy.get(v.key);
    if (!a) return [head('Album'), emptyMsg()];
    v.list = a.tracks.map(e => e.p); v.kind = 'album'; v.ctx = { inAlbum: true };
    const f0 = a.tracks[0].f;
    const discs = new Set(a.tracks.map(e => num(e.f.disc) || 1));
    const fmts = [...new Set(a.tracks.map(e => e.fmt + (e.vbr ? ' VBR' : '')))].join(', ');
    const sts = a.tracks.map(st);
    const ver = sts.filter(x => x === 'verified').length;
    const chk = sts.filter(x => /needs check|unverified|needs editing/.test(x)).length;
    const status = ver === a.tracks.length ? h('span.badge.st', { 'data-st': 'verified' }, 'All verified') : chk ? h('span.badge.st', { 'data-st': 'needs check' }, `${chk} need checking`) : null;
    const body = [];
    let lastDisc = null;
    const rows = [];
    a.tracks.forEach(e => {
      const d = num(e.f.disc) || 1;
      if (discs.size > 1 && d !== lastDisc) { rows.push(h('div.dischead', null, `Disc ${d}` + (e.f.discsubtitle ? ' · ' + e.f.discsubtitle : ''))); lastDisc = d; }
      rows.push(trackRow(e, { album: a }));
    });
    body.push(h('div.ahead', null,
      S.nav.length ? h('button.icon-btn.backbtn.abs', { type: 'button', 'aria-label': 'Back', onclick: back }, icon('back')) : null,
      cover(a.artE, 'big', a.title),
      h('div.ameta', null,
        h('div.kicker', null, (a.isDir ? 'FOLDER' : 'ALBUM') + (a.year ? ' · ' + a.year : '')),
        h('h1', null, a.title),
        a.artist ? h('button.alink', { type: 'button', 'data-artist': a.artist }, a.artist) : null,
        h('div.vsub', null, [f0.label, f0.catalog].filter(Boolean).join(' · ')),
        h('div.vsub', null, `${a.tracks.length} track${a.tracks.length === 1 ? '' : 's'} · ${Core.fmtDur(a.dur)} · ${fmts}`, ' ', status),
        h('div.actrow', null,
          btn('Play', () => playList(v.list, 0, 'album'), { cls: 'primary', icon: 'playf' }),
          btn('Shuffle', () => playList(v.list, Math.floor(Math.random() * v.list.length), 'album', { shuffle: true }), { icon: 'shuffle' }),
          h('button.icon-btn', { type: 'button', 'aria-label': 'Album options', onclick: () => albumMenu(a) }, icon('more'))))));
    body.push(h('div.tlist', null, rows));
    return body;
  }
  function albumMenu(a) {
    const paths = a.tracks.map(e => e.p);
    const item = (ic, label, fn) => h('button.menu-item', { type: 'button', onclick: () => { s.close(); fn(); } }, icon(ic), h('span', null, label));
    const s = sheet(a.title, [
      item('playf', 'Play next', () => playNext(paths)),
      item('queue', 'Add to queue', () => addQueue(paths)),
      item('list', 'Add to playlist…', () => addToPlaylist(paths)),
      item('download', 'Save as M3U playlist', () => exportM3U(`${a.artist ? a.artist + ' - ' : ''}${a.title}`, paths)),
      item('edit', 'Edit tags in TagForge', () => openTagForge(paths)),
      item('trash', `Delete all ${paths.length} files…`, () => deleteFiles(paths))
    ], null, { small: true });
  }
  function artistView(v) {
    const ar = S.artists.find(x => x.name.toLowerCase() === (v.artist || '').toLowerCase());
    const lower = (v.artist || '').toLowerCase();
    const albums = ar ? ar.albums.slice().sort((x, y) => coll.compare(x.year || '9999', y.year || '9999')) : [];
    const own = new Set(albums.flatMap(a => a.tracks.map(e => e.p)));
    const appears = S.files.filter(e => !own.has(e.p) && (e.f.artist || '').toLowerCase().includes(lower));
    const all = albums.flatMap(a => a.tracks).concat(appears);
    v.list = all.map(e => e.p);
    const kids = [head(v.artist, `${albums.length} albums · ${all.length} tracks`, h('div.actrow', null,
      btn('Play all', () => playList(v.list, 0, 'list'), { cls: 'primary small', icon: 'playf' }),
      btn('Shuffle', () => playList(v.list, Math.floor(Math.random() * v.list.length), 'list', { shuffle: true }), { cls: 'small', icon: 'shuffle' })))];
    if (albums.length) kids.push(h('div.sect', null, 'Albums'), h('div.hgrid', null, albums.map(a => h('button.tile', { type: 'button', 'data-album': a.key }, cover(a.artE, null, a.title), h('div.tt1', null, a.title), h('div.tt2', null, a.year || '')))));
    if (appears.length) {
      kids.push(h('div.sect', null, `Appears on · ${appears.length}`));
      kids.push(h('div.tlist', null, appears.slice(0, 300).map(e => trackRow(e))));
    }
    return kids;
  }
  function folderView(dir, isRoot) {
    const pre = dir + '/';
    const subs = new Map();
    const here = [];
    for (const e of S.files) {
      if (!e.p.startsWith(pre)) continue;
      const rest = e.p.slice(pre.length);
      const i = rest.indexOf('/');
      if (i < 0) here.push(e);
      else { const n = rest.slice(0, i); subs.set(n, (subs.get(n) || 0) + 1); }
    }
    here.sort(cmpTrack);
    S.view.list = here.map(e => e.p); S.view.kind = 'album';
    const fd = settings.folderDesc ? -1 : 1;
    const names = [...subs.keys()].sort((a, b) => fd * coll.compare(a, b));
    return [head(isRoot ? 'Folders' : Core.baseName(dir), isRoot ? dir : dir.replace(settings.root, '…'), names.length > 1 ? h('div.sortrow', null, dirButton('folder', 'name', 'text', () => renderView(true))) : null),
      h('div.flist', null, names.map(n => h('button.frow', { type: 'button', 'data-dir': pre + n }, icon('folder'), h('span.t1', null, n), h('span.t2', null, `${subs.get(n)}`)))),
      here.length ? h('div.actrow.pad', null, btn('Play folder', () => playList(S.view.list, 0, 'album'), { cls: 'small primary', icon: 'playf' })) : null,
      here.length ? h('div.tlist', null, here.map(e => trackRow(e))) : null];
  }
  function playlistsView() {
    const card = (id, title, sub, ic) => h('button.prow', { type: 'button', 'data-list': id }, h('div.pic', null, icon(ic)), h('div.tmeta', null, h('div.t1', null, title), sub ? h('div.t2', null, sub) : null), icon('chevron'));
    const favN = [...S.stats.values()].filter(s => s.fav).length;
    return [head('Playlists', null, h('div.actrow', null, btn('New playlist', async () => {
      const n = prompt('Playlist name'); if (!n || !n.trim()) return;
      await savePlaylist({ id: 'pl' + Date.now().toString(36), name: n.trim(), items: [], created: Date.now() }); renderView();
    }, { cls: 'small', icon: 'plus' }), S.playlists.length > 1 ? dirButton('playlist', 'name', 'text', () => renderView()) : null)),
    h('div.plist', null,
      card('fav', 'Favourites', `${favN} tracks`, 'heart'),
      ...S.playlists.slice().sort((a, b) => (settings.playlistDesc ? -1 : 1) * coll.compare(a.name, b.name)).map(pl => card('pl:' + pl.id, pl.name, `${pl.items.length} tracks`, 'list'))),
    h('div.sect', null, 'Smart lists'),
    h('div.plist', null, SMART.map(x => card('smart:' + x.id, x.name, x.sub, 'star'))),
    S.m3u.length ? h('div.sect', null, `M3U playlists in your folder · ${S.m3u.length}`) : null,
    S.m3u.length ? h('div.plist', null, S.m3u.map(m => card('m3u:' + m.p, Core.stripExt(name(m.p)), dirOf(m.p).replace(settings.root, '…'), 'file2tag'))) : null];
  }
  function listView(v) {
    const id = v.id;
    let title = '', list = [], pl = null, sub = '';
    if (id === 'fav') { title = 'Favourites'; list = [...S.stats.values()].filter(s => s.fav && S.by.has(s.p)).map(s => S.by.get(s.p)); }
    else if (id.startsWith('pl:')) { pl = S.playlists.find(x => x.id === id.slice(3)); if (!pl) return [head('Playlist'), emptyMsg()]; title = pl.name; list = pl.items.filter(p => S.by.has(p)).map(p => S.by.get(p)); v.ctx = { playlist: pl }; }
    else if (id.startsWith('smart:')) { const sm = SMART.find(x => x.id === id.slice(6)); title = sm.name; sub = sm.sub; list = sm.fn(); }
    else if (id.startsWith('m3u:')) {
      title = Core.stripExt(name(id.slice(4)));
      if (!v.loaded) { readM3U(id.slice(4)).then(ps => { v.loaded = ps; renderView(); }).catch(e => toast(e.message, 'err')); return [head(title), h('div.empty', null, 'Reading playlist…')]; }
      list = v.loaded.map(p => S.by.get(p));
    }
    v.list = list.map(e => e.p);
    const dur = list.reduce((x, e) => x + (e.dur || 0), 0);
    const extra = h('div.actrow', null,
      btn('Play', () => playList(v.list, 0, 'list'), { cls: 'primary small', icon: 'playf', disabled: !list.length }),
      btn('Shuffle', () => playList(v.list, Math.floor(Math.random() * v.list.length), 'list', { shuffle: true }), { cls: 'small', icon: 'shuffle', disabled: !list.length }),
      list.length ? h('button.icon-btn', { type: 'button', 'aria-label': 'Playlist options', onclick: () => listMenu(title, v.list, pl, id) }, icon('more')) : null);
    return [head(title, `${list.length.toLocaleString()} tracks · ${Core.fmtDur(dur)}${sub ? ' · ' + sub : ''}`, extra), list.length ? songList(list) : h('div.empty', null, id === 'fav' ? 'Tap the heart on Now Playing to add favourites.' : 'No tracks yet.')];
  }
  function listMenu(title, paths, pl, id) {
    const item = (ic, label, fn) => h('button.menu-item', { type: 'button', onclick: () => { s.close(); fn(); } }, icon(ic), h('span', null, label));
    const s = sheet(title, [
      item('playf', 'Play next', () => playNext(paths)),
      item('queue', 'Add to queue', () => addQueue(paths)),
      !pl ? item('list', 'Save as a playlist…', () => addToPlaylist(paths)) : null,
      item('download', 'Save as M3U file', () => exportM3U(title, paths)),
      pl ? item('rename', 'Rename playlist', async () => { const n = prompt('Playlist name', pl.name); if (n && n.trim()) { pl.name = n.trim(); await savePlaylist(pl); renderView(); } }) : null,
      pl ? item('trash', 'Delete playlist', async () => { if (await confirmBox('Delete playlist?', `“${pl.name}” will be removed. Your music files are not affected.`, 'Delete', true)) { await DB.del('playlists', pl.id); S.playlists = S.playlists.filter(x => x !== pl); back() || tab('playlists'); } }) : null
    ], null, { small: true });
  }
  function searchView(v) {
    const q = (v.q || '').toLowerCase().trim();
    const inp = h('input#sq', { type: 'search', value: v.q || '', placeholder: 'Albums, artists, songs, files…', autocomplete: 'off', spellcheck: 'false' });
    let t;
    inp.addEventListener('input', () => { clearTimeout(t); t = setTimeout(() => { v.q = inp.value; renderView(); const n = $('#sq'); if (n) { n.focus(); n.setSelectionRange(n.value.length, n.value.length); } }, 200); });
    const kids = [head('Search'), h('div.searchbox', null, icon('search'), inp)];
    if (q.length >= 2) {
      const words = q.split(/\s+/);
      const m = s => words.every(w => s.includes(w));
      const al = S.albums.filter(a => m((a.title + ' ' + a.artist).toLowerCase())).slice(0, 30);
      const ar = S.artists.filter(a => m(a.name.toLowerCase())).slice(0, 20);
      const so = S.files.filter(e => m(((e.f.title || '') + ' ' + (e.f.artist || '') + ' ' + (e.f.album || '') + ' ' + name(e.p)).toLowerCase())).slice(0, 200);
      v.list = so.map(e => e.p);
      if (ar.length) kids.push(h('div.sect', null, 'Artists'), h('div.chips.wrap', null, ar.map(a => h('button.chip', { type: 'button', 'data-artist': a.name }, a.name))));
      if (al.length) kids.push(h('div.sect', null, 'Albums'), h('div.hgrid', null, al.map(a => h('button.tile', { type: 'button', 'data-album': a.key }, cover(a.artE, null, a.title), h('div.tt1', null, a.title), h('div.tt2', null, a.artist)))));
      if (so.length) kids.push(h('div.sect', null, `Songs · ${so.length}${so.length === 200 ? '+' : ''}`), h('div.tlist', null, so.map(e => trackRow(e))));
      if (!ar.length && !al.length && !so.length) kids.push(h('div.empty', null, 'No matches.'));
    }
    setTimeout(() => { const n = $('#sq'); if (n && !v.q) n.focus(); }, 50);
    return kids;
  }

  // ---------- bin: deleted files are moved to <music folder>/.ArchiveBin until the bin is emptied ----------
  const binDir = () => settings.root + '/.ArchiveBin';
  const binIndex = () => binDir() + '/bin.json';
  async function binLoad() {
    try { const j = JSON.parse(await Native.call('readText', { path: binIndex() })); return Array.isArray(j.items) ? j.items : []; }
    catch (e) { return []; }
  }
  async function binSave(items) {
    await Native.call('writeText', { path: binIndex(), text: JSON.stringify({ items }, null, 1) });
    try { await Native.call('writeText', { path: binDir() + '/.nomedia', text: '' }); } catch (e) { /* other apps may list it */ }
  }
  async function deleteFiles(paths) {
    paths = paths.filter(p => S.by.has(p));
    if (!paths.length || !settings.root) return;
    const one = paths.length === 1;
    const e0 = S.by.get(paths[0]);
    const what = one ? `“${e0.f.title || name(e0.p)}”` : `${paths.length} files`;
    if (!(await confirmBox(one ? 'Delete this file?' : `Delete ${paths.length} files?`, `${what} will be moved to the bin. You can restore ${one ? 'it' : 'them'} from Settings → Bin until you empty the bin.`, 'Move to bin', true))) return;
    // take them out of the queue first (skip ahead if one is playing)
    const gone = new Set(paths);
    if (gone.has(Player.st.id)) {
      const nextOk = S.queue.slice((Player.st.idx | 0) + 1).some(p => !gone.has(p));
      try { if (nextOk) await Player.cmd('next'); else await Player.cmd('pause'); } catch (e) { /* ignore */ }
    }
    for (let i = S.queue.length - 1; i >= 0; i--) {
      if (gone.has(S.queue[i])) { S.queue.splice(i, 1); try { await Player.cmd('remove', { index: i }); } catch (e) { /* ignore */ } }
    }
    if (S.origQueue) S.origQueue = S.origQueue.filter(p => !gone.has(p));
    const items = await binLoad();
    const fails = [];
    let n = 0;
    for (const p of paths) {
      const e = S.by.get(p);
      const to = `${binDir()}/${Date.now().toString(36)}-${n}-${name(p)}`;
      try {
        await Native.call('move', { from: p, to, copy: false, overwrite: false });
        items.unshift({ from: p, bin: to, t: Date.now(), title: e.f.title || '', artist: e.f.artist || '', album: e.f.album || '', size: e.size || 0 });
        S.by.delete(p); DB.del('files', p);
        n++;
      } catch (err) { fails.push(`${name(p)}: ${err.message}`); }
    }
    try { await binSave(items); } catch (err) { fails.push('Bin list: ' + err.message); }
    saveQueueSoon();
    rebuild();
    Now.update();
    if (fails.length) toast(`${fails.length} couldn't be moved: ${fails[0]}`, 'err', 6000);
    else toast(n === 1 ? 'Moved to bin' : `${n} files moved to bin`, 'ok');
  }
  async function restoreFromBin(entries) {
    const items = await binLoad();
    const fails = [], back = [];
    for (const it of entries) {
      try {
        const ex = await Native.call('exists', { paths: [it.from] });
        if (ex[0]) throw new Error('a file with that name is back in its folder');
        await Native.call('move', { from: it.bin, to: it.from, copy: false, overwrite: false });
        back.push(it.from);
        const k = items.findIndex(x => x.bin === it.bin);
        if (k >= 0) items.splice(k, 1);
      } catch (err) { fails.push(`${name(it.from)}: ${err.message}`); }
    }
    await binSave(items).catch(() => {});
    if (back.length) await readMany(back, 'Restoring');
    if (fails.length) toast(`${fails.length} couldn't be restored: ${fails[0]}`, 'err', 6000);
    else if (back.length) toast(back.length === 1 ? 'Restored' : `${back.length} files restored`, 'ok');
  }
  async function purgeBin(entries, all) {
    const items = await binLoad();
    const list = all ? items.slice() : entries;
    let n = 0;
    for (const it of list) {
      try { await Native.call('delete', { path: it.bin }); n++; } catch (err) { /* already gone */ }
      const k = items.findIndex(x => x.bin === it.bin);
      if (k >= 0) items.splice(k, 1);
    }
    await binSave(items).catch(() => {});
    toast(n === 1 ? 'Deleted permanently' : `${n} files deleted permanently`, 'ok');
  }
  async function binSheet() {
    const items = await binLoad();
    const total = items.reduce((a, x) => a + (x.size || 0), 0);
    const ago = t => { const d = (Date.now() - t) / 86400000; return d < 1 ? 'today' : d < 2 ? 'yesterday' : Math.floor(d) + ' days ago'; };
    const s = sheet(`Bin · ${items.length} file${items.length === 1 ? '' : 's'}`, [
      items.length ? h('p.muted.small', null, `${Core.fmtSize(total)} · Files stay here until you empty the bin. Restoring puts a file back in its original folder.`) : h('div.empty', null, 'The bin is empty.'),
      h('div.binlist', null, items.map(it => h('div.binrow', null,
        h('div.tmeta', null, h('div.t1', null, it.title || name(it.from)), h('div.t2', null, [it.artist, it.album].filter(Boolean).join(' · ') + ` · deleted ${ago(it.t)}`), h('div.t2.mono', null, it.from.replace(settings.root, '…'))),
        h('button.btn.small', { type: 'button', onclick: async () => { s.close(); await restoreFromBin([it]); binSheet(); } }, h('span', null, 'Restore')),
        h('button.icon-btn', { type: 'button', 'aria-label': 'Delete permanently', onclick: async () => { if (!(await confirmBox('Delete permanently?', `“${it.title || name(it.from)}” will be erased. This can’t be undone.`, 'Delete', true))) return; s.close(); await purgeBin([it]); binSheet(); } }, icon('trash')))))
    ], items.length ? [
      btn('Restore all', async () => { s.close(); await restoreFromBin(items); }, { cls: 'ghost', icon: 'undo' }),
      btn('Empty bin', async () => { if (!(await confirmBox('Empty the bin?', `${items.length} file${items.length === 1 ? '' : 's'} (${Core.fmtSize(total)}) will be erased permanently. This can’t be undone.`, 'Empty bin', true))) return; s.close(); await purgeBin(null, true); }, { cls: 'danger', icon: 'trash' })
    ] : [btn('Close', () => s.close(), { cls: 'primary' })]);
  }

  // ---------- root / startup ----------
  async function chooseRoot() {
    const p = await UI.pickFolder('Your music folder', settings.root || undefined);
    if (!p) return;
    settings.root = p; saveSettings();
    $('#rootName').textContent = Core.baseName(p) || p;
    tab('albums');
    rebuild();
    scan();
  }
  async function checkAccess() {
    if (!Native.isAndroid) return true;
    let ok = false;
    try { ok = await Native.call('hasAccess'); } catch (e) { ok = false; }
    $('#grant').hidden = ok;
    return ok;
  }

  async function restoreQueue() {
    let q = [];
    try { q = await Player.cmd('queue'); } catch (e) { q = []; }
    await Player.cmd('state').catch(() => {});
    let saved = null;
    try { saved = JSON.parse(localStorage.getItem('ap.queue') || 'null'); } catch (e) { saved = null; }
    if (Array.isArray(q) && q.length) {
      S.queue = q;
      if (saved && saved.orig) S.origQueue = saved.orig;
      if (saved && saved.kind) S.queueKind = saved.kind;
    } else if (saved && saved.q && saved.q.length) {
      S.queue = saved.q.filter(p => S.by.has(p));
      S.origQueue = saved.orig || null;
      S.queueKind = saved.kind || 'list';
      if (S.queue.length) {
        const idx = Math.max(0, Math.min(S.queue.length - 1, S.queue.indexOf(saved.q[saved.idx]) >= 0 ? S.queue.indexOf(saved.q[saved.idx]) : 0));
        await Player.cmd('setQueue', { items: S.queue.map(itemFor), index: idx, pos: saved.pos || 0, play: false }).catch(() => {});
      }
    }
    Player.cmd('repeat', { mode: settings.repeat | 0 }).catch(() => {});
    sendEq();
    Now.update();
  }

  async function init() {
    // phone: < 680 · unfolded upright: 680–1099 (full-width library + mini player) · wide: ≥ 1100 (side menu + now-playing panel)
    const layoutCls = () => { document.body.classList.toggle('wide', innerWidth >= 1100); document.body.classList.toggle('mid', innerWidth >= 680 && innerWidth < 1100); };
    layoutCls();
    // the keyboard opening only changes the height: redrawing then would steal the cursor from the search box and make the keyboard bounce
    let lastW = innerWidth;
    window.addEventListener('resize', () => {
      const widthChanged = innerWidth !== lastW; lastW = innerWidth;
      layoutCls();
      if (widthChanged && ['albums', 'artist', 'search'].includes(S.view.name)) renderView(true); else redrawBlocks();
      Now.layout();
    });
    $('#tabs').replaceChildren(...TABS.map(([id, l, ic]) => h('button.tabbtn', { type: 'button', 'data-tab': id, onclick: () => tab(id) }, icon(ic), h('span', null, l))));
    $('#side').append(...TABS.map(([id, l, ic]) => h('button.sidebtn', { type: 'button', 'data-tab': id, onclick: () => tab(id) }, icon(ic), h('span', null, l))),
      h('div.sidesect', null, 'Smart lists'), ...SMART.slice(0, 6).map(x => h('button.sidebtn.small', { type: 'button', onclick: () => { tab('playlists'); go({ name: 'list', id: 'smart:' + x.id }); } }, h('span', null, x.name))));
    $('#searchBtn').onclick = () => (S.view.name === 'search' ? null : go({ name: 'search', q: '' }));
    $('#settingsBtn').onclick = () => Sheets.settings();
    $('#rootBtn').onclick = chooseRoot;
    $('#grantBtn').onclick = () => Native.call('requestAccess');
    setupContent();
    Now.init();
    const [files, stats, pls] = await Promise.all([DB.getAll('files'), DB.getAll('stats'), DB.getAll('playlists')]);
    files.forEach(e => S.by.set(e.p, e));
    stats.forEach(s => S.stats.set(s.p, s));
    S.playlists = pls || [];
    $('#rootName').textContent = settings.root ? Core.baseName(settings.root) : 'Choose folder';
    rebuildNow();
    drawTabs();
    await restoreQueue();
    ready = true;
    await checkHandback();
    await checkOpen();
    const ok = await checkAccess();
    if (ok && settings.root) scan({ quiet: true });
    setInterval(() => { if (document.visibilityState === 'visible') Player.cmd('state').catch(() => {}); }, 1000);
    setInterval(() => { drainHistory(); saveQueueSoon(); }, 15000);
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') { Player.cmd('state').catch(() => {}); drainHistory(); } });
  }

  let lastId = null;
  window.App = {
    S, deleteFiles, binSheet, scan, readMany, rebuild, renderView, go, back, tab, playList, playNext, addQueue, setShuffle, sendGains, sendEq, itemFor, gainFor,
    isFav, toggleFav, addToPlaylist, exportM3U, trackMenu, openTagForge, saveQueueSoon, artBytes, cover, thumbImg, albumKey, chooseRoot, drainHistory,
    onState(st) {
      if (st.id !== lastId) { lastId = st.id; $$('.trow').forEach(r => r.classList.toggle('cur', r.dataset.p === st.id)); if (S.view.list) renderView(true); drainHistory(); }
      $$('.eqbars').forEach(b => b.classList.toggle('on', !!st.playing));
      Now.onState(st);
    },
    onBack() {
      const top = UI.topSheet();
      if (top) { top.close(); return true; }
      if (document.querySelector('.progress')) return true;
      if (Now.isOpen()) { Now.close(); return true; }
      return back();
    },
    // coming back to the app (e.g. from TagForge): pick up changed tags and artwork straight away
    async onResume() {
      await checkHandback();
      await checkOpen();
      const ok = await checkAccess();
      if (ok && settings.root && Date.now() - lastScan > 4000) scan({ quiet: true });
      Player.cmd('state').catch(() => {}); drainHistory();
    }
  };
  document.addEventListener('DOMContentLoaded', init);
})();
