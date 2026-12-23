/* ルートの読み書き（GPX / GeoJSON / 共有リンク） */
(function () {
  'use strict';
  const G = window.Geo;
  const MAX_POINTS = 1000;
  const MAX_FILE = 10 * 1024 * 1024;

  const esc = (s) => String(s).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')
    .replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[c]));
  const at = (p) => `lat="${p.lat.toFixed(6)}" lon="${p.lon.toFixed(6)}"`;

  /** 外部から来たデータの検査。問題があれば例外 */
  function clean(name, points) {
    const out = [];
    for (const p of points) {
      const lat = Number(p.lat), lon = Number(p.lon);
      if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 85 || Math.abs(lon) > 180) {
        throw new Error('緯度・経度が正しくない点が含まれています。');
      }
      const memo = p.memo ? String(p.memo).trim().slice(0, 60) : '';
      const l = out[out.length - 1];
      if (l && l.lat === lat && l.lon === lon) { if (memo) l.memo = memo; continue; }
      out.push(memo ? { lat, lon, memo } : { lat, lon });
    }
    if (out.length < 2) throw new Error('ルートの点が2つ以上見つかりませんでした。');
    let pts = out;
    for (let tol = 2; pts.length > MAX_POINTS && tol < 200; tol *= 1.6) pts = G.simplify(out, tol);
    if (pts.length > MAX_POINTS) throw new Error('点が多すぎて読み込めません。');
    return { name: String(name || '').trim().slice(0, 60) || '読み込んだルート', points: pts, reduced: pts.length < out.length };
  }

  const gpxWrap = (body) => `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="Sanpo Route" xmlns="http://www.topografix.com/GPX/1/1">
${body}
</gpx>
`;
  function toGPX(name, pts) {
    const memo = pts.filter((p) => p.memo).map((p) => `  <wpt ${at(p)}><name>${esc(p.memo)}</name></wpt>`);
    const rte = pts.map((p) => `    <rtept ${at(p)}>${p.memo ? `<name>${esc(p.memo)}</name>` : ''}</rtept>`);
    const trk = pts.map((p) => `      <trkpt ${at(p)}/>`);
    return gpxWrap([...memo,
      `  <rte>\n    <name>${esc(name)}</name>`, ...rte, '  </rte>',
      `  <trk>\n    <name>${esc(name)}</name>\n    <trkseg>`, ...trk, '    </trkseg>\n  </trk>'].join('\n'));
  }
  function trackGPX(name, track) {
    return gpxWrap(`  <trk>\n    <name>${esc(name)}</name>\n    <trkseg>\n` +
      track.map((p) => `      <trkpt ${at(p)}><time>${new Date(p.t).toISOString()}</time></trkpt>`).join('\n') +
      '\n    </trkseg>\n  </trk>');
  }
  function toGeoJSON(name, pts) {
    const c = (p) => [+p.lon.toFixed(6), +p.lat.toFixed(6)];
    return JSON.stringify({
      type: 'FeatureCollection',
      features: [
        { type: 'Feature', properties: { name }, geometry: { type: 'LineString', coordinates: pts.map(c) } },
        ...pts.filter((p) => p.memo).map((p) => ({
          type: 'Feature', properties: { name: p.memo }, geometry: { type: 'Point', coordinates: c(p) },
        })),
      ],
    }, null, 1);
  }

  /** 線とは別に記録された地点名を、近くのルート上へメモとして差し込む */
  function attachMemos(points, memos) {
    let pts = points;
    for (const m of memos) {
      if (!m.memo || pts.length < 2) continue;
      const r = G.buildRoute(pts), n = G.nearest(r, m);
      if (!n || n.dist > 50) continue;
      const near = [n.seg, n.seg + 1].find((i) => Math.abs(r.cum[i] - n.along) < 2);
      if (near !== undefined) { if (!pts[near].memo) pts[near].memo = m.memo; }
      else pts = [...pts.slice(0, n.seg + 1), { lat: n.lat, lon: n.lon, memo: m.memo }, ...pts.slice(n.seg + 1)];
    }
    return pts;
  }
  function parseGPX(text) {
    const doc = new DOMParser().parseFromString(text, 'application/xml');
    if (doc.getElementsByTagName('parsererror').length) throw new Error('GPXファイルとして読み取れませんでした。');
    const els = (el, t) => [...el.getElementsByTagNameNS('*', t)];
    const child = (el, t) => { const c = [...el.children].find((e) => e.localName === t); return c ? c.textContent.trim() : ''; };
    const num = (e, a) => (e.hasAttribute(a) ? parseFloat(e.getAttribute(a)) : NaN);
    const read = (e) => ({ lat: num(e, 'lat'), lon: num(e, 'lon'), memo: child(e, 'name') });
    const own = doc.documentElement.getAttribute('creator') === 'Sanpo Route';
    const rte = els(doc, 'rte')[0], trk = els(doc, 'trk')[0];
    let src = null, pts = [];
    if (rte && (own || !trk)) { src = rte; pts = els(rte, 'rtept').map(read); }
    else if (trk) { src = trk; pts = els(trk, 'trkpt').map((e) => ({ ...read(e), memo: '' })); }
    const meta = els(doc, 'metadata')[0];
    const r = clean((src && child(src, 'name')) || (meta && child(meta, 'name')), pts);
    if (!(own && rte)) r.points = clean(r.name, attachMemos(r.points, els(doc, 'wpt').map(read))).points;
    return r;
  }
  function parseGeoJSON(text) {
    let j;
    try { j = JSON.parse(text); } catch (e) { throw new Error('GeoJSONファイルとして読み取れませんでした。'); }
    const feats = j && j.type === 'FeatureCollection' && Array.isArray(j.features) ? j.features
      : j && j.type === 'Feature' ? [j] : [{ geometry: j, properties: {} }];
    let line = null; const memos = [];
    const pt = (c) => ({ lon: Array.isArray(c) ? c[0] : NaN, lat: Array.isArray(c) ? c[1] : NaN });
    for (const f of feats) {
      const g = f && f.geometry, nm = f && f.properties && f.properties.name;
      if (!g || !Array.isArray(g.coordinates)) continue;
      if (!line && g.type === 'LineString') line = { name: nm, pts: g.coordinates.map(pt) };
      else if (!line && g.type === 'MultiLineString') line = { name: nm, pts: g.coordinates.flat().map(pt) };
      else if (g.type === 'Point' && nm) memos.push({ ...pt(g.coordinates), memo: String(nm) });
    }
    if (!line) throw new Error('ルート（線）のデータが見つかりませんでした。');
    const r = clean(line.name, line.pts);
    r.points = clean(r.name, attachMemos(r.points, memos)).points;
    return r;
  }
  async function readFile(file) {
    if (file.size > MAX_FILE) throw new Error('ファイルが大きすぎます（10MBまで）。');
    const text = (await file.text()).replace(/^\ufeff/, '').trim();
    if (text[0] !== '<' && text[0] !== '{') throw new Error('GPXかGeoJSONのファイルを選んでください。');
    const r = text[0] === '<' ? parseGPX(text) : parseGeoJSON(text);
    if (r.name === '読み込んだルート') r.name = file.name.replace(/\.[^.]+$/, '').slice(0, 60) || r.name;
    return r;
  }

  /* 共有リンク：ルートは URL の # 以降に入るため、サーバーへは送信されない */
  function toHash(name, pts) {
    const memo = pts.map((p, i) => (p.memo ? [i, p.memo] : null)).filter(Boolean);
    const bytes = new TextEncoder().encode(JSON.stringify({ v: 1, n: name, p: G.encodePolyline(pts), m: memo }));
    let bin = '';
    bytes.forEach((b) => { bin += String.fromCharCode(b); });
    return '#r=' + btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }
  function fromHash(hash) {
    const m = /[#&]r=([\w-]+)/.exec(hash || '');
    if (!m) return null;
    try {
      const bin = atob(m[1].replace(/-/g, '+').replace(/_/g, '/'));
      const o = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(bin, (c) => c.charCodeAt(0))));
      const pts = G.decodePolyline(String(o.p));
      (Array.isArray(o.m) ? o.m : []).forEach((e) => { if (Array.isArray(e) && pts[e[0]]) pts[e[0]].memo = String(e[1]); });
      return clean(o.n, pts);
    } catch (e) {
      throw new Error('共有リンクが壊れているか、途中で切れています。');
    }
  }

  function download(filename, text, type) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([text], { type }));
    a.download = filename;
    document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
  }
  const fileName = (name, ext) => (name.replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 40) || 'route') + '.' + ext;

  window.RouteIO = { toGPX, trackGPX, toGeoJSON, readFile, toHash, fromHash, download, fileName };
})();
