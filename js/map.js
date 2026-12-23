/* 自作の地図エンジン：地理院タイルの読み込み・描画・操作（回転対応） */
(function () {
  'use strict';
  const G = window.Geo;

  // 低ズーム(8以下)や写真の13以下は追加の権利表記が必要なタイルになるため使わない
  const LAYERS = {
    std: { name: '標準地図', ext: 'png', min: 9, max: 18 },
    pale: { name: '淡色地図', ext: 'png', min: 9, max: 18 },
    seamlessphoto: { name: '航空写真', ext: 'jpg', min: 14, max: 18, credit: '（一部 GRUS画像 © Axelspace）' },
  };
  const MAX_ZOOM = 20;
  const COLOR = { todo: '#d3145a', done: '#1259c3', ink: '#17352b' };

  /* ---- 表示範囲（中心・ズーム・回転） ---- */
  class View {
    constructor(lat, lon, zoom, w, h) {
      const c = G.toWorld(lat, lon);
      this.cx = c.x; this.cy = c.y; this.zoom = zoom; this.bearing = 0; this.w = w || 1; this.h = h || 1;
    }
    get scale() { return 256 * 2 ** this.zoom; }
    get center() { return G.fromWorld(this.cx, this.cy); }
    setCenter(p) { const c = G.toWorld(p.lat, p.lon); this.cx = c.x; this.cy = c.y; }
    project(p) {
      const c = G.toWorld(p.lat, p.lon), s = this.scale, b = this.bearing * G.RAD;
      const dx = (c.x - this.cx) * s, dy = (c.y - this.cy) * s;
      return {
        x: this.w / 2 + dx * Math.cos(b) + dy * Math.sin(b),
        y: this.h / 2 - dx * Math.sin(b) + dy * Math.cos(b),
      };
    }
    toWorldAt(x, y) {
      const s = this.scale, b = this.bearing * G.RAD, sx = x - this.w / 2, sy = y - this.h / 2;
      return {
        x: this.cx + (sx * Math.cos(b) - sy * Math.sin(b)) / s,
        y: this.cy + (sx * Math.sin(b) + sy * Math.cos(b)) / s,
      };
    }
    unproject(x, y) { const w = this.toWorldAt(x, y); return G.fromWorld(w.x, w.y); }
    /** 画面上の (x,y) の場所を固定したままズームする */
    zoomAt(x, y, zoom) {
      const a = this.toWorldAt(x, y);
      this.zoom = zoom;
      const b = this.toWorldAt(x, y);
      this.cx += a.x - b.x; this.cy += a.y - b.y;
    }
    panBy(dx, dy) {
      const a = this.toWorldAt(this.w / 2 - dx, this.h / 2 - dy);
      this.cx = a.x; this.cy = a.y;
    }
    fit(points, pad, maxZoom) {
      let x0 = 1, x1 = 0, y0 = 1, y1 = 0;
      for (const p of points) {
        const c = G.toWorld(p.lat, p.lon);
        x0 = Math.min(x0, c.x); x1 = Math.max(x1, c.x); y0 = Math.min(y0, c.y); y1 = Math.max(y1, c.y);
      }
      this.cx = (x0 + x1) / 2; this.cy = (y0 + y1) / 2;
      const zx = Math.log2(Math.max(50, this.w - pad * 2) / 256 / Math.max(1e-9, x1 - x0));
      const zy = Math.log2(Math.max(50, this.h - pad * 2) / 256 / Math.max(1e-9, y1 - y0));
      this.zoom = Math.min(zx, zy, maxZoom);
      return this;
    }
    metersPerPixel() { return 40075016.7 * Math.cos(this.center.lat * G.RAD) / this.scale; }
  }

  /* ---- タイル取得（見えている範囲だけを読み込む） ---- */
  class Tiles {
    constructor(onload) { this.map = new Map(); this.onload = onload; }
    get(layer, z, x, y, load) {
      const n = 2 ** z;
      if (y < 0 || y >= n) return null;
      x = ((x % n) + n) % n;
      const key = `${layer}/${z}/${x}/${y}`;
      let t = this.map.get(key);
      if (t && t.state === 'err' && load && Date.now() - t.at > 15000) { this.map.delete(key); t = null; }
      if (!t) {
        if (!load) return null;
        const img = new Image();
        t = { img, state: 'load' };
        const done = (s) => () => { t.state = s; t.at = Date.now(); this.onload && this.onload(); };
        img.onload = done('ok'); img.onerror = done('err');
        img.src = `https://cyberjapandata.gsi.go.jp/xyz/${key}.${LAYERS[layer].ext}`;
        this.map.set(key, t);
        if (this.map.size > 320) this.map.delete(this.map.keys().next().value);
      } else if (load) { this.map.delete(key); this.map.set(key, t); }
      return t;
    }
  }

  /** 見えている範囲のタイルを描く */
  function drawTiles(ctx, view, tiles, layer) {
    const L = LAYERS[layer], z = G.clamp(Math.round(view.zoom), L.min, L.max), n = 2 ** z;
    const cs = [[0, 0], [view.w, 0], [0, view.h], [view.w, view.h]].map(([x, y]) => view.toWorldAt(x, y));
    const xs = cs.map((c) => c.x * n), ys = cs.map((c) => c.y * n);
    const x0 = Math.floor(Math.min(...xs)), x1 = Math.floor(Math.max(...xs));
    const y0 = Math.floor(Math.min(...ys)), y1 = Math.floor(Math.max(...ys));
    const size = view.scale / n;
    ctx.save();
    ctx.translate(view.w / 2, view.h / 2);
    ctx.rotate(-view.bearing * G.RAD);
    ctx.imageSmoothingQuality = 'high';
    const half = Math.hypot(view.w, view.h) / 2 + size;
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const px = (x / n - view.cx) * view.scale, py = (y / n - view.cy) * view.scale;
        if (Math.hypot(px + size / 2, py + size / 2) > half) continue;
        const t = tiles.get(layer, z, x, y, true), e = 0.6; // e: 継ぎ目の白線を防ぐ重ね幅
        if (t && t.state === 'ok') { ctx.drawImage(t.img, px, py, size + e, size + e); continue; }
        for (let up = 1; up <= 4 && z - up >= L.min; up++) { // 読み込み中は粗いタイルで代用
          const k = 2 ** up, pt = tiles.get(layer, z - up, Math.floor(x / k), Math.floor(y / k), false);
          if (!pt || pt.state !== 'ok') continue;
          const s = 256 / k, mod = (v) => ((v % k) + k) % k;
          ctx.drawImage(pt.img, mod(x) * s, mod(y) * s, s, s, px, py, size + e, size + e);
          break;
        }
      }
    }
    ctx.restore();
  }

  /* ---- ルートの描画 ---- */
  function strokePath(ctx, p, width, color) {
    ctx.beginPath();
    p.forEach((q, i) => (i ? ctx.lineTo(q.x, q.y) : ctx.moveTo(q.x, q.y)));
    ctx.lineWidth = width; ctx.strokeStyle = color; ctx.lineJoin = ctx.lineCap = 'round';
    ctx.stroke();
  }
  /** 進行方向の左へ d px ずらす（往復区間で行きと帰りを見分けるため） */
  function shiftLeft(p, d) {
    const q = p.filter((a, i) => !i || Math.hypot(a.x - p[i - 1].x, a.y - p[i - 1].y) > 0.5);
    if (q.length < 2) return p;
    const nrm = q.slice(1).map((b, i) => {
      const a = q[i], l = Math.hypot(b.x - a.x, b.y - a.y);
      return { x: (b.y - a.y) / l, y: -(b.x - a.x) / l };
    });
    const out = [];
    q.forEach((a, i) => {
      const m = nrm[i - 1] || nrm[i], n = nrm[i] || nrm[i - 1];
      const sx = m.x + n.x, sy = m.y + n.y, l2 = sx * sx + sy * sy;
      if (l2 > 0.8) out.push({ x: a.x + sx * 2 * d / l2, y: a.y + sy * 2 * d / l2 });
      else out.push({ x: a.x + m.x * d, y: a.y + m.y * d }, { x: a.x + n.x * d, y: a.y + n.y * d });
    });
    return out;
  }
  function chevrons(ctx, p, gap, size) {
    let left = gap / 2;
    ctx.strokeStyle = '#fff'; ctx.lineWidth = size * 0.5; ctx.lineCap = 'round'; ctx.lineJoin = 'miter';
    ctx.beginPath();
    for (let i = 1; i < p.length; i++) {
      const a = p[i - 1], b = p[i], l = Math.hypot(b.x - a.x, b.y - a.y);
      if (!l) continue;
      const ux = (b.x - a.x) / l, uy = (b.y - a.y) / l;
      if (l > 20000) { left = gap / 2; continue; }
      while (left <= l) {
        const x = a.x + ux * left, y = a.y + uy * left;
        if (x > -20 && y > -20 && x < 6000 && y < 6000) {
          ctx.moveTo(x - ux * size - uy * size, y - uy * size + ux * size);
          ctx.lineTo(x, y);
          ctx.lineTo(x - ux * size + uy * size, y - uy * size - ux * size);
        }
        left += gap;
      }
      left -= l;
    }
    ctx.stroke();
  }
  function drawRoute(ctx, view, route, runs, width = 8) {
    if (route.pts.length < 2 || !route.total) return;
    const path = (pts) => {
      const p = pts.map((q) => view.project(q));
      return route.overlap ? shiftLeft(p, width * 0.62) : p;
    };
    strokePath(ctx, path(route.pts), width + 4, 'rgba(255,255,255,.92)');
    const parts = runs || [{ from: 0, to: route.total, done: false }];
    for (const done of [true, false]) {
      for (const r of parts) {
        if (r.done !== done) continue;
        const p = path(G.slice(route, r.from, r.to));
        strokePath(ctx, p, width, done ? COLOR.done : COLOR.todo);
        if (!done) chevrons(ctx, p, 56, width * 0.42); // 未通過だけ矢印つき（色以外でも区別できる）
      }
    }
  }
  function badge(ctx, x, y, r, text, fill) {
    ctx.beginPath(); ctx.arc(x, y, r, 0, 7);
    ctx.fillStyle = fill; ctx.fill(); ctx.lineWidth = 2; ctx.strokeStyle = '#fff'; ctx.stroke();
    ctx.fillStyle = '#fff'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.font = `700 ${Math.round(r * (text.length > 2 ? 0.9 : 1.15))}px system-ui,sans-serif`;
    ctx.fillText(text, x, y + 0.5);
  }
  function drawScale(ctx, view, x, y) {
    const mpp = view.metersPerPixel(), max = mpp * 110, e = 10 ** Math.floor(Math.log10(max));
    const m = [5, 2, 1].map((k) => k * e).find((v) => v <= max), w = m / mpp;
    for (const [c, lw] of [['#fff', 5], [COLOR.ink, 2]]) {
      ctx.strokeStyle = c; ctx.lineWidth = lw; ctx.lineCap = 'butt'; ctx.lineJoin = 'miter';
      ctx.beginPath(); ctx.moveTo(x, y - 6); ctx.lineTo(x, y); ctx.lineTo(x + w, y); ctx.lineTo(x + w, y - 6); ctx.stroke();
    }
    ctx.font = '600 12px system-ui,sans-serif'; ctx.textAlign = 'left'; ctx.textBaseline = 'bottom';
    ctx.lineWidth = 3; ctx.strokeStyle = '#fff'; ctx.fillStyle = COLOR.ink;
    const t = m >= 1000 ? `${m / 1000} km` : `${m} m`;
    ctx.strokeText(t, x + 5, y - 3); ctx.fillText(t, x + 5, y - 3);
  }

  /* ---- 操作つきの地図 ---- */
  class WalkMap {
    /** h: {overlay(ctx,view), grab(x,y,e), tap(x,y), userMove(), moved()} */
    constructor(canvas, h) {
      this.canvas = canvas; this.ctx = canvas.getContext('2d'); this.h = h;
      this.layer = 'std';
      this.follow = false;
      this.target = null; // {x,y} 追従先
      this.targetBearing = 0;
      this.tiles = new Tiles(() => this.redraw());
      this.view = new View(35.6812, 139.7671, 15);
      this.ptrs = new Map();
      this.calm = window.matchMedia('(prefers-reduced-motion: reduce)');
      new ResizeObserver(() => this.resize()).observe(canvas.parentElement);
      this.resize();
      this._bind();
      this.booted = true;
    }
    minZoom() { return LAYERS[this.layer].min; }
    setLayer(l) { this.layer = l; this.view.zoom = Math.max(this.view.zoom, this.minZoom()); this.redraw(); }
    resize() {
      const r = this.canvas.parentElement.getBoundingClientRect(), d = window.devicePixelRatio || 1;
      if (!r.width || !r.height) return;
      // 下のパネルの高さが変わっても、見ている地図が上下にずれないようにする
      const v = this.view, keep = this.booted && !this.follow && v.w === r.width && v.toWorldAt(0, 0);
      v.w = r.width; v.h = r.height; this.dpr = d;
      if (keep) { const b = v.toWorldAt(0, 0); v.cx += keep.x - b.x; v.cy += keep.y - b.y; }
      this.canvas.width = Math.round(r.width * d); this.canvas.height = Math.round(r.height * d);
      if (this.booted) this.draw(); // リサイズ直後の白抜けを防ぐ
    }
    redraw() {
      if (this.raf) return;
      this.raf = requestAnimationFrame(() => { this.raf = 0; this.step(); this.draw(); });
    }
    /** 現在地・向きへなめらかに追従 */
    step() {
      const v = this.view, k = this.calm.matches ? 1 : 0.22;
      let busy = false;
      if (this.follow && this.target) {
        const dx = this.target.x - v.cx, dy = this.target.y - v.cy, px = Math.hypot(dx, dy) * v.scale;
        const j = px < 0.5 || px > 3000 ? 1 : k;
        v.cx += dx * j; v.cy += dy * j; busy = j < 1;
      }
      const db = G.angleDiff(v.bearing, this.targetBearing);
      if (db) {
        const j = Math.abs(db) < 0.3 ? 1 : k;
        v.bearing = G.norm360(v.bearing + db * j); busy = busy || j < 1;
      }
      if (busy) this.redraw();
    }
    draw() {
      const { ctx, view } = this;
      ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
      ctx.fillStyle = '#e6e8e3'; ctx.fillRect(0, 0, view.w, view.h);
      drawTiles(ctx, view, this.tiles, this.layer);
      this.h.overlay(ctx, view);
      drawScale(ctx, view, 12, view.h - 12);
      this.h.moved && this.h.moved();
    }
    setTarget(p) { this.target = G.toWorld(p.lat, p.lon); if (this.follow) this.redraw(); }
    zoomTo(z, x, y) {
      const v = this.view;
      if (this.follow || x === undefined) { x = v.w / 2; y = v.h / 2; } // 追従中は現在地を中央に保つ
      v.zoomAt(x, y, G.clamp(z, this.minZoom(), MAX_ZOOM));
      this.redraw();
    }
    fit(points, pad = 50) {
      this.follow = false;
      this.view.fit(points, pad, 17.5);
      this.view.zoom = Math.max(this.view.zoom, this.minZoom());
      this.redraw();
    }
    _bind() {
      const c = this.canvas, P = this.ptrs;
      const pos = (e) => { const r = c.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; };
      let grab = null, start = null, pinch = null, panning = false, lastTap = 0;
      const user = () => this.h.userMove && this.h.userMove();
      const startPinch = () => {
        const [a, b] = [...P.values()];
        pinch = { d: Math.max(10, Math.hypot(a.x - b.x, a.y - b.y)), z: this.view.zoom, x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
      };
      c.addEventListener('pointerdown', (e) => {
        if (e.button) return;
        c.setPointerCapture(e.pointerId);
        const p = pos(e);
        P.set(e.pointerId, p);
        user();
        if (P.size === 1) {
          start = { ...p, t: Date.now() }; panning = false;
          grab = this.h.grab ? this.h.grab(p.x, p.y, e) : null;
        } else {
          if (grab && grab.cancel) grab.cancel();
          grab = null; start = null;
          if (P.size === 2) startPinch();
        }
      });
      c.addEventListener('pointermove', (e) => {
        const old = P.get(e.pointerId);
        if (!old) return;
        const p = pos(e);
        P.set(e.pointerId, p);
        user();
        if (P.size === 2 && pinch) {
          const [a, b] = [...P.values()], x = (a.x + b.x) / 2, y = (a.y + b.y) / 2;
          if (!this.follow) this.view.panBy(x - pinch.x, y - pinch.y);
          pinch.x = x; pinch.y = y;
          this.zoomTo(pinch.z + Math.log2(Math.max(10, Math.hypot(a.x - b.x, a.y - b.y)) / pinch.d), x, y);
          return;
        }
        if (P.size !== 1) return;
        if (!panning && start && Math.hypot(p.x - start.x, p.y - start.y) < (e.pointerType === 'mouse' ? 4 : 9)) return;
        if (grab) { panning = true; grab.move(p.x, p.y); return; }
        const from = panning || !start ? old : start;
        panning = true;
        this.follow = false;
        this.view.panBy(p.x - from.x, p.y - from.y);
        this.redraw();
      });
      const end = (e) => {
        if (!P.delete(e.pointerId)) return;
        const p = pos(e);
        if (P.size === 0) {
          const tap = start && !panning && e.type === 'pointerup';
          if (grab) { if (e.type === 'pointercancel') grab.cancel && grab.cancel(); else grab.up(p.x, p.y, !panning); }
          else if (tap) {
            const now = Date.now();
            if (!this.h.tap(p.x, p.y)) {
              if (now - lastTap < 350) { this.zoomTo(this.view.zoom + 1, p.x, p.y); lastTap = 0; } else lastTap = now;
            }
          }
          grab = start = pinch = null; panning = false;
        } else if (P.size === 2) startPinch();
        else pinch = null;
      };
      c.addEventListener('pointerup', end);
      c.addEventListener('pointercancel', end);
      c.addEventListener('wheel', (e) => {
        e.preventDefault(); user();
        const p = pos(e), unit = e.deltaMode === 1 ? 30 : 1;
        this.zoomTo(this.view.zoom - G.clamp(e.deltaY * unit, -150, 150) / 220, p.x, p.y);
      }, { passive: false });
      c.addEventListener('contextmenu', (e) => e.preventDefault());
      c.addEventListener('keydown', (e) => {
        const d = { ArrowLeft: [80, 0], ArrowRight: [-80, 0], ArrowUp: [0, 80], ArrowDown: [0, -80] }[e.key];
        if (d) { this.follow = false; this.view.panBy(d[0], d[1]); this.redraw(); }
        else if (e.key === '+' || e.key === ';') this.zoomTo(this.view.zoom + 0.5);
        else if (e.key === '-') this.zoomTo(this.view.zoom - 0.5);
        else return;
        e.preventDefault(); user();
      });
    }
  }

  window.MapKit = { LAYERS, COLOR, WalkMap, drawRoute, badge, strokePath };
})();
