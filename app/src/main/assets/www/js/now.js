/* Now playing (full screen + side panel + mini bar), waveform, and the player sheets */
(function () {
  'use strict';
  const { h, $, $$, icon, btn, toast, sheet, confirmBox, settings, saveSettings, DB, seg } = UI;
  const S = () => App.S;
  const cur = () => { const st = Player.st; return st.id ? S().by.get(st.id) : null; };
  const fmtMs = ms => Core.fmtDur((ms || 0) / 1000) || '0:00';

  // ---------- artwork ----------
  let artCache = { k: null, url: null, tint: null, tag: null };
  async function currentArt(e) {
    const k = e ? e.p + '|' + e.mtime : null;
    if (artCache.k === k) return artCache;
    if (artCache.url) URL.revokeObjectURL(artCache.url);
    artCache = { k, url: null, tint: null, tag: null };
    if (!e) return artCache;
    try {
      const b = await App.artBytes(e);
      if (artCache.k !== k) return artCache;
      artCache.tag = b.tag || null;
      if (b.data) {
        artCache.url = URL.createObjectURL(new Blob([b.data], { type: b.mime }));
        try {
          const bm = await createImageBitmap(new Blob([b.data], { type: b.mime }), { resizeWidth: 8, resizeHeight: 8 });
          const c = document.createElement('canvas'); c.width = 8; c.height = 8;
          const x = c.getContext('2d'); x.drawImage(bm, 0, 0);
          const d = x.getImageData(0, 0, 8, 8).data;
          let r = 0, g = 0, bl = 0;
          for (let i = 0; i < d.length; i += 4) { r += d[i]; g += d[i + 1]; bl += d[i + 2]; }
          r /= 64; g /= 64; bl /= 64;
          artCache.tint = `${Math.round(r)}, ${Math.round(g)}, ${Math.round(bl)}`;
        } catch (er) { /* no tint */ }
      }
    } catch (er) { /* no art */ }
    return artCache;
  }

  // ---------- waveform ----------
  const waves = new Map();
  let waveBusy = null;
  async function getWave(e) {
    const k = e.p + '|' + e.mtime;
    if (waves.has(k)) return waves.get(k);
    let w = await DB.get('waves', k);
    if (!w && e.size && e.size < 40 * 1048576 && waveBusy !== k) {
      waveBusy = k;
      try {
        const r = await fetch(Native.rawUrl(e.p));
        const buf = await r.arrayBuffer();
        const ctx = new OfflineAudioContext(1, 1, 44100);
        const ab = await ctx.decodeAudioData(buf);
        const N = 180, ch = ab.getChannelData(0), step = Math.max(1, Math.floor(ch.length / N));
        const pk = [];
        for (let i = 0; i < N; i++) {
          let s = 0, n = 0;
          for (let j = i * step; j < (i + 1) * step && j < ch.length; j += 16) { s += ch[j] * ch[j]; n++; }
          pk.push(Math.sqrt(s / Math.max(1, n)));
        }
        const mx = Math.max(...pk) || 1;
        w = pk.map(v => Math.round((v / mx) * 100) / 100);
        DB.put('waves', w, k);
      } catch (er) { w = null; }
      waveBusy = null;
    }
    if (w) { if (waves.size > 200) waves.delete(waves.keys().next().value); waves.set(k, w); }
    return w;
  }
  function drawWave(cv, peaks, frac, st, preview) {
    const dpr = window.devicePixelRatio || 1;
    const W = cv.clientWidth, H = cv.clientHeight;
    if (!W || !H) return;
    if (cv.width !== Math.round(W * dpr)) { cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr); }
    const x = cv.getContext('2d');
    x.setTransform(dpr, 0, 0, dpr, 0, 0);
    x.clearRect(0, 0, W, H);
    const n = Math.max(24, Math.min(180, Math.floor(W / 4.2)));
    const bw = W / n;
    const dur = st.dur || 1;
    const a = st.loopA >= 0 ? st.loopA / dur : -1, b = st.loopB > 0 ? st.loopB / dur : -1;
    for (let i = 0; i < n; i++) {
      const v = peaks ? peaks[Math.floor(i / n * peaks.length)] : 0.22;
      const bh = Math.max(3, (0.12 + 0.88 * v) * H);
      const fx = (i + 0.5) / n;
      const inLoop = a >= 0 && fx >= a && (b < 0 || fx <= b);
      x.fillStyle = fx <= frac ? '#f0a33a' : (preview != null && fx <= preview ? 'rgba(240,163,58,.45)' : inLoop ? '#4b5260' : '#2f3540');
      const r = Math.min(2, bw * 0.3);
      const xx = i * bw + bw * 0.18, ww = bw * 0.64, yy = (H - bh) / 2;
      x.beginPath();
      if (x.roundRect) x.roundRect(xx, yy, ww, bh, r); else x.rect(xx, yy, ww, bh);
      x.fill();
    }
    [a, b].forEach(m => { if (m >= 0) { x.fillStyle = '#ffbf66'; x.fillRect(m * W - 1, 0, 2, H); } });
  }

  // ---------- views (built once, updated in place) ----------
  const views = [];
  function npView(kind) {
    const q = {};
    const el = h('div.npv.' + kind, null,
      kind === 'full' ? h('div.nptop', null,
        h('button.icon-btn', { type: 'button', 'aria-label': 'Close player', onclick: () => Now.close() }, icon('down')),
        h('div.npfrom', null, h('div.k', null, 'Playing from'), q.from = h('div.v')),
        h('button.icon-btn', { type: 'button', 'aria-label': 'More options', onclick: () => moreMenu() }, icon('more'))) : h('div.npk', null, 'Now playing'),
      q.art = h('div.npart', null, h('div.noart', null, icon('music', 'big'))),
      h('div.nptitle', null,
        h('div.tm', null, q.title = h('h2', null, 'Nothing playing'), q.artist = h('button.alink', { type: 'button' }, '')),
        q.fav = h('button.icon-btn.fav', { type: 'button', 'aria-label': 'Favourite', onclick: () => { const e = cur(); if (e) { App.toggleFav(e.p); Now.update(); } } }, icon('heart'))),
      q.chips = h('div.npchips'),
      h('div.npseek', null,
        q.cv = h('canvas.wave', { role: 'slider', 'aria-label': 'Seek', tabindex: '0' }),
        h('div.nptimes', null, q.t0 = h('span', null, '0:00'), q.mid = h('span.mid'), q.t1 = h('span', null, '0:00'))),
      h('div.npctl', null,
        q.shuf = h('button.icon-btn.c2', { type: 'button', 'aria-label': 'Shuffle', onclick: () => App.setShuffle(!settings.shuffle) }, icon('shuffle')),
        h('button.icon-btn.c1', { type: 'button', 'aria-label': 'Previous track', onclick: () => Player.cmd('prev') }, icon('prev')),
        q.play = h('button.playbtn', { type: 'button', 'aria-label': 'Play', onclick: () => Player.cmd('toggle') }, icon('playf')),
        h('button.icon-btn.c1', { type: 'button', 'aria-label': 'Next track', onclick: () => Player.cmd('next') }, icon('next')),
        q.rep = h('button.icon-btn.c2', { type: 'button', 'aria-label': 'Repeat', onclick: cycleRepeat }, icon('repeat'))),
      kind === 'full' ? q.next = h('div.upnext', null) : null,
      kind === 'panel' ? h('div.panelacts', null,
        btn('Lyrics', () => Sheets.lyrics(), { icon: 'lyrics', cls: 'small ghost' }),
        btn('Sound', () => Sheets.sound(), { icon: 'sliders', cls: 'small ghost' }),
        h('button.icon-btn', { type: 'button', 'aria-label': 'More options', onclick: () => moreMenu() }, icon('more'))) : null,
      kind === 'panel' ? h('div.qhead', null, h('span', null, 'Up next'), h('button.linkbtn', { type: 'button', onclick: () => Sheets.queue() }, 'Queue')) : null,
      kind === 'panel' ? q.qlist = h('div.qlist') : null);
    q.artist.onclick = () => { const e = cur(); if (e) { Now.close(); App.go({ name: 'artist', artist: e.f.albumartist || e.f.artist }); } };
    q.from && (q.from.onclick = null);
    // seeking
    let drag = null;
    const fracAt = ev => { const r = q.cv.getBoundingClientRect(); return Math.max(0, Math.min(1, (ev.clientX - r.left) / r.width)); };
    q.cv.addEventListener('pointerdown', ev => { if (!Player.st.dur) return; q.cv.setPointerCapture(ev.pointerId); drag = fracAt(ev); paint(); });
    q.cv.addEventListener('pointermove', ev => { if (drag == null) return; drag = fracAt(ev); q.mid.textContent = fmtMs(drag * Player.st.dur); paint(); });
    const end = ev => { if (drag == null) return; const f = drag; drag = null; Player.cmd('seek', { ms: Math.round(f * Player.st.dur) }); };
    q.cv.addEventListener('pointerup', end);
    q.cv.addEventListener('pointercancel', () => { drag = null; });
    q.cv.addEventListener('keydown', ev => { if (ev.key === 'ArrowRight' || ev.key === 'ArrowLeft') { Player.cmd('seek', { ms: Math.max(0, Player.pos() + (ev.key === 'ArrowRight' ? 10000 : -10000)) }); ev.preventDefault(); } });
    const paint = () => { const st = Player.st; const fr = st.dur ? Player.pos() / st.dur : 0; drawWave(q.cv, q.peaks, fr, st, drag); };
    q.paint = paint;
    q.el = el;
    q.kind = kind;
    views.push(q);
    return el;
  }

  function cycleRepeat() {
    settings.repeat = ((settings.repeat | 0) + 1) % 3; saveSettings();
    Player.cmd('repeat', { mode: settings.repeat });
    toast(['Repeat off', 'Repeat queue', 'Repeat this track'][settings.repeat]);
  }

  function chipsFor(e) {
    if (!e) return [];
    const out = [];
    out.push(h('span.chip.dim', null, e.fmt + (e.vbr ? ' · VBR' : '')));
    const parts = [e.kbps ? e.kbps + ' kbps' : '', e.sr ? (e.sr / 1000).toFixed(1).replace(/\.0$/, '') + ' kHz' : ''].filter(Boolean).join(' · ');
    if (parts) out.push(h('span.chip.dim', null, parts));
    if (settings.rgMode !== 'off' && (e.rgT != null || e.rgA != null)) { const g = App.gainFor(e); out.push(h('span.chip.dim', null, `RG ${g > 0 ? '+' : ''}${g.toFixed(1)} dB`)); }
    if (e.f.status) out.push(h('span.chip.st', { 'data-st': e.f.status.toLowerCase() }, e.f.status));
    return out;
  }

  let metaFor = null;
  async function update() {
    const e = cur();
    const st = Player.st;
    const S0 = S();
    const has = !!e;
    document.body.classList.toggle('hasplayer', S0.queue.length > 0 || !!st.count);
    // mini
    const mini = $('#mini');
    if (mini) {
      $('.mt1', mini).textContent = has ? (e.f.title || Core.stripExt(Core.baseName(e.p))) : 'Nothing playing';
      $('.mt2', mini).textContent = has ? [e.f.artist, e.f.album].filter(Boolean).join(' · ') : '';
      $('.mthumb', mini).replaceChildren(App.cover(e, 'sm'));
    }
    const nextP = S0.queue[(st.idx | 0) + 1];
    const nx = nextP ? S0.by.get(nextP) : null;
    for (const q of views) {
      q.title.textContent = has ? (e.f.title || Core.stripExt(Core.baseName(e.p))) : 'Nothing playing';
      q.artist.textContent = has ? [e.f.artist, e.f.subtitle || e.f.remixer].filter(Boolean).join(' · ') : '';
      q.chips.replaceChildren(...chipsFor(e));
      const fav = has && App.isFav(e.p);
      q.fav.replaceChildren(icon(fav ? 'heartf' : 'heart'));
      q.fav.classList.toggle('on', fav);
      if (q.from) {
        const al = has ? S0.albumBy.get(App.albumKey(e)) : null;
        q.from.textContent = S0.queueKind === 'album' && al ? al.title : (has ? `Queue · ${(st.idx | 0) + 1} of ${S0.queue.length}` : '');
      }
      if (q.next) {
        q.next.replaceChildren(
          nx ? App.cover(nx, 'xs') : h('div.cover.xs'),
          h('div.tmeta', null, h('div.k', null, nx ? 'UP NEXT' + (settings.repeat === 2 ? ' · REPEATING TRACK' : '') : 'END OF QUEUE'), h('div.t1', null, nx ? (nx.f.title || Core.baseName(nx.p)) : '—')),
          h('button.icon-btn', { type: 'button', 'aria-label': 'Lyrics', onclick: () => Sheets.lyrics() }, icon('lyrics')),
          h('button.icon-btn', { type: 'button', 'aria-label': 'Queue', onclick: () => Sheets.queue() }, icon('queue')));
      }
      if (q.qlist) {
        const i0 = (st.idx | 0) + 1;
        q.qlist.replaceChildren(...S0.queue.slice(i0, i0 + 30).map((p, j) => {
          const x = S0.by.get(p) || { f: {}, p };
          return h('button.qrow', { type: 'button', onclick: () => Player.cmd('skipTo', { index: i0 + j }) }, h('span.t1', null, x.f.title || Core.baseName(p)), h('span.t2', null, Core.fmtDur(x.dur)));
        }), S0.queue.length > i0 + 30 ? h('div.muted.small.pad', null, `+ ${S0.queue.length - i0 - 30} more`) : null);
      }
    }
    onState(st);
    // art + waveform (async)
    const key = e ? e.p + '|' + e.mtime : null;
    if (metaFor === key) return;
    metaFor = key;
    const art = await currentArt(e);
    if (metaFor !== key) return;
    for (const q of views) {
      q.art.replaceChildren(art.url ? h('img', { src: art.url, alt: '' }) : h('div.noart', null, icon('music', 'big')));
      q.el.style.setProperty('--tint', art.tint || '240, 163, 58');
      q.peaks = null; q.paint();
    }
    if (e) {
      const w = await getWave(e);
      if (metaFor !== key) return;
      for (const q of views) { q.peaks = w; q.paint(); }
    }
  }

  let raf = null;
  function onState(st) {
    for (const q of views) {
      q.play.replaceChildren(icon(st.playing ? 'pausef' : 'playf'));
      q.play.setAttribute('aria-label', st.playing ? 'Pause' : 'Play');
      q.shuf.classList.toggle('on', !!settings.shuffle);
      q.rep.classList.toggle('on', (settings.repeat | 0) > 0);
      q.rep.replaceChildren(icon(settings.repeat === 2 ? 'repeat1' : 'repeat'));
      q.t1.textContent = fmtMs(st.dur);
      q.mid.textContent = st.loopA >= 0 ? `A–B ${fmtMs(st.loopA)}–${st.loopB > 0 ? fmtMs(st.loopB) : '…'}` : st.sleepMode ? 'Sleep ' + (st.sleepMode === 'time' ? 'in ' + Math.ceil(st.sleepLeft / 60000) + ' min' : st.sleepMode === 'track' ? 'after this track' : 'after this album') : (st.err ? 'Playback error' : '');
    }
    const mp = $('#mini .mplay');
    if (mp) { mp.replaceChildren(icon(st.playing ? 'pausef' : 'playf')); mp.setAttribute('aria-label', st.playing ? 'Pause' : 'Play'); }
    if (st.err && st.err !== onState.lastErr) { onState.lastErr = st.err; toast('Can\u2019t play this file: ' + st.err, 'err', 4000); }
    if (!raf) tick();
  }
  function tick() {
    raf = requestAnimationFrame(() => {
      raf = null;
      const st = Player.st;
      const pos = Player.pos();
      for (const q of views) { if (q.el.offsetParent || q.kind === 'full' && Now.isOpen()) { q.t0.textContent = fmtMs(pos); q.paint(); } }
      const bar = $('#mini .mprog i');
      if (bar) bar.style.width = (st.dur ? pos / st.dur * 100 : 0) + '%';
      if (st.playing) setTimeout(tick, 250);
    });
  }

  function moreMenu() {
    const e = cur();
    const item = (ic, label, fn) => h('button.menu-item', { type: 'button', onclick: () => { s.close(); fn(); } }, icon(ic), h('span', null, label));
    const al = e ? S().albumBy.get(App.albumKey(e)) : null;
    const s = sheet('Options', [
      item('moon', 'Sleep timer', () => Sheets.sleep()),
      item('loop', 'A–B repeat', () => Sheets.loop()),
      item('sliders', 'Sound & equaliser', () => Sheets.sound()),
      item('lyrics', 'Lyrics', () => Sheets.lyrics()),
      item('queue', 'Queue', () => Sheets.queue()),
      e ? item('list', 'Add to playlist…', () => App.addToPlaylist([e.p])) : null,
      al ? item('disc', 'Go to album', () => { Now.close(); App.go({ name: 'album', key: al.key }); }) : null,
      e ? item('info', 'File info', () => Sheets.fileInfo(e.p)) : null,
      e ? item('edit', 'Edit tags in TagForge', () => App.openTagForge([e.p])) : null,
      e ? item('trash', 'Delete file…', () => App.deleteFiles([e.p])) : null
    ], null, { small: true });
  }

  const Now = {
    init() {
      $('#panel').append(npView('panel'));
      $('#np').append(npView('full'));
      const mini = $('#mini');
      mini.append(
        h('div.mprog', null, h('i')),
        h('button.mbody', { type: 'button', onclick: () => Now.open(), 'aria-label': 'Open now playing' }, h('div.mthumb'), h('div.tmeta', null, h('div.mt1.t1', null, 'Nothing playing'), h('div.mt2.t2'))),
        h('button.icon-btn.mplay', { type: 'button', 'aria-label': 'Play', onclick: () => Player.cmd('toggle') }, icon('playf')),
        h('button.icon-btn', { type: 'button', 'aria-label': 'Next track', onclick: () => Player.cmd('next') }, icon('next')));
      // swipe down to close full player
      let y0 = null;
      const np = $('#np');
      np.addEventListener('touchstart', ev => { if (ev.target.closest('canvas,input,.sheet')) return; y0 = ev.touches[0].clientY; }, { passive: true });
      np.addEventListener('touchend', ev => { if (y0 != null && ev.changedTouches[0].clientY - y0 > 110) Now.close(); y0 = null; });
      Now.update();
    },
    update,
    onState: st => { onState(st); if (st.id !== Now._id || st.count !== Now._count) { Now._id = st.id; Now._count = st.count; update(); } },
    refreshMeta() { metaFor = null; update(); },
    open() { $('#np').classList.add('open'); document.body.classList.add('npopen'); setTimeout(() => views.forEach(q => q.paint()), 30); },
    close() { $('#np').classList.remove('open'); document.body.classList.remove('npopen'); },
    isOpen() { return $('#np').classList.contains('open'); },
    layout() { views.forEach(q => q.paint()); }
  };
  window.Now = Now;

  // ---------- sheets ----------
  const Sheets = {
    queue() {
      const S0 = S();
      const st = Player.st;
      const list = h('div.queuelist');
      const draw = () => {
        const idx = Player.st.idx | 0;
        const from = Math.max(0, idx - 3);
        const total = S0.queue.reduce((a, p) => a + ((S0.by.get(p) || {}).dur || 0), 0);
        s.el.querySelector('h2').textContent = `Queue · ${S0.queue.length} track${S0.queue.length === 1 ? '' : 's'} · ${Core.fmtDur(total)}`;
        list.replaceChildren(...S0.queue.slice(from, from + 400).map((p, j) => {
          const i = from + j;
          const x = S0.by.get(p) || { f: {}, p };
          return h('div.qitem' + (i === idx ? '.cur' : i < idx ? '.past' : ''), null,
            h('button.qmain', { type: 'button', onclick: () => { Player.cmd('skipTo', { index: i }); setTimeout(draw, 300); } },
              App.cover(x, 'xs'), h('div.tmeta', null, h('div.t1', null, x.f.title || Core.baseName(p)), h('div.t2', null, x.f.artist || ''))),
            i > idx ? h('button.icon-btn', { type: 'button', 'aria-label': 'Play next', title: 'Play next', onclick: async () => { const cur = Player.st.idx | 0; if (i === cur + 1) return; S0.queue.splice(cur + 1, 0, S0.queue.splice(i, 1)[0]); await Player.cmd('move', { from: i, to: cur + 1 }); App.saveQueueSoon(); draw(); Now.update(); } }, icon('playf')) : null,
            i !== idx ? h('button.icon-btn', { type: 'button', 'aria-label': 'Remove from queue', onclick: async () => { S0.queue.splice(i, 1); await Player.cmd('remove', { index: i }); App.saveQueueSoon(); draw(); Now.update(); } }, icon('x')) : null);
        }), S0.queue.length > from + 400 ? h('div.muted.pad', null, `…and ${S0.queue.length - from - 400} more`) : null);
      };
      const s = sheet('Queue', [list], [
        btn('Save as playlist', () => App.addToPlaylist(S0.queue.slice()), { icon: 'list', cls: 'ghost' }),
        btn('Clear', async () => { if (!(await confirmBox('Clear the queue?', 'Playback stops and the queue is emptied.', 'Clear'))) return; S0.queue = []; S0.origQueue = null; await Player.cmd('clear'); App.saveQueueSoon(); s.close(); Now.update(); }, { icon: 'trash', cls: 'ghost' })
      ]);
      draw();
      setTimeout(() => { const c = list.querySelector('.cur'); if (c) c.scrollIntoView({ block: 'center' }); }, 60);
    },

    async lyrics() {
      const e = cur();
      const box = h('div.lyrics', null, h('div.muted', null, 'Loading…'));
      const s = sheet(e ? (e.f.title || 'Lyrics') : 'Lyrics', [box], null, { onClose: () => clearInterval(timer) });
      let timer = null;
      if (!e) { box.replaceChildren(h('div.muted', null, 'Nothing playing.')); return; }
      let text = '';
      try {
        if (e.fmt === 'MP3') { const art = await currentArt(e); const tag = art.tag || (await App.artBytes(e)).tag; text = tag ? ID3.getField(tag, 'lyrics') : ''; }
      } catch (er) { text = ''; }
      let lrc = '';
      try { lrc = await Native.call('readText', { path: e.p.replace(/\.[^.\/]+$/, '.lrc') }); } catch (er) { lrc = ''; }
      const src = lrc || text;
      const lines = [];
      src.split(/\r?\n/).forEach(l => {
        const ts = [...l.matchAll(/\[(\d+):(\d+(?:\.\d+)?)\]/g)];
        const body = l.replace(/\[[^\]]*\]/g, '').trim();
        if (ts.length) ts.forEach(m => lines.push({ t: (+m[1] * 60 + +m[2]) * 1000, s: body }));
        else if (!/^\[[a-z]+:/i.test(l)) lines.push({ t: -1, s: l });
      });
      const synced = lines.some(x => x.t >= 0);
      if (synced) lines.sort((a, b) => a.t - b.t);
      if (!src.trim()) { box.replaceChildren(h('div.muted', null, 'No lyrics in this file. Add them in TagForge (More fields → Lyrics) or put a .lrc file with the same name next to the track.')); return; }
      const els = lines.map(x => h('p' + (synced ? '.sync' : ''), { onclick: synced && x.t >= 0 ? () => Player.cmd('seek', { ms: x.t }) : null }, x.s || '\u00a0'));
      box.replaceChildren(synced ? h('div.muted.small', null, 'Synced lyrics · tap a line to jump') : null, ...els);
      if (synced) {
        let last = -1;
        timer = setInterval(() => {
          const p = Player.pos();
          let k = -1;
          for (let i = 0; i < lines.length; i++) if (lines[i].t >= 0 && lines[i].t <= p + 200) k = i;
          if (k !== last) { if (els[last]) els[last].classList.remove('on'); if (els[k]) { els[k].classList.add('on'); els[k].scrollIntoView({ block: 'center', behavior: 'smooth' }); } last = k; }
        }, 300);
      }
    },

    sound() {
      const PRESETS = {
        Flat: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0], Warm: [4, 3.5, 2.5, 1, 0, -0.5, -1, 0.5, 1.5, 2], 'Bass boost': [6, 5, 4, 2, 0.5, 0, 0, 0, 0, 0],
        Vocal: [-2, -1.5, -0.5, 1, 2.5, 3, 2.5, 1, 0, -1], Treble: [0, 0, 0, 0, 0, 1, 2, 3.5, 4.5, 5], Loudness: [5, 4, 2, 0, -1, -1, 0, 1.5, 3, 4], 'Late night': [3, 2.5, 1.5, 0.5, 0, 0, -0.5, -1.5, -2.5, -3]
      };
      const F = ['31', '62', '125', '250', '500', '1k', '2k', '4k', '8k', '16k'];
      const all = () => Object.assign({}, PRESETS, settings.customEq || {});
      const sliders = h('div.eqs');
      const presetRow = h('div.chips');
      const badge = h('span.badge');
      const send = () => { saveSettings(); App.sendEq(); badge.textContent = settings.eqOn ? 'On · ' + settings.eqPreset : 'Off'; badge.className = 'badge' + (settings.eqOn ? '.on' : ''); badge.classList.toggle('on', !!settings.eqOn); };
      const drawPresets = () => presetRow.replaceChildren(...Object.keys(all()).map(n => h('button.chip' + (settings.eqPreset === n ? '.on' : ''), { type: 'button', onclick: () => { settings.eq = all()[n].slice(); settings.eqPreset = n; settings.eqOn = true; onSw.checked = true; drawSliders(); drawPresets(); send(); } }, n)),
        h('button.chip', { type: 'button', onclick: () => { const n = prompt('Name this preset'); if (!n || !n.trim()) return; settings.customEq = Object.assign({}, settings.customEq, { [n.trim()]: settings.eq.slice() }); settings.eqPreset = n.trim(); drawPresets(); send(); } }, icon('plus'), ' Save'));
      const drawSliders = () => sliders.replaceChildren(...F.map((f, i) => h('label.eqband', null,
        h('span.db', null, (settings.eq[i] > 0 ? '+' : '') + (+settings.eq[i]).toFixed(1).replace(/\.0$/, '')),
        h('input', { type: 'range', min: '-12', max: '12', step: '0.5', value: String(settings.eq[i]), 'aria-label': f + ' Hz', oninput: ev => { settings.eq[i] = +ev.target.value; settings.eqPreset = 'Custom'; settings.eqOn = true; onSw.checked = true; ev.target.previousSibling.textContent = (settings.eq[i] > 0 ? '+' : '') + settings.eq[i]; drawPresets(); send(); } }),
        h('span.f', null, f))));
      const onSw = h('input', { type: 'checkbox', checked: !!settings.eqOn, onchange: ev => { settings.eqOn = ev.target.checked; send(); } });
      drawSliders(); drawPresets(); send();
      const rgSeg = seg([['off', 'Off'], ['track', 'Track'], ['album', 'Album'], ['smart', 'Smart']], settings.rgMode, v => { settings.rgMode = v; saveSettings(); App.sendGains(); Now.update(); });
      const pre = h('input', { type: 'range', min: '-6', max: '6', step: '0.5', value: String(settings.preamp || 0), oninput: ev => { settings.preamp = +ev.target.value; preL.textContent = (settings.preamp > 0 ? '+' : '') + settings.preamp + ' dB'; saveSettings(); App.sendGains(); } });
      const preL = h('span.muted.small', null, ((settings.preamp || 0) > 0 ? '+' : '') + (settings.preamp || 0) + ' dB');
      const out = h('div.t2', null, '…');
      Native.call('output').then(o => (out.textContent = `${o.name}${o.kind && o.kind !== o.name ? ' · ' + o.kind : ''}`)).catch(() => (out.textContent = 'Unknown'));
      sheet('Sound', [
        h('div.card2', null, h('div.rowsb', null, h('div.t1b', null, 'Equaliser'), h('label.switch', null, onSw, h('span'))), h('div.rowsb', null, badge), sliders, presetRow,
          h('p.muted.small', null, 'Boosts lower the overall level automatically so loud tracks don\u2019t distort.')),
        h('div.card2', null,
          h('div.rowsb', null, h('div', null, h('div.t1b', null, 'Gapless playback'), h('div.t2', null, 'Always on — live albums and DJ mixes play seamlessly')), h('span.badge.on', null, 'On')),
          h('div.t1b.mt', null, 'ReplayGain'), rgSeg,
          h('p.muted.small', null, 'Smart uses album gain when you play a whole album and track gain for mixed queues. Files without ReplayGain tags play as they are.'),
          h('div.rowsb.mt', null, h('div.t1b', null, 'Pre-amp'), preL), pre),
        h('div.card2', null, h('div.rowsb', null, h('div', null, h('div.t1b', null, 'Output'), out))),
        h('button.card2.rowbtn', { type: 'button', onclick: () => Sheets.sleep() }, h('div', null, h('div.t1b', null, 'Sleep timer'), h('div.t2', null, Player.st.sleepMode ? 'On' : 'Off')), icon('chevron'))
      ]);
    },

    sleep() {
      const st = Player.st;
      const set = async (mode, minutes) => { await Player.cmd('sleep', { mode, minutes }); s.close(); toast(mode ? (mode === 'time' ? `Stopping in ${minutes} minutes` : mode === 'track' ? 'Stopping after this track' : 'Stopping after this album') : 'Sleep timer off'); };
      const item = (label, fn, on) => h('button.menu-item' + (on ? '.on' : ''), { type: 'button', onclick: fn }, icon(on ? 'check' : 'moon'), h('span', null, label));
      const s = sheet('Sleep timer', [
        st.sleepMode ? h('p.muted', null, st.sleepMode === 'time' ? `Stopping in ${Math.ceil(st.sleepLeft / 60000)} min (fades out over the last 15 s)` : `Stopping after this ${st.sleepMode}`) : null,
        item('Off', () => set('', 0), !st.sleepMode),
        ...[15, 30, 45, 60, 90].map(m => item(`${m} minutes`, () => set('time', m), false)),
        item('End of this track', () => set('track', 0), st.sleepMode === 'track'),
        item('End of this album', () => set('album', 0), st.sleepMode === 'album')
      ], null, { small: true });
    },

    loop() {
      const st = Player.st;
      const p = Player.pos();
      const a = st.loopA, b = st.loopB;
      const s = sheet('A–B repeat', [
        h('p.muted', null, a >= 0 ? `Looping ${fmtMs(a)} – ${b > 0 ? fmtMs(b) : '(set B)'}` : 'Repeat a section: set A at the start, then B at the end.'),
        h('div.actrow', null,
          btn(`Set A here (${fmtMs(p)})`, () => { Player.cmd('loop', { a: Math.round(p), b: b > p ? b : -1 }); s.close(); }, { cls: 'primary' }),
          btn(`Set B here (${fmtMs(p)})`, () => { if (a < 0 || p <= a) { toast('Set A first, before this point', 'err'); return; } Player.cmd('loop', { a, b: Math.round(p) }); s.close(); }, { disabled: a < 0 }),
          btn('Clear', () => { Player.cmd('loop', { a: -1, b: -1 }); s.close(); }, { cls: 'ghost', disabled: a < 0 }))
      ], null, { small: true });
    },

    fileInfo(p) {
      const e = S().by.get(p);
      if (!e) return;
      const s0 = S().stats.get(p) || {};
      const row = (k, v) => v ? [h('span', null, k), h('span', null, v)] : [];
      sheet('File info', [h('div.kv', null,
        row('Title', e.f.title), row('Artist', e.f.artist), row('Album', e.f.album), row('Album artist', e.f.albumartist), row('Year', e.f.year), row('Track', e.f.track), row('Disc', e.f.disc), row('Genre', e.f.genre),
        row('Label', [e.f.label, e.f.catalog].filter(Boolean).join(' · ')), row('Status', e.f.status), row('Note', e.f.note),
        row('Format', [e.fmt, e.vbr ? 'VBR' : e.fmt === 'MP3' ? 'CBR' : '', e.kbps ? e.kbps + ' kbps' : '', e.sr ? (e.sr / 1000) + ' kHz' : '', e.ch].filter(Boolean).join(' · ')),
        row('Encoder', e.enc), row('Length', Core.fmtDur(e.dur)), row('Size', Core.fmtSize(e.size)),
        row('ReplayGain', e.rgT != null || e.rgA != null ? `track ${e.rgT != null ? e.rgT + ' dB' : '—'} · album ${e.rgA != null ? e.rgA + ' dB' : '—'}` : ''),
        row('Tags', e.ver ? 'ID3v2.' + e.ver : ''), row('Plays', s0.plays ? `${s0.plays} · last ${new Date(s0.last).toLocaleDateString()}` : ''),
        row('Path', h('span.mono', null, e.p)))], [btn('Edit tags in TagForge', () => { UI.topSheet() && UI.topSheet().close(); App.openTagForge([p]); }, { icon: 'edit' })]);
    },

    settings() {
      const s = sheet('Settings', [
        h('div.card2', null, h('div.t1b', null, 'Music folder'), h('div.mono.small', null, settings.root || 'Not chosen'),
          h('div.actrow', null, btn('Change folder', () => { s.close(); App.chooseRoot(); }, { icon: 'folder', cls: 'small' }), btn('Rescan', () => { s.close(); App.scan(); }, { icon: 'refresh', cls: 'small' }), btn('Re-read every file', () => { s.close(); App.scan({ full: true }); }, { cls: 'small ghost' })),
          h('label.ck', null, h('input', { type: 'checkbox', checked: settings.skipHidden, onchange: ev => { settings.skipHidden = ev.target.checked; saveSettings(); } }), ' Skip hidden folders (starting with .)')),
        h('button.card2.rowbtn', { type: 'button', onclick: () => { s.close(); Sheets.sound(); } }, h('div', null, h('div.t1b', null, 'Sound & equaliser'), h('div.t2', null, `EQ ${settings.eqOn ? 'on · ' + settings.eqPreset : 'off'} · ReplayGain ${settings.rgMode}`)), icon('chevron')),
        h('button.card2.rowbtn', { type: 'button', onclick: () => { s.close(); App.binSheet(); } }, h('div', null, h('div.t1b', null, 'Bin'), h('div.t2', null, 'Deleted files — restore or empty')), icon('chevron')),
        h('div.card2', null, h('div.t1b', null, 'Storage'),
          h('div.actrow', null, btn('Clear artwork cache', async () => { await DB.clear('thumbs'); toast('Artwork cache cleared'); }, { cls: 'small ghost' }), btn('Clear waveform cache', async () => { await DB.clear('waves'); toast('Waveforms cleared'); }, { cls: 'small ghost' }))),
        h('p.muted.small', null, 'Archive Player 1.3 · plays MP3, FLAC, M4A/AAC, OGG/Opus and WAV · plays, favourites and playlists are kept on this phone. Playlists can be saved as M3U files in a Playlists folder.')
      ], [btn('Done', () => s.close(), { cls: 'primary' })]);
    }
  };
  window.Sheets = Sheets;
})();
