/* 座標計算・ルート照合（画面に依存しない純粋な処理。Node でテストできる） */
(function (root) {
  'use strict';

  const R = 6371008.8;
  const RAD = Math.PI / 180;
  const CELL = 5; // 通過記録の刻み(m)
  const SAVE_V = 1; // 進捗の保存形式。CELL など、意味が変わる変更をしたら上げる

  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
  const norm360 = (d) => ((d % 360) + 360) % 360;
  /** a から b への角度差 (-180..180)。右回りが正 */
  const angleDiff = (a, b) => {
    const d = norm360(b - a);
    return d > 180 ? d - 360 : d;
  };

  function toWorld(lat, lon) {
    const s = Math.sin(clamp(lat, -85.05, 85.05) * RAD);
    return { x: lon / 360 + 0.5, y: 0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI) };
  }
  function fromWorld(x, y) {
    return { lat: Math.atan(Math.sinh(Math.PI * (1 - 2 * y))) / RAD, lon: (x - 0.5) * 360 };
  }

  function dist(a, b) {
    const dLat = (b.lat - a.lat) * RAD, dLon = (b.lon - a.lon) * RAD;
    const h = Math.sin(dLat / 2) ** 2 +
      Math.cos(a.lat * RAD) * Math.cos(b.lat * RAD) * Math.sin(dLon / 2) ** 2;
    return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
  }
  function bearing(a, b) {
    const dLon = (b.lon - a.lon) * RAD, la = a.lat * RAD, lb = b.lat * RAD;
    return norm360(Math.atan2(Math.sin(dLon) * Math.cos(lb),
      Math.cos(la) * Math.sin(lb) - Math.sin(la) * Math.cos(lb) * Math.cos(dLon)) / RAD);
  }
  const compassName = (deg) =>
    ['北', '北東', '東', '南東', '南', '南西', '西', '北西'][Math.round(norm360(deg) / 45) % 8];

  /** 点の並びから、距離つきのルートを作る */
  function buildRoute(points) {
    const pts = points.map((p) => (p.memo ? { lat: p.lat, lon: p.lon, memo: p.memo } : { lat: p.lat, lon: p.lon }));
    const cum = [0];
    for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + dist(pts[i - 1], pts[i]));
    const route = { pts, cum, total: pts.length ? cum[cum.length - 1] : 0 };
    route.overlap = hasOverlap(route);
    return route;
  }

  /** along(m) が属する線分の番号 */
  function segIndex(route, along) {
    const c = route.cum;
    let lo = 0, hi = c.length - 2;
    while (lo < hi) {
      const m = (lo + hi + 1) >> 1;
      if (c[m] <= along) lo = m; else hi = m - 1;
    }
    return Math.max(0, lo);
  }
  function pointAt(route, along) {
    const { pts, cum } = route;
    if (pts.length < 2) return pts[0] && { lat: pts[0].lat, lon: pts[0].lon };
    const a = clamp(along, 0, route.total), i = segIndex(route, a);
    const len = cum[i + 1] - cum[i], t = len ? (a - cum[i]) / len : 0;
    return {
      lat: pts[i].lat + (pts[i + 1].lat - pts[i].lat) * t,
      lon: pts[i].lon + (pts[i + 1].lon - pts[i].lon) * t,
    };
  }
  /** from〜to(m) の部分だけを切り出した点の並び */
  function slice(route, from, to) {
    const out = [pointAt(route, from)];
    for (let i = segIndex(route, from) + 1; i < route.pts.length && route.cum[i] < to; i++) {
      if (route.cum[i] > from) out.push(route.pts[i]);
    }
    out.push(pointAt(route, to));
    return out;
  }

  /** 往復など、逆向きに重なる区間があるか（あれば左右にずらして描く） */
  function hasOverlap(route) {
    if (route.total < 40) return false;
    const step = Math.max(15, route.total / 600), s = [];
    for (let a = step / 2; a < route.total; a += step) {
      const p = pointAt(route, a), i = segIndex(route, a);
      s.push({ a, lat: p.lat, lon: p.lon, b: bearing(route.pts[i], route.pts[i + 1]) });
    }
    for (let i = 0; i < s.length; i++) {
      for (let j = i + 1; j < s.length; j++) {
        if (Math.abs(angleDiff(s[i].b, s[j].b)) > 150 && dist(s[i], s[j]) < step * 0.6) return true;
      }
    }
    return false;
  }

  /** 各線分への最近点。[{along, dist, seg, lat, lon}] */
  function projections(route, p) {
    const { pts, cum } = route, out = [];
    const kx = R * RAD * Math.cos(p.lat * RAD), ky = R * RAD;
    for (let i = 0; i + 1 < pts.length; i++) {
      const ax = (pts[i].lon - p.lon) * kx, ay = (pts[i].lat - p.lat) * ky;
      const bx = (pts[i + 1].lon - p.lon) * kx, by = (pts[i + 1].lat - p.lat) * ky;
      const dx = bx - ax, dy = by - ay, l2 = dx * dx + dy * dy;
      if (!l2) continue;
      const t = clamp(-(ax * dx + ay * dy) / l2, 0, 1);
      out.push({
        seg: i,
        along: cum[i] + (cum[i + 1] - cum[i]) * t,
        dist: Math.hypot(ax + dx * t, ay + dy * t),
        lat: pts[i].lat + (pts[i + 1].lat - pts[i].lat) * t,
        lon: pts[i].lon + (pts[i + 1].lon - pts[i].lon) * t,
      });
    }
    return out;
  }
  const nearest = (route, p) =>
    projections(route, p).reduce((m, c) => (!m || c.dist < m.dist ? c : m), null);

  /**
   * ルート上を歩けているかの判定と、通過区間の記録。
   * 往復・交差・周回で同じ場所を2回通るルートでも正しく記録できるよう、
   * 近さだけでなく「直前の位置からの連続性」と「進行方向」も見て照合する。
   */
  class Tracker {
    constructor(route, opt = {}) {
      this.route = route;
      this.tol = opt.tolerance || 25;
      this.maxGap = opt.maxGap || 150; // 測位の間があいても通過とみなす上限(m)
      this.cells = new Uint8Array(Math.max(1, Math.ceil(route.total / CELL)));
      this.status = 'wait'; // wait | on | off | poor
      this.cursor = 0;
      this.last = null;     // 最後にルート上だった時 {along, fix}
      this.strayed = false; // last の後でルートを外れたか
      this.offCount = 0;
      this.anchor = null;
      this.dir = null;      // 実際の移動方向
      this.reverse = 0;
      this.goal = false;
    }

    update(fix) {
      const ev = { status: this.status, changed: false, gap: null, goal: false };
      const acc = fix.acc || 0;
      if (acc > 60) return this._set(ev, 'poor');
      if (!this.anchor) this.anchor = fix;
      else if (dist(this.anchor, fix) >= Math.max(12, acc * 0.5)) {
        this.dir = bearing(this.anchor, fix);
        this.anchor = fix;
      }

      const all = projections(this.route, fix);
      let best = null, near = null;
      for (const c of all) {
        if (!near || c.dist < near.dist) near = c;
        if (c.dist > this.tol) continue;
        c.turn = this.dir === null ? null
          : Math.abs(angleDiff(bearing(this.route.pts[c.seg], this.route.pts[c.seg + 1]), this.dir));
        const dirCost = c.turn === null ? 0 : 15 * (1 - Math.cos(c.turn * RAD));
        c.cost = c.dist + dirCost + Math.min(25, Math.abs(c.along - this.cursor) * 0.1);
        // 同点なら先へ進む側を選ぶ（折り返し地点）
        if (!best || c.cost < best.cost - 1e-6 || (Math.abs(c.cost - best.cost) <= 1e-6 && c.along > best.along)) best = c;
      }
      ev.nearest = near;

      if (!best) {
        this.strayed = true;
        this.offCount++;
        // 1回だけの測位の飛びでは「外れた」としない
        if (this.offCount >= 2 || !near || near.dist > this.tol * 2) return this._set(ev, 'off');
        return this._set(ev, this.status === 'poor' ? 'wait' : this.status);
      }

      this.offCount = 0;
      const prev = this.last;
      if (prev) {
        const gap = Math.abs(best.along - prev.along);
        const natural = dist(prev.fix, fix) * 1.6 + 15;
        const a = Math.min(prev.along, best.along), b = Math.max(prev.along, best.along);
        if (gap <= (this.strayed ? 40 : Math.min(this.maxGap, Math.max(40, natural)))) this.mark(a, b);
        else {
          this.mark(best.along - CELL, best.along + CELL);
          // 画面消灯などで記録が途切れた可能性。勝手に通過扱いにはせず、利用者に確認する
          if (!this.strayed && gap <= natural) ev.gap = { from: a, to: b };
        }
      } else this.mark(best.along - CELL, best.along + CELL);
      this.last = { along: best.along, fix };
      this.strayed = false;
      this.cursor = best.along;
      this.reverse = best.turn !== null && best.turn > 130 ? this.reverse + 1 : 0;

      // ゴール付近では端のマスまで塗る
      const { pts, total } = this.route;
      if (total - best.along <= 10) this.mark(best.along, total);
      if (best.along <= 10) this.mark(0, best.along);
      const loop = dist(pts[0], pts[pts.length - 1]) < this.tol * 2;
      if (!this.goal && total - best.along <= Math.min(15, total * 0.2) && (!loop || this.ratio() >= 0.5)) {
        this.goal = ev.goal = true;
      }
      ev.match = best;
      return this._set(ev, 'on');
    }
    _set(ev, s) {
      this.status = ev.status = s;
      return ev;
    }
    mark(a, b) {
      const n = this.cells.length;
      const i1 = clamp(Math.floor(Math.min(b, this.route.total) / CELL), 0, n - 1);
      for (let i = clamp(Math.floor(a / CELL), 0, n - 1); i <= i1; i++) this.cells[i] = 1;
    }
    ratio() {
      let d = 0;
      this.runs().forEach((r) => { if (r.done) d += r.to - r.from; });
      return this.route.total ? d / this.route.total : 0;
    }
    /** 通過／未通過の連続区間 [{from,to,done}] */
    runs() {
      const out = [], c = this.cells;
      for (let i = 0; i < c.length; i++) {
        const to = i === c.length - 1 ? this.route.total : (i + 1) * CELL;
        const l = out[out.length - 1];
        if (l && l.done === !!c[i]) l.to = to;
        else out.push({ from: i * CELL, to, done: !!c[i] });
      }
      return out;
    }
    save() {
      return { v: SAVE_V, cells: Array.from(this.cells).join(''), cursor: this.cursor, goal: this.goal };
    }
    /** 復元。版やルートの長さが合わなければ何も変えずに false を返す */
    load(s) {
      if (!s || s.v !== SAVE_V || typeof s.cells !== 'string' || s.cells.length !== this.cells.length) return false;
      for (let i = 0; i < this.cells.length; i++) this.cells[i] = s.cells[i] === '1' ? 1 : 0;
      this.cursor = clamp(+s.cursor || 0, 0, this.route.total);
      this.goal = !!s.goal;
      return true;
    }
  }

  /** 線の折れ方から曲がり角の案内を作る。出発・曲がり角・メモ地点・到着 */
  function directions(route) {
    const { pts, cum, total } = route;
    if (pts.length < 2 || !total) return [];
    const W = 12, cand = [];
    for (let i = 1; i < pts.length - 1; i++) {
      if (cum[i] < 3 || cum[i] > total - 3) continue;
      const a = pointAt(route, cum[i] - W), b = pointAt(route, cum[i] + W);
      const ang = angleDiff(bearing(a, pts[i]), bearing(pts[i], b));
      if (Math.abs(ang) >= 35) cand.push({ along: cum[i], ang });
    }
    // 角を丸く描いた場合など、近接する曲がりは一番大きいものにまとめる
    const keep = [];
    cand.sort((p, q) => Math.abs(q.ang) - Math.abs(p.ang)).forEach((c) => {
      if (keep.every((k) => Math.abs(k.along - c.along) > 20)) keep.push(c);
    });
    const steps = keep.map((c) => {
      const m = Math.abs(c.ang), side = c.ang > 0 ? '右' : '左';
      return {
        along: c.along, kind: m > 150 ? 'uturn' : c.ang > 0 ? 'right' : 'left',
        text: m > 150 ? '折り返す' : m < 60 ? `斜め${side}へ進む` : `${side}へ曲がる`,
      };
    });
    pts.forEach((p, i) => {
      if (!p.memo || i === 0 || i === pts.length - 1) return;
      const s = steps.find((q) => Math.abs(q.along - cum[i]) < 8 && !q.memo);
      if (s) s.memo = p.memo;
      else steps.push({ along: cum[i], kind: 'memo', text: 'そのまま進む', memo: p.memo });
    });
    steps.sort((a, b) => a.along - b.along);
    const last = pts.length - 1;
    steps.unshift({ along: 0, kind: 'start', text: '出発', memo: pts[0].memo });
    steps.push({ along: total, kind: 'goal', text: '到着', memo: pts[last].memo });
    return steps;
  }

  /** 線の簡略化（Douglas-Peucker）。メモつきの点は残す */
  function simplify(points, tolM) {
    if (points.length < 3) return points.slice();
    const keep = new Uint8Array(points.length);
    keep[0] = keep[points.length - 1] = 1;
    const stack = [];
    let from = 0;
    points.forEach((p, i) => {
      if (i && (p.memo || i === points.length - 1)) { keep[i] = 1; stack.push([from, i]); from = i; }
    });
    while (stack.length) {
      const [a, b] = stack.pop();
      const base = points[a], kx = R * RAD * Math.cos(base.lat * RAD), ky = R * RAD;
      const ex = (points[b].lon - base.lon) * kx, ey = (points[b].lat - base.lat) * ky, l2 = ex * ex + ey * ey;
      let max = 0, at = -1;
      for (let i = a + 1; i < b; i++) {
        const x = (points[i].lon - base.lon) * kx, y = (points[i].lat - base.lat) * ky;
        const t = l2 ? clamp((x * ex + y * ey) / l2, 0, 1) : 0;
        const d = Math.hypot(x - ex * t, y - ey * t);
        if (d > max) { max = d; at = i; }
      }
      if (max > tolM) { keep[at] = 1; stack.push([a, at], [at, b]); }
    }
    return points.filter((_, i) => keep[i]);
  }

  function encodePolyline(points) {
    let out = '', pa = 0, po = 0;
    const put = (v) => {
      v = v < 0 ? ~(v << 1) : v << 1;
      while (v >= 32) { out += String.fromCharCode((32 | (v & 31)) + 63); v >>= 5; }
      out += String.fromCharCode(v + 63);
    };
    for (const p of points) {
      const a = Math.round(p.lat * 1e5), o = Math.round(p.lon * 1e5);
      put(a - pa); put(o - po); pa = a; po = o;
    }
    return out;
  }
  function decodePolyline(str) {
    const out = [];
    let i = 0, la = 0, lo = 0;
    const get = () => {
      let r = 0, sh = 0, b;
      do {
        if (i >= str.length) throw new Error('ルートの文字列が途中で切れています');
        b = str.charCodeAt(i++) - 63;
        r |= (b & 31) << sh; sh += 5;
      } while (b >= 32);
      return r & 1 ? ~(r >> 1) : r >> 1;
    };
    while (i < str.length) { la += get(); lo += get(); out.push({ lat: la / 1e5, lon: lo / 1e5 }); }
    return out;
  }

  const fmtDist = (m) => (m < 1000 ? `${Math.round(m)} m` : `${(m / 1000).toFixed(m < 10000 ? 2 : 1)} km`);
  const fmtTime = (min) => {
    const t = Math.max(0, Math.round(min));
    return t < 60 ? `${t}分` : `${Math.floor(t / 60)}時間${t % 60 ? (t % 60) + '分' : ''}`;
  };

  const api = {
    RAD, clamp, norm360, angleDiff, toWorld, fromWorld, dist, bearing, compassName,
    buildRoute, pointAt, slice, nearest, Tracker, directions, simplify,
    encodePolyline, decodePolyline, fmtDist, fmtTime,
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.Geo = api;
})(typeof self !== 'undefined' ? self : this);
