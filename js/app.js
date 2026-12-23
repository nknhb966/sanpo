/* 画面の動き：ルート作成、散歩中の判定表示、保存 */
(function () {
  'use strict';
  const G = window.Geo, K = window.MapKit, IO = window.RouteIO;
  const $ = (id) => document.getElementById(id);
  const KEY = 'sanpo.v1', WALK = 'sanpo.walk.v1';

  /* ================= 保存データ ================= */
  const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  const blank = () => ({ id: newId(), name: '散歩ルート', points: [], updated: Date.now() });
  const SPEED = [2, 6]; // 歩く速さ(km/h)の範囲
  const defaults = { layer: 'std', tolerance: 25, speed: 4, lead: 's30', twice: true, alarm: true, voice: true, recenter: true, wake: true, track: true };
  const db = { routes: [], current: '', settings: { ...defaults }, view: null, history: [] };
  function load() {
    let raw = null;
    try {
      raw = localStorage.getItem(KEY);
      const o = raw && JSON.parse(raw);
      if (o) {
        db.routes = (o.routes || []).filter((r) => r && r.id && Array.isArray(r.points));
        db.current = o.current; db.view = o.view; db.history = o.history || [];
        // 型が合わない値は初期値にする
        for (const k in defaults) {
          const v = o.settings && o.settings[k];
          if (typeof v === typeof defaults[k]) db.settings[k] = v;
        }
        db.settings.speed = G.clamp(db.settings.speed, SPEED[0], SPEED[1]);
      }
    } catch (e) {
      try { if (raw) localStorage.setItem(KEY + '.broken', raw); } catch (_) { /* 保存領域が使えない */ }
    }
    if (!db.routes.length) db.routes.push(blank());
    if (!db.routes.some((r) => r.id === db.current)) db.current = db.routes[0].id;
  }
  let warned = false;
  function put(key, val) {
    try { localStorage.setItem(key, JSON.stringify(val)); warned = false; } catch (e) {
      if (!warned) toast('この端末に保存できませんでした。ルートはファイルで書き出してください。');
      warned = true;
    }
  }
  const KEEP_TRACKS = 50; // 通った跡を残す記録の数（新しい順）
  function save() {
    for (;;) {
      try { localStorage.setItem(KEY, JSON.stringify(db)); warned = false; return; } catch (e) {
        // 容量が足りないときは、古い記録の跡から消して保存しなおす
        const full = e.name === 'QuotaExceededError' || e.code === 22;
        const old = full && [...db.history].reverse().find((h) => h.track);
        if (!old) break;
        delete old.track; delete old.route;
      }
    }
    if (!warned) toast('この端末に保存できませんでした。ルートはファイルで書き出してください。');
    warned = true;
  }
  load();
  const S = db.settings;

  /* ================= 状態 ================= */
  let cur = db.routes.find((r) => r.id === db.current);
  let route = G.buildRoute(cur.points);
  let steps = G.directions(route);
  let rework = null; // 区間の描き直し {a: 始めの点, b: 終わりの点, pts: 新しい点}
  let mode = 'edit', selected = -1, freehand = false, sketch = null, drawn = [], mids = [];
  let undo = [], redo = [];
  let pos = null, compass = null, course = null, headingUp = false, watchId = null, lastTouch = 0;
  let walk = null, replay = null;

  const minutes = (m) => m / 1000 / S.speed * 60;
  /** 直近およそ1分の動きから求めた、実際の歩く速さ(km/h)。止まっている・測れないときは null */
  function actualSpeed() {
    const r = walk && walk.recent;
    if (!r || r.length < 2 || r[r.length - 1].t - r[0].t < 15000) return null;
    const vs = r.filter((q) => q.v !== undefined), ps = r.filter((q) => q.v === undefined);
    let v = null;
    if (vs.length >= ps.length) v = vs.reduce((s, q) => s + q.v, 0) / vs.length * 3.6;
    else if (ps.length > 1 && ps[ps.length - 1].t - ps[0].t >= 15000) {
      let d = 0;
      for (let i = 1; i < ps.length; i++) d += G.dist(ps[i - 1], ps[i]);
      v = d / ((ps[ps.length - 1].t - ps[0].t) / 1000) * 3.6;
    }
    return v !== null && v >= 1 ? v : null;
  }
  function noteSpeed(w, f) {
    if ((f.acc || 0) > 50) return;
    const t = f.t || Date.now(), r = w.recent, l = [...r].reverse().find((q) => q.v === undefined);
    // 端末が測った速さがあれば使い、なければ10m以上動いた点の間隔から求める（止まっている時の揺れを拾わない）
    if (Number.isFinite(f.speed) && f.speed >= 0) r.push({ t, v: f.speed });
    else if (!l || G.dist(l, f) >= 10) r.push({ t, lat: f.lat, lon: f.lon });
    while (r.length && t - r[0].t > 60000) r.shift();
  }
  /** 曲がり角を予告する距離(m)。s30＝その速さで30秒前、m50＝50m手前 */
  function leads() {
    const n = +String(S.lead).slice(1) || 30, v = actualSpeed() || S.speed;
    const first = Math.max(10, Math.round((S.lead[0] === 'm' ? n : v / 3.6 * n) / 5) * 5);
    return S.twice ? [first, Math.max(5, Math.round(first * 0.4 / 5) * 5)] : [first];
  }
  // 速く進むほど測位の間隔が広がるので、通過とみなす上限も合わせて延ばす
  const maxGap = () => Math.max(150, S.speed * 35);
  const trackLen = (tr) => tr.reduce((s, p, i) => (i && !p.brk ? s + G.dist(tr[i - 1], p) : s), 0);
  function clock(ms) {
    const s = Math.floor(ms / 1000), p = (v) => String(v).padStart(2, '0');
    return `${s >= 3600 ? Math.floor(s / 3600) + ':' : ''}${p(Math.floor(s / 60) % 60)}:${p(s % 60)}`;
  }

  /* ================= 共通部品 ================= */
  let toastT = 0;
  function toast(msg, label, fn) {
    const t = $('toast'), b = t.querySelector('button');
    t.querySelector('span').textContent = msg;
    b.hidden = !label; b.textContent = label || '';
    b.onclick = () => { t.hidden = true; fn(); };
    t.hidden = false;
    clearTimeout(toastT);
    toastT = setTimeout(() => { t.hidden = true; }, label ? 20000 : 5000);
  }
  function ask({ title, body = '', ok = 'OK', input }) {
    const d = $('dlgAsk');
    $('askT').textContent = title; $('askB').textContent = body; $('askOk').textContent = ok;
    $('askI').hidden = input === undefined; $('askI').value = input || '';
    d.returnValue = '';
    d.showModal();
    return new Promise((res) => {
      d.onclose = () => res(d.returnValue === 'ok' ? (input === undefined ? true : $('askI').value.trim()) : null);
    });
  }
  $('askNo').onclick = () => $('dlgAsk').close();

  /* ================= 地図 ================= */
  const map = new K.WalkMap($('map'), {
    overlay: drawOverlay,
    grab: onGrab,
    tap: onTap,
    userMove() { lastTouch = Date.now(); },
    moved() {
      $('needle').style.transform = `rotate(${-map.view.bearing}deg)`;
      $('btnLocate').setAttribute('aria-pressed', String(map.follow));
      clearTimeout(map.saveT);
      map.saveT = setTimeout(() => { const c = map.view.center; db.view = { lat: c.lat, lon: c.lon, zoom: map.view.zoom }; save(); }, 1500);
    },
  });

  function label(ctx, p, text) {
    ctx.font = '700 13px system-ui,sans-serif'; ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
    ctx.lineJoin = 'round'; ctx.lineWidth = 4; ctx.strokeStyle = '#fff'; ctx.fillStyle = K.COLOR.ink;
    ctx.strokeText(text, p.x + 13, p.y); ctx.fillText(text, p.x + 13, p.y);
  }
  function drawTrack(ctx, view, track, width, color, dash) {
    if (track.length < 2) return;
    ctx.setLineDash(dash || []);
    let part = [];
    const flush = () => { if (part.length > 1) K.strokePath(ctx, part, width, color); part = []; };
    for (const p of track) { if (p.brk) flush(); part.push(view.project(p)); }
    flush();
    ctx.setLineDash([]);
  }
  function drawMe(ctx, view, at, h, acc) {
    const p = view.project(at), rad = Math.min(600, (acc || 0) / view.metersPerPixel());
    if (rad > 14) {
      ctx.beginPath(); ctx.arc(p.x, p.y, rad, 0, 7); ctx.fillStyle = '#1259c31c'; ctx.fill();
      ctx.lineWidth = 1; ctx.strokeStyle = '#1259c366'; ctx.stroke();
    }
    ctx.save(); ctx.translate(p.x, p.y);
    if (h !== null) {
      ctx.rotate((h - view.bearing) * G.RAD);
      ctx.beginPath(); ctx.moveTo(0, -25); ctx.lineTo(10, -8); ctx.lineTo(-10, -8); ctx.closePath();
      ctx.fillStyle = K.COLOR.ink; ctx.strokeStyle = '#fff'; ctx.lineWidth = 2; ctx.fill(); ctx.stroke();
    }
    ctx.beginPath(); ctx.arc(0, 0, 11, 0, 7); ctx.fillStyle = '#fff'; ctx.fill();
    ctx.beginPath(); ctx.arc(0, 0, 8, 0, 7); ctx.fillStyle = K.COLOR.ink; ctx.fill();
    ctx.restore();
  }
  function drawOverlay(ctx, view) {
    const R = replay, r = R ? R.route : walk ? walk.route : route;
    const tk = R ? R.tracker : walk && walk.tracker;
    K.drawRoute(ctx, view, r, tk ? tk.runs() : null);
    if (R) {
      // 再生位置までの跡は濃く、その先は薄く描く
      const past = R.tr.slice(0, R.idx + 1).concat([{ ...R.pos }]);
      drawTrack(ctx, view, R.tr.slice(R.idx), 3, '#17352b55', [2, 6]);
      if (R.tracker) drawTrack(ctx, view, past, 3, K.COLOR.ink, [2, 6]);
      else drawTrack(ctx, view, past, 6, K.COLOR.done);
    } else if (walk && (S.track || walk.free)) {
      if (walk.free) drawTrack(ctx, view, walk.track, 6, K.COLOR.done);
      else drawTrack(ctx, view, walk.track, 3, K.COLOR.ink, [2, 6]);
    }
    if (sketch) K.strokePath(ctx, sketch, 5, K.COLOR.todo);

    const P = r.pts.map((p) => view.project(p)), n = P.length;
    drawn = []; mids = [];
    if (mode === 'edit' && !walk && !cur.fixed) {
      let last = null;
      P.forEach((p, i) => {
        if (p.x < -20 || p.y < -20 || p.x > view.w + 20 || p.y > view.h + 20) { last = null; return; }
        if (last && i !== selected && i !== n - 1 && Math.hypot(p.x - last.x, p.y - last.y) < 12) return;
        last = p; drawn.push(i);
      });
      ctx.lineWidth = 2;
      for (let i = 1; i < n && !rework; i++) {
        const a = P[i - 1], b = P[i];
        if (Math.hypot(a.x - b.x, a.y - b.y) < 70) continue;
        const m = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, i };
        if (m.x < 0 || m.y < 0 || m.x > view.w || m.y > view.h) continue;
        mids.push(m);
        ctx.beginPath(); ctx.arc(m.x, m.y, 5, 0, 7); ctx.fillStyle = '#ffffffd0'; ctx.fill(); ctx.strokeStyle = K.COLOR.todo; ctx.stroke();
      }
      for (const i of drawn) {
        if (i === 0 || i === n - 1) continue;
        ctx.beginPath(); ctx.arc(P[i].x, P[i].y, 6.5, 0, 7); ctx.fillStyle = '#fff'; ctx.fill();
        ctx.lineWidth = 3; ctx.strokeStyle = K.COLOR.ink; ctx.stroke();
      }
    }
    r.pts.forEach((p, i) => { if (p.memo) { if (mode !== 'edit') K.badge(ctx, P[i].x, P[i].y, 6, '', K.COLOR.ink); label(ctx, P[i], p.memo); } });
    if (n > 1) {
      const a = P[0], b = P[n - 1], same = Math.hypot(a.x - b.x, a.y - b.y) < 14;
      if (!same) K.badge(ctx, b.x, b.y, 12, 'G', K.COLOR.ink);
      K.badge(ctx, a.x, a.y, 12, same ? 'SG' : 'S', K.COLOR.ink);
    } else if (n) K.badge(ctx, P[0].x, P[0].y, 12, 'S', K.COLOR.ink);
    const ring = (q) => { ctx.beginPath(); ctx.arc(q.x, q.y, 17, 0, 7); ctx.lineWidth = 4; ctx.strokeStyle = '#f2a900'; ctx.stroke(); };
    if (selected >= 0 && P[selected]) ring(P[selected]);
    if (rework && mode === 'edit') {
      const { a, b } = rework;
      if (b !== null) {
        const lo = Math.min(a, b), hi = Math.max(a, b);
        // 置き換わる区間を薄くし、新しい道順を重ねる
        K.strokePath(ctx, G.slice(r, r.cum[lo], r.cum[hi]).map((q) => view.project(q)), 10, '#ffffffc0');
        const np = [P[lo], ...reworkPts().map((q) => view.project(q)), P[hi]];
        ctx.setLineDash([10, 6]); K.strokePath(ctx, np, 5, '#f2a900'); ctx.setLineDash([]);
        np.slice(1, -1).forEach((q) => { ctx.beginPath(); ctx.arc(q.x, q.y, 5, 0, 7); ctx.fillStyle = '#f2a900'; ctx.fill(); });
        ring(P[b]);
      }
      ring(P[a]);
    }

    if (R) drawMe(ctx, view, R.pos, R.heading, 0);
    else if (pos) drawMe(ctx, view, pos, heading(), pos.acc);
  }

  /* ================= ルート作成 ================= */
  const copy = (pts) => pts.map((p) => ({ ...p }));
  function checkpoint() { undo.push(copy(cur.points)); if (undo.length > 100) undo.shift(); redo = []; }
  function changed(keepSel) {
    if (!keepSel) selected = -1;
    cur.updated = Date.now();
    route = G.buildRoute(cur.points);
    steps = G.directions(route);
    save(); render(); map.redraw();
  }
  function edit(fn, keepSel) {
    if (cur.fixed) return;
    checkpoint(); fn(cur.points); changed(keepSel); }

  function onGrab(x, y, e) {
    if (mode !== 'edit' || walk || cur.fixed) return null;
    const reach = e.pointerType === 'mouse' ? 11 : 20;
    const hit = (list, at) => {
      let b = null, bd = reach;
      for (const k of list) { const q = at(k), d = Math.hypot(q.x - x, q.y - y); if (d < bd) { bd = d; b = k; } }
      return b;
    };
    if (rework && rework.b === null) {
      const k = hit(drawn, (j) => map.view.project(cur.points[j]));
      if (k === null) return null;
      return { move() {}, up(ux, uy, tap) { if (tap) setReworkEnd(k); }, cancel() {} };
    }
    if (rework && !freehand) return null;
    if (freehand) {
      sketch = [{ x, y }];
      return {
        move(mx, my) { sketch.push({ x: mx, y: my }); map.redraw(); },
        up(ux, uy, tap) {
          const s = sketch; sketch = null;
          if (tap) { addPoint(ux, uy); return; }
          const pts = G.simplify(s.map((q) => map.view.unproject(q.x, q.y)), Math.max(1.5, map.view.metersPerPixel() * 2.5));
          if (rework) { rework.pts.push(...pts); render(); map.redraw(); } else edit((a) => a.push(...pts));
        },
        cancel() { sketch = null; map.redraw(); },
      };
    }
    let i = hit(drawn, (k) => map.view.project(cur.points[k])), mid = null;
    if (i === null) { mid = hit(mids, (k) => k); if (!mid) return null; }
    const before = copy(cur.points);
    const restore = () => { cur.points = before; route = G.buildRoute(before); map.redraw(); };
    let moved = false;
    return {
      move(mx, my) {
        if (!moved && mid) { i = mid.i; cur.points.splice(i, 0, {}); }
        moved = true;
        Object.assign(cur.points[i], map.view.unproject(mx, my));
        route = G.buildRoute(cur.points); selected = i;
        map.redraw();
      },
      up(ux, uy, tap) {
        if (tap) {
          // 点を選んでいるときは、線の中の丸の近くでも「選んだ点のあとに足す」を優先する
          if (mid && selected >= 0) { addPoint(ux, uy); return; }
          if (mid) { const p = map.view.unproject(mid.x, mid.y); edit((a) => a.splice(mid.i, 0, p)); selected = mid.i; } else selected = selected === i ? -1 : i;
          render(); map.redraw();
          return;
        }
        undo.push(before); redo = [];
        changed(true);
      },
      cancel() { if (moved) { restore(); selected = -1; render(); } },
    };
  }
  function addPoint(x, y) {
    const p = map.view.unproject(x, y);
    if (rework) { rework.pts.push(p); render(); map.redraw(); return; }
    if (selected >= 0) { // 選んだ点のすぐあとに入れ、続けてタップすると順に挟まる
      const i = selected + 1;
      edit((a) => a.splice(i, 0, p), true);
      selected = i; render(); map.redraw();
      return;
    }
    edit((a) => a.push(p));
  }
  /** 線のすぐ近くのタップなら、その線分の番号（そこに挿入する位置）を返す */
  function nearLine(x, y) {
    const P = route.pts.map((q) => map.view.project(q));
    let best = null, bd = 14;
    for (let i = 1; i < P.length; i++) {
      const a = P[i - 1], b = P[i], dx = b.x - a.x, dy = b.y - a.y, l2 = dx * dx + dy * dy;
      const t = l2 ? G.clamp(((x - a.x) * dx + (y - a.y) * dy) / l2, 0, 1) : 0;
      const d = Math.hypot(a.x + dx * t - x, a.y + dy * t - y);
      if (d < bd) { bd = d; best = i; }
    }
    return best;
  }
  function onTap(x, y) {
    if (mode !== 'edit' || walk || cur.fixed) return false;
    if (rework && rework.b === null) { toast('描き直す区間の終わりの点をタップしてください。'); return true; }
    const i = rework || selected >= 0 ? null : nearLine(x, y);
    if (i === null) { addPoint(x, y); return true; }
    const p = map.view.unproject(x, y);
    edit((a) => a.splice(i, 0, p));
    toast('線の途中に点を追加しました。', '最後に追加する', () => {
      const k = cur.points.indexOf(p);
      if (k >= 0) edit((a) => { a.splice(k, 1); a.push(p); });
    });
    return true;
  }
  function setReworkEnd(i) {
    if (i === rework.a) { toast('始めの点とは別の点をタップしてください。'); return; }
    rework.b = i; render(); map.redraw();
  }
  /** 新しい点を、始めの点から終わりの点へ向かう順に並べる（逆向きに描いても直す） */
  function reworkPts() {
    const { a, b, pts } = rework, lo = cur.points[Math.min(a, b)], hi = cur.points[Math.max(a, b)];
    if (pts.length < 2) return pts;
    const f = pts[0], l = pts[pts.length - 1];
    return G.dist(f, lo) + G.dist(l, hi) <= G.dist(f, hi) + G.dist(l, lo) ? pts : pts.slice().reverse();
  }
  const endRework = () => { rework = null; freehand = false; render(); map.redraw(); };
  $('btnRework').onclick = () => {
    if (selected < 0) return;
    rework = { a: selected, b: null, pts: [] }; selected = -1; freehand = false; render(); map.redraw();
  };
  $('btnRwOk').onclick = () => {
    if (!rework || rework.b === null) return;
    const lo = Math.min(rework.a, rework.b), hi = Math.max(rework.a, rework.b), pts = reworkPts();
    rework = null; freehand = false;
    edit((a) => a.splice(lo + 1, hi - lo - 1, ...pts));
  };
  $('btnRwBack').onclick = () => { if (!rework) return; rework.pts.pop(); render(); map.redraw(); };
  $('btnRwFree').onclick = () => { freehand = !freehand; render(); map.redraw(); };
  $('btnRwCancel').onclick = endRework;
  $('btnCut').onclick = () => {
    if (selected < 0) return;
    const i = selected, k = cur.points.length - 1 - i;
    edit((a) => a.splice(i + 1));
    toast(`点を${k}個消しました。ここから描き続けられます。「元に戻す」で戻せます。`);
  };

  function step(from, to) {
    if (!from.length || cur.fixed) return;
    to.push(copy(cur.points)); cur.points = from.pop(); changed();
  }
  $('btnUndo').onclick = () => step(undo, redo);
  $('btnRedo').onclick = () => step(redo, undo);
  document.addEventListener('keydown', (e) => {
    if (mode !== 'edit' || walk || cur.fixed || rework || /INPUT|SELECT/.test(e.target.tagName) || document.querySelector('dialog[open]')) return;
    const k = e.key.toLowerCase();
    if ((e.ctrlKey || e.metaKey) && k === 'z') { e.preventDefault(); e.shiftKey ? step(redo, undo) : step(undo, redo); } else if ((e.ctrlKey || e.metaKey) && k === 'y') { e.preventDefault(); step(redo, undo); } else if (k === 'delete' && selected >= 0) $('btnDelPoint').click();
  });
  $('btnFree').onclick = () => { freehand = !freehand; selected = -1; render(); map.redraw(); };
  $('btnFit').onclick = () => map.fit(route.pts);
  $('btnFix').onclick = () => {
    cur.fixed = !cur.fixed;
    selected = -1; freehand = false; rework = null;
    save(); render(); map.redraw();
  };
  $('btnBack').onclick = () => edit((a) => a.push(...a.slice(0, -1).reverse().map((p) => ({ lat: p.lat, lon: p.lon }))));
  $('btnReverse').onclick = () => edit((a) => a.reverse());
  $('btnDelPoint').onclick = () => { const i = selected; edit((a) => a.splice(i, 1)); };
  $('btnDesel').onclick = () => { selected = -1; render(); map.redraw(); };
  $('btnMemo').onclick = async () => {
    const i = selected, t = await ask({ title: '地点メモ', body: '目印や注意を書くと、地図と音声案内に出ます。空にすると消えます。', ok: '保存', input: cur.points[i].memo || '' });
    if (t === null) return;
    edit((a) => { if (t) a[i].memo = t; else delete a[i].memo; }, true);
  };
  $('routeName').onchange = (e) => { cur.name = e.target.value.trim() || '散歩ルート'; cur.updated = Date.now(); save(); render(); };

  /* ================= 現在地・方角 ================= */
  const heading = () => (compass !== null && Date.now() - compass.t < 4000 ? compass.deg : course);
  const geoHelp = () => (window.isSecureContext ? '' : 'このページは https で開いていないため、現在地を使えません。');

  function watch() {
    if (!navigator.geolocation || geoHelp()) { toast(geoHelp() || 'このブラウザでは現在地を使えません。'); return false; }
    if (watchId !== null) return true;
    watchId = navigator.geolocation.watchPosition((p) => {
      const c = p.coords;
      onPos({ lat: c.latitude, lon: c.longitude, acc: c.accuracy, t: p.timestamp, speed: c.speed, dir: c.heading });
    }, (e) => {
      if (e.code === 1) {
        unwatch(); pendingFocus = false;
        toast('現在地の利用が許可されていません。ブラウザの設定で、このサイトの位置情報を許可してください。');
        if (walk) { pause(); showStatus(); }
      } else if (walk && walk.since) showStatus(); // 届かない時間が長くなると、表示が「現在地が届いていません」に変わる
      else toast('現在地を取得できませんでした。');
    }, { enableHighAccuracy: true, maximumAge: 1000, timeout: 20000 });
    return true;
  }
  function unwatch() { if (watchId !== null) navigator.geolocation.clearWatch(watchId); watchId = null; }

  let anchor = null, pendingFocus = false;
  function onPos(f) {
    if (![f.lat, f.lon].every(Number.isFinite)) return;
    if (walk) walk.heard = Date.now();
    if (Number.isFinite(f.dir) && f.speed > 0.4) course = f.dir;
    else if (!anchor || G.dist(anchor, f) > Math.max(8, (f.acc || 0) * 0.5)) { if (anchor) course = G.bearing(anchor, f); }
    if (!anchor || G.dist(anchor, f) > Math.max(8, (f.acc || 0) * 0.5)) anchor = f;
    pos = f;
    if (pendingFocus) { pendingFocus = false; focusMe(); }
    if (walk && walk.since) {
      if (S.recenter && !map.follow && Date.now() - lastTouch > 15000) map.follow = true;
      onWalk(f);
    }
    if (!replay) { map.setTarget(f); turnMap(); }
    map.redraw();
  }
  function focusMe() {
    map.follow = true; map.setTarget(pos);
    if (map.view.zoom < 16) map.view.zoom = 17;
    map.redraw();
  }
  // 整数のズームに合わせると、地図の文字がにじまない
  $('btnIn').onclick = () => { lastTouch = Date.now(); map.zoomTo(Math.round(map.view.zoom) + 1); };
  $('btnOut').onclick = () => { lastTouch = Date.now(); map.zoomTo(Math.round(map.view.zoom) - 1); };
  $('btnLocate').onclick = () => {
    if (replay) { map.follow = true; map.setTarget(replay.pos); map.redraw(); return; }
    enableCompass();
    lastTouch = 0;
    if (pos && watchId !== null) { focusMe(); return; }
    pendingFocus = watch();
    if (pendingFocus) toast('現在地を調べています…');
  };
  function turnMap() {
    const h = replay ? replay.heading : heading();
    map.targetBearing = headingUp ? (h === null ? map.targetBearing : h) : 0;
  }
  $('btnHeading').onclick = async () => {
    headingUp = !headingUp;
    $('btnHeading').setAttribute('aria-pressed', String(headingUp));
    $('headingLabel').textContent = headingUp ? '向きが上' : '北が上';
    if (headingUp) {
      await enableCompass();
      if (!pos) watch();
      if (heading() === null) toast('向きがわかりしだい、地図が回転します。方位センサーのない端末では、動き始めると回転します。');
    }
    turnMap(); map.redraw();
  };

  let compassOn = false;
  async function enableCompass() {
    const D = window.DeviceOrientationEvent;
    if (compassOn || !D) return;
    compassOn = true;
    if (D.requestPermission) { // iOS
      try { if (await D.requestPermission() !== 'granted') { compassOn = false; return; } } catch (e) { compassOn = false; return; }
    }
    window.addEventListener('ondeviceorientationabsolute' in window ? 'deviceorientationabsolute' : 'deviceorientation', onCompass);
  }
  function onCompass(e) {
    const turn = (screen.orientation && screen.orientation.angle) || 0;
    let deg;
    if (typeof e.webkitCompassHeading === 'number') {
      if (e.webkitCompassHeading < 0) return;
      deg = e.webkitCompassHeading + turn;
    } else {
      if (!e.absolute || e.alpha === null) return;
      // 画面の上方向と背面方向を水平面に投影して足す（寝かせても立てても正しい向きになる）
      const [a, b, g] = [e.alpha, e.beta || 0, e.gamma || 0].map((v) => v * G.RAD), t = turn * G.RAD;
      const sA = Math.sin(a), cA = Math.cos(a), sB = Math.sin(b), cB = Math.cos(b), sG = Math.sin(g), cG = Math.cos(g);
      const xe = cA * cG - sA * sB * sG, xn = sA * cG + cA * sB * sG, ye = -sA * cB, yn = cA * cB;
      const be = -cA * sG - sA * sB * cG, bn = -sA * sG + cA * sB * cG;
      const E = xe * Math.sin(t) + ye * Math.cos(t) + be, N = xn * Math.sin(t) + yn * Math.cos(t) + bn;
      if (Math.hypot(E, N) < 0.1) return;
      deg = Math.atan2(E, N) / G.RAD;
    }
    const old = compass && Date.now() - compass.t < 2000 ? compass.deg : null;
    const now = old === null ? G.norm360(deg) : G.norm360(old + G.angleDiff(old, deg) * 0.2);
    const shown = compass ? compass.shown : null;
    compass = { deg: now, t: Date.now(), shown };
    if (shown === null || shown === undefined || Math.abs(G.angleDiff(shown, now)) > 1.5) {
      compass.shown = now; turnMap(); map.redraw();
      if (walk && walk.tracker && walk.tracker.status === 'off') showStatus();
    }
  }

  /* ================= 散歩 ================= */
  let audio = null;
  function beep(freqs) {
    if (!audio) return;
    freqs.forEach((f, i) => {
      const o = audio.createOscillator(), g = audio.createGain(), t = audio.currentTime + i * 0.22;
      o.frequency.value = f; g.gain.setValueAtTime(0.25, t); g.gain.exponentialRampToValueAtTime(0.001, t + 0.2);
      o.connect(g).connect(audio.destination); o.start(t); o.stop(t + 0.21);
    });
  }
  function say(text) {
    if (!window.speechSynthesis || !S.voice) return;
    const u = new SpeechSynthesisUtterance(text); u.lang = 'ja-JP';
    speechSynthesis.speak(u);
  }
  function alarm(kind, text) {
    if (S.alarm) {
      beep(kind === 'off' ? [440, 330, 440, 330] : [660, 880]);
      if (navigator.vibrate) navigator.vibrate(kind === 'off' ? [300, 120, 300, 120, 300] : [120]);
    }
    say(text);
  }
  let lock = null;
  async function wake(on) {
    try {
      if (on && S.wake && navigator.wakeLock && !lock && !document.hidden) {
        lock = await navigator.wakeLock.request('screen');
        lock.addEventListener('release', () => { lock = null; });
        if (!walk || !walk.since) wake(false);
      } else if (!on && lock) await lock.release();
    } catch (e) { /* 省電力設定などで使えない */ }
  }
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) storeWalk(true);
    else if (walk && walk.since) { wake(true); walk.heard = Date.now(); unwatch(); watch(); }
  });
  window.addEventListener('pagehide', () => storeWalk(true));

  const elapsed = () => (walk ? walk.ms + (walk.since ? Date.now() - walk.since : 0) : 0);
  /** 散歩中に現在地が届かなくなってからの時間(ms)。トンネルなど。まだ短いうちは 0 */
  const LOST_MS = 20000;
  const silent = () => (walk && walk.since && Date.now() - walk.heard > LOST_MS ? Date.now() - walk.heard : 0);
  let stored = 0;
  function storeWalk(force) {
    if (!walk || (!force && Date.now() - stored < 5000)) return;
    stored = Date.now();
    put(WALK, { name: walk.name, free: walk.free, points: walk.route.pts, tr: walk.tracker && walk.tracker.save(), track: walk.track, gaps: walk.gaps, ms: elapsed() });
  }
  function begin(saved, free) {
    free = saved ? !!saved.free : !!free;
    const r = G.buildRoute(free ? [] : saved ? saved.points : copy(cur.points));
    walk = {
      free, route: r, steps: G.directions(r), name: saved ? saved.name : free ? 'ルートなし' : cur.name,
      tracker: free ? null : new G.Tracker(r, { tolerance: S.tolerance, maxGap: maxGap() }), track: saved ? saved.track || [] : [],
      ms: saved ? +saved.ms || 0 : 0, since: 0, heard: 0, said: new Map(), away: false, recent: [],
      gaps: saved && Array.isArray(saved.gaps) ? saved.gaps.filter((g) => g && Number.isFinite(g.from) && Number.isFinite(g.to) && g.to > g.from) : [],
    };
    if (saved) {
      if (!free && !walk.tracker.load(saved.tr)) throw new Error('進捗がルートと合いません');
      if (!Array.isArray(walk.track)) throw new Error('通った跡が読めません');
      walk.brk = true;
    }
  }
  function resume() {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!audio && AC) audio = new AC();
    if (audio && audio.state === 'suspended') audio.resume();
    enableCompass();
    if (!watch()) return false;
    walk.since = walk.heard = Date.now(); lastTouch = 0; walk.recent = [];
    map.follow = true;
    if (map.view.zoom < 16) map.view.zoom = 17;
    if (pos) map.setTarget(pos);
    wake(true);
    say('案内をはじめます'); // iPhone はボタン操作の直後に一度話させないと、以後の音声が出ない
    render(); showStatus(); map.redraw();
    return true;
  }
  function pause() {
    if (!walk || !walk.since) return;
    walk.ms = elapsed(); walk.since = 0; walk.brk = true;
    if (walk.tracker) walk.tracker.strayed = true; // 停止中の移動を通過扱いにしない
    wake(false); storeWalk(true); render(); showStatus();
  }
  $('btnStart').onclick = () => {
    if (!walk) { begin(); if (!resume()) walk = null; } else resume();
    render();
  };
  $('btnPause').onclick = pause;
  $('btnNoRoute').onclick = () => {
    begin(null, true);
    if (!resume()) walk = null;
    render(); showStatus(); map.redraw();
  };

  function onWalk(f) {
    const w = walk;
    noteSpeed(w, f);
    const l = w.track[w.track.length - 1];
    if ((f.acc || 0) <= 50 && (!l || G.dist(l, f) >= 5)) {
      const p = { lat: +f.lat.toFixed(6), lon: +f.lon.toFixed(6), t: f.t || Date.now() };
      if (w.brk) { p.brk = 1; w.brk = false; }
      w.track.push(p);
    }
    if (w.free) { showStatus(); storeWalk(); return; }
    const e = w.tracker.update(f);
    w.ev = e;
    if (e.status === 'off' && !w.away) { w.away = true; alarm('off', 'ルートから外れました。' + whereBack(f, e.nearest)); } else if (e.status === 'on' && w.away) { w.away = false; alarm('on', 'ルートに戻りました'); }
    if (e.gap) { w.gaps.push(e.gap); showGaps(); }
    if (e.status === 'on') {
      const nx = nextStep();
      if (nx && nx.s.kind !== 'goal') {
        const lead = leads(), k = lead.filter((m) => nx.d <= m).length; // 何段階目の予告か
        const id = w.steps.indexOf(nx.s);
        if (k > (w.said.get(id) || 0)) {
          w.said.set(id, k);
          const when = k < lead.length || nx.d >= 60 ? `およそ${Math.max(10, Math.round(nx.d / 10) * 10)}メートル先、` : 'まもなく、';
          say(when + (nx.s.memo ? nx.s.memo + '。' : '') + nx.s.text);
        }
      }
    }
    if (e.goal) { alarm('on', 'ゴールです。おつかれさまでした'); toast('ゴールに着きました。「散歩を終える」で記録を残せます。'); }
    showStatus(); storeWalk();
  }
  /** 記録が途切れた区間のお知らせ。押すか閉じるまで出したままにする */
  function showGaps() {
    const g = walk && !walk.free ? walk.gaps : [];
    $('gapNote').hidden = !g.length;
    if (!g.length) return;
    const len = G.fmtDist(g.reduce((s, q) => s + q.to - q.from, 0));
    $('gapText').textContent = g.length > 1 ? `記録が途切れた区間が${g.length}か所（合計${len}）あります。` : `記録が途切れた区間（${len}）があります。`;
  }
  $('btnGapMark').onclick = () => {
    if (!walk || walk.free) return;
    for (const g of walk.gaps) walk.tracker.mark(g.from, g.to);
    walk.gaps = []; showGaps(); showStatus(); map.redraw(); storeWalk(true);
  };
  $('btnGapClose').onclick = () => { if (walk) { walk.gaps = []; storeWalk(true); } showGaps(); };
  /** 進行方向から見て、ルートがどちらにあるか（音声用） */
  function whereBack(f, n) {
    if (!n || course === null) return '';
    const side = ['前', '右前', '右', '右うしろ', 'うしろ', '左うしろ', '左', '左前'][Math.round(G.norm360(G.bearing(f, n) - course) / 45) % 8];
    return `ルートは${side}、およそ${Math.max(10, Math.round(n.dist / 10) * 10)}メートルです`;
  }
  function nextStep() {
    const c = walk.tracker.cursor, s = walk.steps.find((q) => q.along > c + 5);
    return s && { s, d: s.along - c };
  }
  function setStatus(s, main, sub) {
    $('status').dataset.s = s;
    if ($('statusMain').textContent !== main) $('statusMain').textContent = main;
    if ($('statusSub').textContent !== sub) $('statusSub').textContent = sub;
  }
  function showStatus() {
    const arrow = $('statusArrow');
    arrow.setAttribute('hidden', ''); // SVG には hidden プロパティがない
    const r = walk ? walk.route : route, t = walk && walk.tracker, free = !!(walk && walk.free);
    const ratio = t ? t.ratio() : 0;
    $('wRatioL').textContent = free ? '歩いた距離' : '通った割合';
    $('wLeftL').textContent = free ? 'いまの速さ' : 'ゴールまで';
    $('strip').hidden = free;
    if (free) {
      const v = actualSpeed();
      $('wRatio').textContent = G.fmtDist(trackLen(walk.track));
      $('wLeft').textContent = v ? `時速${v.toFixed(1)}km` : '―';
      showEta(0);
    } else {
      const left = Math.max(0, r.total - (t ? t.cursor : 0));
      $('wRatio').textContent = (ratio >= 0.995 ? 100 : Math.floor(ratio * 100)) + '%';
      $('wLeft').textContent = G.fmtDist(left);
      showEta(left);
    }
    showTime(); drawStrip();
    if (!walk) return setStatus('idle', route.total ? cur.name : 'ルートがありません', route.total ? `${G.fmtDist(route.total)}　約${G.fmtTime(minutes(route.total))}` : '先に「つくる」で地図に線を引いてください');
    if (!walk.since) return setStatus('idle', '一時停止中', '再開すると続きから記録します');
    const quiet = silent();
    if (quiet) {
      const s = Math.round(quiet / 1000);
      return setStatus('poor', '現在地が届いていません', `${s < 60 ? s + '秒' : '約' + Math.round(s / 60) + '分'}間、届いていません。${free ? '跡の記録' : '判定'}を休んでいます`);
    }
    if (free) {
      if (!pos) return setStatus('idle', '現在地を調べています', '空の開けた場所だと早く見つかります');
      if ((pos.acc || 0) > 60) return setStatus('poor', '現在地がはっきりしません', `誤差 約${Math.round(pos.acc)}m。跡の記録を休んでいます`);
      return setStatus('on', 'ルートなしで記録中', '通った跡と距離を記録しています');
    }
    if (t.status === 'wait') return setStatus('idle', '現在地を調べています', '空の開けた場所だと早く見つかります');
    if (t.status === 'poor') return setStatus('poor', '現在地がはっきりしません', `誤差 約${Math.round(pos && pos.acc || 0)}m。判定を休んでいます`);
    if (t.status === 'off') {
      const n = walk.ev && walk.ev.nearest;
      if (!n || !pos) return setStatus('off', 'ルートから外れています', '');
      const b = G.bearing(pos, n);
      arrow.removeAttribute('hidden');
      arrow.style.transform = `rotate(${b - map.targetBearing}deg)`; // 地図の上方向を基準にした向き
      return setStatus('off', 'ルートから外れています', `${G.compassName(b)}へ約${G.fmtDist(n.dist)}で戻れます。戻れば続きから記録します`);
    }
    if (t.goal && r.total - t.cursor < 20) {
      return setStatus('on', 'ゴールに着きました', ratio >= 0.98 ? 'ルートをすべて通りました' : `通っていない区間が${G.fmtDist(r.total * (1 - ratio))}あります`);
    }
    const nx = nextStep();
    if (t.reverse >= 4) return setStatus('on', 'ルート上です（逆向きに進んでいます）', '進む向きが矢印と反対です');
    return setStatus('on', 'ルート上です', nx ? `${G.fmtDist(Math.max(10, Math.round(nx.d / 10) * 10))}先　${nx.s.text}${nx.s.memo ? `（${nx.s.memo}）` : ''}` : '');
  }
  function showTime() { $('wTime').textContent = clock(elapsed()); }
  /** ゴールまでの時間と到着時刻の目安。歩いている間は実際の速さ、止まっている・測れないときは設定の速さで計算する */
  function showEta(left) {
    const e = $('wEta');
    e.textContent = '';
    if (!walk || walk.free || left < 20) return;
    const min = Math.max(1, left / 1000 / (actualSpeed() || S.speed) * 60);
    const parts = ['あと約' + G.fmtTime(min)];
    if (walk.since) {
      const at = new Date(Date.now() + min * 60000);
      parts.push(`${at.getHours()}:${String(at.getMinutes()).padStart(2, '0')}ごろ`);
    }
    for (const t of parts) { const s = document.createElement('span'); s.textContent = t; e.append(s, ' '); }
  }
  setInterval(() => {
    if (!walk || !walk.since) return;
    showTime();
    if (walk.free || silent()) showStatus(); else showEta(Math.max(0, walk.route.total - walk.tracker.cursor));
  }, 1000);
  function drawStrip() {
    const c = $('stripCv'), w = c.clientWidth, d = window.devicePixelRatio || 1;
    if (!w) return;
    c.width = w * d; c.height = 16 * d;
    const x = c.getContext('2d'), r = walk ? walk.route : route, t = walk && walk.tracker;
    x.scale(d, d);
    if (!r.total || (walk && !t)) { x.fillStyle = '#cbd5ce'; x.fillRect(0, 0, w, 16); return; }
    for (const q of t ? t.runs() : [{ from: 0, to: r.total, done: false }]) {
      x.fillStyle = q.done ? K.COLOR.done : K.COLOR.todo;
      const a = q.from / r.total * w, b = q.to / r.total * w, h = q.done ? 16 : 8;
      x.fillRect(a, (16 - h) / 2, Math.max(1, b - a), h);
    }
    if (walk) { const a = G.clamp(walk.tracker.cursor / r.total * w, 2, w - 2); x.fillStyle = '#fff'; x.fillRect(a - 3, 0, 6, 16); x.fillStyle = K.COLOR.ink; x.fillRect(a - 2, 0, 4, 16); }
    c.setAttribute('aria-label', `ルートの${$('wRatio').textContent}を通りました`);
  }

  $('btnFinish').onclick = async () => {
    const w = walk;
    const pct = w.tracker ? Math.floor(w.tracker.ratio() * 100 + 0.5) : null;
    const done = pct === null ? `${G.fmtDist(trackLen(w.track))}歩きました。` : `ルートの${pct}%を通りました。`;
    if (!await ask({ title: '散歩を終えますか？', body: done + '終えると「散歩の記録」に残ります。', ok: '終える' })) return;
    if (walk !== w) return;
    wake(false); unwatch();
    walk = null;
    const ms = w.ms + (w.since ? Date.now() - w.since : 0);
    const rec = { t: Date.now(), name: w.name, pct, ms, len: trackLen(w.track) };
    if (w.track.length > 1) {
      rec.track = w.track;
      if (!w.free) { rec.route = w.route.pts; rec.tol = w.tracker.tol; }
    }
    db.history.unshift(rec);
    db.history.length = Math.min(db.history.length, 200);
    db.history.slice(KEEP_TRACKS).forEach((h) => { delete h.track; delete h.route; });
    try { localStorage.removeItem(WALK); } catch (e) { /* 保存領域が使えない */ }
    save();
    if (!rec.track) toast('記録しました。');
    const summary = rec.track ? rec : null;
    render(); showStatus(); map.redraw();
    if (summary) openReplay(summary, true);
  };

  /* ================= ルート一覧・共有 ================= */
  function openRoute(r) {
    if (replay) setMode(replay.back);
    rework = null;
    cur = r; db.current = r.id; undo = []; redo = []; selected = -1;
    route = G.buildRoute(cur.points); steps = G.directions(route);
    save(); render(); showStatus();
    if (route.pts.length > 1) map.fit(route.pts); else map.redraw();
  }
  function busy() { if (walk) toast('散歩中です。先に「散歩を終える」を押してください。'); return !!walk; }
  function addRoute(r) {
    const n = { ...blank(), name: r.name, points: r.points };
    if (!cur.points.length) db.routes = db.routes.filter((q) => q !== cur);
    db.routes.unshift(n);
    openRoute(n);
    toast(`「${r.name}」を読み込みました${r.reduced ? '（点が多いため、線を少しまとめました）' : ''}。`);
  }
  async function importFile(file) {
    if (!file || busy()) return;
    try { addRoute(await IO.readFile(file)); } catch (e) { toast('読み込めませんでした。' + e.message); }
  }
  $('fileIn').onchange = (e) => { const f = e.target.files[0]; e.target.value = ''; $('dlgShare').close(); importFile(f); };
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('drop', (e) => { e.preventDefault(); importFile(e.dataTransfer.files[0]); });

  function item(title, sub) {
    const li = document.createElement('li'), d = document.createElement('div'), b = document.createElement('b'), s = document.createElement('small');
    b.textContent = title; s.textContent = sub; d.append(b, s); li.append(d);
    return li;
  }
  function button(text, fn) { const b = document.createElement('button'); b.textContent = text; b.onclick = fn; return b; }
  const day = (t) => new Date(t).toLocaleDateString('ja-JP', { year: 'numeric', month: 'numeric', day: 'numeric' });
  /* 削除の取り消し：消したものは一覧の画面を閉じるまで、元の位置に「取り消す」で戻せる */
  const trash = { routes: [], history: [] };
  function toTrash(kind, obj) {
    const arr = db[kind], i = arr.indexOf(obj), p = { obj, i, next: arr[i + 1] || null };
    trash[kind].push(p);
    db[kind] = arr.filter((q) => q !== obj);
    return p;
  }
  /** 消したものの、もとの次の行（それも消えていれば、さらに次）を返す */
  function anchorOf(kind, p) {
    let n = p.next, q;
    while (n && (q = trash[kind].find((t) => t.obj === n))) n = q.next;
    return n && db[kind].includes(n) ? n : null;
  }
  /** 一覧の並びに、消したものを元の位置で差し込む */
  function rowsOf(kind) {
    const gone = trash[kind].map((p, k) => ({ p, k, a: anchorOf(kind, p) })).sort((x, y) => x.p.i - y.p.i || x.k - y.k);
    const out = [];
    for (const o of db[kind]) { gone.filter((g) => g.a === o).forEach((g) => out.push(g.p)); out.push(o); }
    gone.filter((g) => !g.a).forEach((g) => out.push(g.p));
    return out;
  }
  function fromTrash(kind, p) {
    trash[kind] = trash[kind].filter((q) => q !== p);
    const a = anchorOf(kind, p), arr = db[kind].slice(), k = a ? arr.indexOf(a) : arr.length;
    arr.splice(k, 0, p.obj);
    db[kind] = arr;
  }
  function goneRow(text, fn) {
    const li = item(text, '一覧を閉じるまでは取り消せます');
    li.className = 'gone';
    li.append(button('取り消す', fn));
    return li;
  }
  $('dlgRoutes').addEventListener('close', () => { trash.routes = []; });
  $('dlgHistory').addEventListener('close', () => { trash.history = []; });

  function listRoutes() {
    const ul = $('routeList'); ul.textContent = '';
    for (const e of rowsOf('routes')) {
      if (trash.routes.includes(e)) {
        ul.append(goneRow(`「${e.obj.name}」を消しました`, () => {
          fromTrash('routes', e);
          // ルートが1つもなくなって自動で作った空のルートは、手を加えていなければ片づける
          if (e.blank && !e.blank.points.length) db.routes = db.routes.filter((q) => q !== e.blank);
          if (e.wasCur && !walk && (cur === e.opened || !db.routes.includes(cur))) openRoute(e.obj); else save();
          listRoutes();
        }));
        continue;
      }
      const r = e;
      const li = item(r.name + (r.fixed ? '（完了）' : '') + (r === cur ? '（表示中）' : ''), `${G.fmtDist(G.buildRoute(r.points).total)}　${day(r.updated)}`);
      li.append(button('開く', () => { if (busy()) return; $('dlgRoutes').close(); openRoute(r); }),
        button('複製', () => { db.routes.unshift({ ...blank(), name: (r.name + ' のコピー').slice(0, 60), points: copy(r.points) }); save(); listRoutes(); }),
        button('削除', () => {
          if (walk) { $('dlgRoutes').close(); busy(); return; }
          const p = toTrash('routes', r);
          p.wasCur = r === cur;
          if (!db.routes.length) { p.blank = blank(); db.routes.push(p.blank); }
          if (p.wasCur) openRoute(db.routes[0]); else save();
          p.opened = cur;
          listRoutes();
        }));
      ul.append(li);
    }
  }
  $('btnNew').onclick = () => {
    $('dlgRoutes').close();
    if (busy()) return;
    const r = blank(); db.routes.unshift(r); setMode('edit'); openRoute(r);
  };
  function listHistory() {
    const ul = $('historyList'); ul.textContent = '';
    const rows = rowsOf('history');
    if (!rows.length) ul.append(item('まだ記録がありません', '散歩を終えると、ここに残ります。'));
    for (const e of rows) {
      if (trash.history.includes(e)) {
        ul.append(goneRow(`${day(e.obj.t)}「${e.obj.name}」の記録を消しました`, () => { fromTrash('history', e); save(); listHistory(); }));
        continue;
      }
      const h = e;
      const li = item(h.name, `${day(h.t)}　${G.fmtDist(h.len)}　${G.fmtTime(h.ms / 60000)}${h.pct === null ? '' : `　ルートの${h.pct}%を通過`}`);
      if (h.track && h.track.length > 1) {
        li.append(button('再生', () => { $('dlgHistory').close(); openReplay(h); }),
          button('ファイルで保存', () => IO.download(IO.fileName(`${h.name}_${day(h.t).replace(/\//g, '-')}`, 'gpx'), IO.trackGPX(h.name + ' 通った跡', h.track), 'application/gpx+xml')));
      }
      li.append(button('削除', () => {
        if (replay && replay.h === h) setMode(replay.back);
        toTrash('history', h); save(); listHistory();
      }));
      ul.append(li);
    }
  }

  const gpx = () => IO.toGPX(cur.name, cur.points);
  const saveGpx = () => IO.download(IO.fileName(cur.name, 'gpx'), gpx(), 'application/gpx+xml');
  $('btnGpx').onclick = saveGpx;
  $('btnGeo').onclick = () => IO.download(IO.fileName(cur.name, 'geojson'), IO.toGeoJSON(cur.name, cur.points), 'application/geo+json');
  $('btnShareFile').onclick = async () => {
    const f = new File([gpx()], IO.fileName(cur.name, 'gpx'), { type: 'application/gpx+xml' });
    if (navigator.canShare && navigator.canShare({ files: [f] })) {
      try { await navigator.share({ files: [f], title: cur.name }); return; } catch (e) { if (e.name === 'AbortError') return; }
    }
    saveGpx();
    $('linkNote').textContent = 'この端末では直接送れないため、ファイルを保存しました。メールなどに添付してください。';
  };
  const localOnly = () => location.protocol === 'file:' || /^(localhost|127\.|\[::1\])/.test(location.host);
  $('btnShareLink').onclick = async () => {
    const url = location.href.split('#')[0] + IO.toHash(cur.name, cur.points);
    if (url.length > 6000) { $('linkNote').textContent = 'ルートの点が多く、リンクが長くなりすぎます。ファイルで送ってください。'; return; }
    try { await navigator.clipboard.writeText(url); $('linkNote').textContent = 'リンクをコピーしました。' + (localOnly() ? 'ただし今はこのPCの中だけで動いているため、他の人は開けません。' : ''); } catch (e) {
      $('linkNote').textContent = 'コピーできませんでした。ファイルで送ってください。';
    }
  };
  const QR_TOLERANCES = [2, 3, 5, 7, 10]; // QRコード用に点を減らすときに許す線のずれ(m)
  /** 共有リンクをQRコードにして描く。細かくなりすぎて読み取りにくい場合は false */
  function drawQr(url) {
    const MAX_VERSION = 25; // これより細かいと、スマホの画面どうしでは読み取りにくい
    let qr = null;
    for (const level of ['M', 'L']) {
      try { const q = qrcode(0, level); q.addData(url); q.make(); if ((q.getModuleCount() - 17) / 4 <= MAX_VERSION) { qr = q; break; } } catch (e) { /* 入りきらない */ }
    }
    if (!qr) return false;
    const n = qr.getModuleCount(), quiet = 4, cell = Math.max(4, Math.ceil(640 / (n + quiet * 2)));
    const c = $('qrCv'), ctx = c.getContext('2d');
    c.width = c.height = (n + quiet * 2) * cell;
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
    ctx.fillStyle = '#000';
    for (let r = 0; r < n; r++) for (let k = 0; k < n; k++) if (qr.isDark(r, k)) ctx.fillRect((k + quiet) * cell, (r + quiet) * cell, cell, cell);
    return true;
  }
  $('btnShareQr').onclick = () => {
    const box = $('qrBox'), btn = $('btnShareQr');
    if (!box.hidden) { box.hidden = true; btn.textContent = 'QRコードを表示'; return; }
    // 作れないときも、理由をボタンのすぐ下に出す
    let msg = '', less = '';
    try {
      const base = location.href.split('#')[0], n = cur.points.length;
      if (typeof qrcode !== 'function') msg = 'QRコードを作る部品を読み込めませんでした。ページを閉じて開き直してください。';
      else if (!drawQr(base + IO.toHash(cur.name, cur.points))) {
        // 点が多くて細かくなりすぎるときは、QRコード用にだけ点を減らす。ずれの小さい順に試し、最大約10mまで。
        // 地点メモのある点は残る。手元のルートは変えない
        const fit = QR_TOLERANCES.map((t) => ({ t, pts: G.simplify(cur.points, t) }))
          .find((o) => o.pts.length < n && drawQr(base + IO.toHash(cur.name, o.pts)));
        if (fit) less = `QRコード用に、線を少しまとめました（${n}点→${fit.pts.length}点、ずれは最大約${fit.t}m）。手元のルートは変わりません。`;
        else msg = `ルートがとても長く（${n}点）、点を減らしてもQRコードにすると細かくなりすぎて読み取りにくくなります。リンクかファイルで送ってください。`;
      }
    } catch (e) { msg = 'QRコードを作れませんでした。' + (e && e.message ? `（${e.message}）` : ''); }
    $('qrMsg').textContent = msg; $('qrMsg').hidden = !msg;
    $('qrCv').hidden = $('qrNote').hidden = !!msg;
    $('qrNote').textContent = (less ? less + '\n' : '') + '相手のスマホのカメラで読み取ると、このルートを追加できます。' + (localOnly() ? '（今はこのPCの中だけで動いているため、他の人は読み取っても開けません）' : '');
    box.hidden = false; btn.textContent = 'QRコードを閉じる';
  };
  async function checkHash() {
    if (!/[#&]r=/.test(location.hash)) return;
    let r;
    const h = location.hash;
    history.replaceState(null, '', location.href.split('#')[0]);
    try { r = IO.fromHash(h); } catch (e) { toast(e.message); return; }
    if (busy()) return;
    if (await ask({ title: '共有されたルートを追加しますか？', body: `「${r.name}」${G.fmtDist(G.buildRoute(r.points).total)}`, ok: '追加する' })) addRoute(r);
  }
  window.addEventListener('hashchange', checkHash);

  /* ================= ダイアログ・設定 ================= */
  document.querySelectorAll('[data-close]').forEach((b) => { b.onclick = () => b.closest('dialog').close(); });
  document.querySelectorAll('dialog').forEach((d) => d.addEventListener('click', (e) => { if (e.target === d && d.id !== 'dlgAsk') { const r = d.getBoundingClientRect(); if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) d.close(); } }));
  $('btnMenu').onclick = () => $('dlgMenu').showModal();
  document.querySelectorAll('[data-open]').forEach((b) => {
    b.onclick = () => {
      $('dlgMenu').close();
      const id = b.dataset.open;
      if (id === 'dlgShare') {
        const no = cur.points.length < 2;
        $('shareName').textContent = cur.name; $('linkNote').textContent = no ? 'ルートを描くと、わたせるようになります。' : '';
        ['btnShareFile', 'btnShareLink', 'btnShareQr', 'btnGpx', 'btnGeo'].forEach((i) => { $(i).disabled = no; });
        $('qrBox').hidden = true; $('btnShareQr').textContent = 'QRコードを表示';
      }
      if (id === 'dlgRoutes') listRoutes();
      if (id === 'dlgHistory') listHistory();
      $(id).showModal();
    };
  });
  const fields = () => [...$('settings').elements].filter((e) => e.name);
  function fillSettings() {
    for (const e of fields()) { if (e.type === 'checkbox') e.checked = S[e.name]; else e.value = S[e.name]; }
  }
  function settingsChanged() {
    if (walk && walk.tracker) { walk.tracker.tol = S.tolerance; walk.tracker.maxGap = maxGap(); }
    wake(!!(walk && walk.since && S.wake));
    showLead(); applyLayer(); save(); render(); showStatus();
  }
  for (const e of fields()) {
    e.onchange = () => {
      S[e.name] = e.type === 'checkbox' ? e.checked
        : e.name === 'speed' ? G.clamp(+e.value || defaults.speed, SPEED[0], SPEED[1])
          : e.name === 'tolerance' ? +e.value : e.value;
      if (e.name === 'speed') e.value = S.speed;
      settingsChanged();
    };
  }
  $('btnReset').onclick = async () => {
    if (!await ask({ title: '設定を最初の状態に戻しますか？', body: 'この画面の設定がすべて最初の状態に戻ります。ルートと散歩の記録は消えません。', ok: '最初の状態に戻す' })) return;
    Object.assign(S, defaults);
    fillSettings(); settingsChanged();
    toast('設定を最初の状態に戻しました。');
  };
  fillSettings();
  function showLead() {
    const d = leads();
    const live = S.lead[0] === 's' ? '散歩中は、実際に歩いている速さに合わせて距離が変わります（止まっているときや歩き始めは、設定した速さで計算します）。' : '';
    $('leadNote').textContent = `いまの設定：曲がり角の約${d.join('mと約')}m手前で知らせます。${live}${S.voice ? '' : '（声の案内がオフのため、声は出ません）'}`;
    ['lead', 'twice'].forEach((n) => { $('settings').elements[n].disabled = !S.voice; });
  }
  showLead();
  $('settings').onsubmit = (e) => e.preventDefault();
  function applyLayer() {
    if (!K.LAYERS[S.layer]) S.layer = 'std';
    if (map.layer !== S.layer) map.setLayer(S.layer);
    // 出典は「出典：／国土地理院（地理院タイル）／（一部／GRUS画像 © Axelspace）／ルート等を追記」の切れ目でだけ改行させる。
    // 「に」は直前の語につける
    const link = $('creditBody').querySelector('a'), extra = K.LAYERS[S.layer].credit || '', sp = extra.indexOf(' ');
    const words = [link, ...(sp < 0 ? [extra] : [extra.slice(0, sp + 1), extra.slice(sp + 1)]).filter(Boolean)];
    $('creditBody').replaceChildren(...words.map((w, k) => {
      const e = document.createElement('span'); e.className = 'nw'; e.append(w, k === words.length - 1 ? 'に' : ''); return e;
    }));
    map.redraw();
  }

  /* ================= 画面の更新 ================= */
  function setMode(m) {
    if (m === 'edit' && walk) { busy(); return; }
    if (replay) { replay.playing = false; replay = null; turnMap(); }
    mode = m; selected = -1; freehand = false; rework = null;
    document.body.dataset.mode = m;
    $('editPanel').hidden = m !== 'edit'; $('walkPanel').hidden = m !== 'walk'; $('replayPanel').hidden = $('sumPanel').hidden = true;
    $('tabEdit').setAttribute('aria-pressed', String(m === 'edit')); $('tabWalk').setAttribute('aria-pressed', String(m === 'walk'));
    render(); showStatus(); map.redraw();
  }
  /* ================= 記録の再生 ================= */
  /** 記録を地図に出す。summary が true なら、散歩を終えたときのまとめとして最後の状態で表示する */
  function openReplay(h, summary) {
    if (busy()) return;
    if (replay) setMode(replay.back);
    const tr = h.track, vt = [0], len = [0];
    for (let i = 1; i < tr.length; i++) {
      // 一時停止などで止まっていた時間は詰めて再生する
      vt.push(vt[i - 1] + (tr[i].brk ? 0 : Math.max(0, tr[i].t - tr[i - 1].t)));
      len.push(len[i - 1] + (tr[i].brk ? 0 : G.dist(tr[i - 1], tr[i])));
    }
    const rt = h.route && h.route.length > 1 ? G.buildRoute(h.route) : G.buildRoute([]);
    replay = { h, tr, vt, len, route: rt, total: Math.max(1, vt[vt.length - 1]), now: 0, idx: 0, pos: tr[0], heading: null, playing: false, back: mode };
    resetReplayTracker();
    mode = 'replay'; selected = -1; freehand = false;
    document.body.dataset.mode = 'replay';
    $('editPanel').hidden = $('walkPanel').hidden = true; $('replayPanel').hidden = !!summary; $('sumPanel').hidden = !summary;
    $('tabEdit').setAttribute('aria-pressed', 'false'); $('tabWalk').setAttribute('aria-pressed', 'false');
    $('rpName').textContent = h.name; $('rpDate').textContent = day(h.t);
    $('rpRatioBox').hidden = !replay.tracker;
    const all = rt.pts.concat(tr);
    map.fit(all);
    seekReplay(summary ? replay.total : 0); setPlaying(false);
    if (!summary) return;
    $('smName').textContent = `${h.name}　${day(h.t)}`;
    $('smDist').textContent = G.fmtDist(h.len);
    $('smTime').textContent = h.ms < 60000 ? '1分未満' : G.fmtTime(h.ms / 60000);
    const kmh = h.len / 1000 / (h.ms / 3600000);
    $('smSpeed').textContent = h.ms >= 60000 && h.len >= 50 && kmh < 30 ? `時速${kmh.toFixed(1)}km` : '―';
    $('smRatioBox').hidden = h.pct === null;
    $('smRatio').textContent = h.pct + '%';
    requestAnimationFrame(() => { if (replay && replay.h === h) map.fit(all); }); // パネルの高さが変わったあとで合わせ直す
  }
  function resetReplayTracker() {
    const R = replay;
    R.tracker = R.route.total ? new G.Tracker(R.route, { tolerance: R.h.tol || defaults.tolerance }) : null;
    R.fed = 0;
  }
  /** 0〜i 番目の点まで判定に通し、通過の色を再現する */
  function feedTo(i) {
    const R = replay;
    if (!R.tracker) return;
    if (i < R.fed - 1) resetReplayTracker();
    for (; R.fed <= i; R.fed++) {
      const p = R.tr[R.fed];
      if (p.brk) R.tracker.strayed = true;
      R.tracker.update({ lat: p.lat, lon: p.lon, acc: 10 });
    }
  }
  function seekReplay(now) {
    const R = replay, { vt, tr, len } = R;
    R.now = G.clamp(now, 0, R.total);
    let lo = 0, hi = vt.length - 1;
    while (lo < hi) { const m = (lo + hi + 1) >> 1; if (vt[m] <= R.now) lo = m; else hi = m - 1; }
    const i = lo, j = Math.min(i + 1, tr.length - 1), span = vt[j] - vt[i];
    const k = j > i && span > 0 && !tr[j].brk ? (R.now - vt[i]) / span : 0;
    R.idx = i;
    R.pos = { lat: tr[i].lat + (tr[j].lat - tr[i].lat) * k, lon: tr[i].lon + (tr[j].lon - tr[i].lon) * k };
    if (j > i && !tr[j].brk && G.dist(tr[i], tr[j]) > 1) R.heading = G.bearing(tr[i], tr[j]);
    feedTo(i);
    $('rpSeek').value = Math.round(R.now / R.total * 1000);
    $('rpTime').textContent = clock(R.now);
    $('rpDist').textContent = G.fmtDist(len[i] + (len[j] - len[i]) * k);
    if (R.tracker) { const q = R.tracker.ratio(); $('rpRatio').textContent = (q >= 0.995 ? 100 : Math.floor(q * 100)) + '%'; }
    if (!R.playing) $('rpPlay').textContent = R.now >= R.total ? 'もう一度' : '再生';
    map.setTarget(R.pos); turnMap(); map.redraw();
  }
  function setPlaying(on) {
    const R = replay;
    if (on && R.now >= R.total) seekReplay(0);
    R.playing = on; R.last = 0;
    $('rpPlay').textContent = on ? '一時停止' : R.now >= R.total ? 'もう一度' : '再生';
    if (on) { map.follow = true; map.setTarget(R.pos); requestAnimationFrame(tickReplay); }
  }
  function tickReplay(ts) {
    const R = replay;
    if (!R || !R.playing) return;
    const dt = R.last ? Math.min(250, ts - R.last) : 0;
    R.last = ts;
    const v = $('rpRate').value, rate = v[0] === 's' ? R.total / (+v.slice(1) * 1000) : +v.slice(1);
    seekReplay(R.now + dt * rate);
    if (R.now >= R.total) setPlaying(false); else requestAnimationFrame(tickReplay);
  }
  $('rpPlay').onclick = () => setPlaying(!replay.playing);
  $('rpSeek').oninput = (e) => seekReplay(e.target.value / 1000 * replay.total);
  $('rpClose').onclick = () => setMode(replay.back);
  $('smPlay').onclick = () => { $('sumPanel').hidden = true; $('replayPanel').hidden = false; setPlaying(true); };
  $('smSave').onclick = () => { const h = replay.h; IO.download(IO.fileName(`${h.name}_${day(h.t).replace(/\//g, '-')}`, 'gpx'), IO.trackGPX(h.name + ' 通った跡', h.track), 'application/gpx+xml'); };
  $('smClose').onclick = () => setMode(replay.back);

  $('tabEdit').onclick = () => setMode('edit');
  $('tabWalk').onclick = () => setMode('walk');

  function render() {
    const n = cur.points.length, ready = route.total > 0;
    if (document.activeElement !== $('routeName')) $('routeName').value = cur.name;
    $('editHint').textContent = freehand ? '道を指やマウスでなぞってください。地図を動かすときは2本指か、もう一度「なぞって描く」を押します。'
      : selected >= 0 ? `点 ${selected + 1} を選んでいます。ドラッグで動かせます。地図をタップすると、この点のあとに点が入ります。`
        : !n ? '地図をタップして、出発点を置いてください。'
          : n === 1 ? '次に通る場所を順にタップしてください。' : 'タップで線がのびます。線のすぐ近くをタップすると途中に点が入ります。点をタップすると選べます。';
    const rw = rework;
    if (rw) {
      $('editHint').textContent = rw.b === null ? `点 ${rw.a + 1} から描き直します。区間の終わりの点をタップしてください。`
        : freehand ? '新しい道順をなぞってください。地図を動かすときは2本指か、「なぞって描く」をもう一度押します。'
          : `点 ${Math.min(rw.a, rw.b) + 1}〜${Math.max(rw.a, rw.b) + 1} の間を描き直します。新しい道順を順にタップし、「決定」を押してください。`;
    }
    const fixed = !!cur.fixed;
    if (fixed) $('editHint').textContent = 'このルートは完了しています。線を直すときは「編集する」を押してください。';
    $('btnFix').textContent = fixed ? '編集する' : '完了';
    $('btnFix').className = fixed ? '' : 'main';
    $('btnFix').disabled = !fixed && !ready;
    $('editStats').hidden = !ready;
    $('sDist').textContent = G.fmtDist(route.total);
    $('sTime').textContent = '約' + G.fmtTime(minutes(route.total));
    $('sTurn').textContent = steps.filter((s) => /left|right|uturn/.test(s.kind)).length + 'か所';
    $('pointBar').hidden = fixed || !!rw || selected < 0; $('editBar').hidden = $('shapeBar').hidden = fixed || !!rw || selected >= 0;
    $('reworkBar').hidden = fixed || !rw;
    $('btnCut').hidden = selected < 0 || selected >= n - 1;
    $('btnRework').disabled = n < 2;
    $('btnRwOk').disabled = !rw || rw.b === null;
    $('btnRwBack').disabled = !rw || !rw.pts.length;
    $('btnRwFree').disabled = !rw || rw.b === null;
    $('btnRwFree').setAttribute('aria-pressed', String(!!rw && freehand));
    $('btnUndo').disabled = !undo.length; $('btnRedo').disabled = !redo.length;
    $('btnFree').setAttribute('aria-pressed', String(freehand));
    ['btnFit', 'btnBack', 'btnReverse'].forEach((i) => { $(i).disabled = !ready; });
    $('btnStart').hidden = !!(walk && walk.since); $('btnStart').disabled = !walk && !ready;
    $('btnStart').textContent = walk ? '再開する' : '散歩をはじめる';
    $('btnPause').hidden = !(walk && walk.since); $('btnFinish').hidden = !walk;
    $('btnFinish').textContent = '散歩を終える';
    $('btnNoRoute').hidden = !!walk;
    showGaps();
  }
  new ResizeObserver(drawStrip).observe($('strip'));

  /* ================= 起動 ================= */
  applyLayer();
  const v = db.view;
  if (v && [v.lat, v.lon, v.zoom].every(Number.isFinite)) { map.view.setCenter(v); map.view.zoom = G.clamp(v.zoom, map.minZoom(), 20); } else if (route.pts.length > 1) map.fit(route.pts);
  render(); showStatus(); map.redraw();
  let rawWalk = null;
  try { rawWalk = localStorage.getItem(WALK); } catch (e) { /* 保存領域が使えない */ }
  if (rawWalk) {
    let w = null;
    try {
      w = JSON.parse(rawWalk);
      begin(w); setMode('walk');
      const fitTo = walk.route.pts.length > 1 ? walk.route.pts : walk.track;
      if (fitTo.length > 1) map.fit(fitTo);
      toast('前回の散歩が途中です。「再開する」で続きから記録します。');
    } catch (e) {
      // 進捗を黙って捨てず、元のデータを別名で残して知らせる
      walk = null; setMode('edit');
      try { localStorage.setItem(WALK + '.broken', rawWalk); localStorage.removeItem(WALK); } catch (_) { /* 残せないときは元の場所に置いたまま */ }
      const t = w && Array.isArray(w.track) ? w.track.filter((p) => p && [p.lat, p.lon, p.t].every(Number.isFinite)) : [];
      const msg = '前回の途中経過を読み込めませんでした。';
      if (t.length > 1) toast(msg + '通った跡は保存できます。', '跡をファイルで保存', () => IO.download(IO.fileName(w.name + '_通った跡', 'gpx'), IO.trackGPX(w.name + ' 通った跡', t), 'application/gpx+xml'));
      else toast(msg);
    }
  }
  checkHash();
  if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(() => {});
})();
