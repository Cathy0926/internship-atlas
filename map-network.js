/* Canvas renderer + smooth zoom for the internship map (實習地圖.dc.html).
   Lines and rings sit on one canvas that is redrawn only when the view
   changes; pulsing dots and travelling lights sit on a second one that is
   redrawn every frame. Both use the live map projection, so they stay sharp
   and locked to the basemap throughout a zoom. */
(function () {
  const RED = '163,31,52';
  const TAU = Math.PI * 2;
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

  // ---- Tunables -----------------------------------------------------------
  const LINE_OPACITY = 0.32;
  const RING_OPACITY = 0.16;
  const SHOW_FLIGHTS = true;   // travelling lights along the routes
  const FLIGHT_SPEED = 26;     // px per second at world zoom
  const ZOOM_EASE_MS = 110;    // larger = softer, slower zoom

  // Replaces Leaflet's stepped CSS zoom with a continuous, interruptible one.
  // Covers Ctrl+wheel / trackpad pinch, the +/- control, double click and keys.
  function installSmoothZoom(L, map, el, onPlainWheel) {
    let raf = 0;
    let target = map.getZoom();
    let anchorPt = null;
    let anchorLL = null;
    let last = 0;

    const finish = () => {
      cancelAnimationFrame(raf);
      raf = 0;
      map._moveEnd(true);
    };
    const baseStop = map._stop;
    map._stop = function () {
      if (raf) finish();
      return baseStop.call(map);
    };

    const step = (now) => {
      const dt = Math.min(64, now - last);
      last = now;
      const z = map.getZoom();
      let next = z + (target - z) * (1 - Math.exp(-dt / ZOOM_EASE_MS));
      const done = Math.abs(target - next) < 0.002;
      if (done) next = target;
      const offset = anchorPt.subtract(map.getSize().divideBy(2));
      const center = map.unproject(map.project(anchorLL, next).subtract(offset), next);
      map._move(center, next, done ? undefined : { flyTo: true });
      if (done) finish();
      else raf = requestAnimationFrame(step);
    };

    const zoomTo = (zoom, point) => {
      const from = raf ? target : map.getZoom();
      target = clamp(zoom, map.getMinZoom(), map.getMaxZoom());
      if (target === from && !raf) return map;
      const running = raf;
      if (!running) {
        map._stop();
        map._moveStart(true, false);
      }
      // Keep the anchor while the pointer stays put, or rounding adds up.
      if (!running || !anchorPt.equals(point)) {
        anchorPt = point;
        anchorLL = map.containerPointToLatLng(point);
      }
      if (!running) {
        last = performance.now();
        raf = requestAnimationFrame(step);
      }
      return map;
    };
    const goal = () => (raf ? target : map.getZoom());

    map.setZoom = (zoom) => zoomTo(zoom, map.getSize().divideBy(2));
    map.setZoomAround = (at, zoom) =>
      zoomTo(zoom, at instanceof L.Point ? at : map.latLngToContainerPoint(at));
    // Relative steps build on the pending goal, so quick clicks add up.
    map.zoomIn = (d) => map.setZoom(goal() + (d || 1));
    map.zoomOut = (d) => map.setZoom(goal() - (d || 1));

    el.addEventListener('wheel', (e) => {
      if (!(e.ctrlKey || e.metaKey)) { onPlainWheel(); return; }
      e.preventDefault();
      const px = e.deltaY * (e.deltaMode === 1 ? 33 : 1);
      zoomTo(goal() - clamp(px * 0.01, -0.75, 0.75), map.mouseEventToContainerPoint(e));
    }, { passive: false });
  }

  function glowSprite() {
    const c = document.createElement('canvas');
    c.width = c.height = 64;
    const g = c.getContext('2d');
    const grad = g.createRadialGradient(32, 32, 0, 32, 32, 32);
    grad.addColorStop(0, `rgba(${RED},0.9)`);
    grad.addColorStop(0.35, `rgba(${RED},0.4)`);
    grad.addColorStop(1, `rgba(${RED},0)`);
    g.fillStyle = grad;
    g.fillRect(0, 0, 64, 64);
    return c;
  }

  // routes: [{ pts:[[lat,lng]], weight, group, popup() }]
  // nodes:  [{ lat, lng, r, popup() }]
  function createNetwork(L, map, routes, nodes) {
    const el = map.getContainer();
    el.leafletMap = map; // handle for the browser console
    const pane = map.createPane('network');
    pane.style.zIndex = 450;
    pane.style.pointerEvents = 'none';
    const makeLayer = () => {
      const c = document.createElement('canvas');
      c.style.position = 'absolute';
      pane.appendChild(c);
      return { c, g: c.getContext('2d') };
    };
    const base = makeLayer();
    const live = makeLayer();
    const glow = glowSprite();
    const still = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    // Project once at zoom 0; any zoom is then just a multiply.
    const world = (lat, lng) => map.project([lat, lng], 0);
    routes.forEach((r) => {
      r.w = new Float64Array(r.pts.length * 2);
      r.s = new Float32Array(r.pts.length * 2);
      r.pts.forEach(([lat, lng], i) => {
        const p = world(lat, lng);
        r.w[i * 2] = p.x;
        r.w[i * 2 + 1] = p.y;
      });
      r.cum = [0];
      for (let i = 2; i < r.w.length; i += 2) {
        r.cum.push(r.cum[r.cum.length - 1] + Math.hypot(r.w[i] - r.w[i - 2], r.w[i + 1] - r.w[i - 1]));
      }
      r.len = r.cum[r.cum.length - 1];
    });
    const placeNode = (n) => { n.w = world(n.lat, n.lng); };
    nodes.forEach(placeNode);

    // One light per city, on its busiest route; hundreds would be noise.
    const byCity = new Map();
    routes.forEach((r) => {
      const cur = byCity.get(r.group);
      if (!cur || r.weight > cur.weight) byCity.set(r.group, r);
    });
    const flights = [...byCity.values()]
      .filter((r) => r.len > 0.5)
      .map((r) => ({ r, phase: Math.random(), ms: clamp((r.len * 6 / FLIGHT_SPEED) * 1000, 2600, 9000) }));

    let W = 0, H = 0, dpr = 1, dirty = true, revealAt = 0, raf = 0, onScreen = true;
    let hover = null;

    const resize = () => {
      const s = map.getSize();
      W = s.x; H = s.y;
      dpr = Math.min(2, window.devicePixelRatio || 1);
      [base, live].forEach(({ c }) => {
        c.width = Math.round(W * dpr);
        c.height = Math.round(H * dpr);
        c.style.width = W + 'px';
        c.style.height = H + 'px';
      });
      dirty = true;
    };
    const begin = ({ g }) => {
      g.setTransform(dpr, 0, 0, dpr, 0, 0);
      g.globalAlpha = 1;
      g.clearRect(0, 0, W, H);
    };
    const revealed = (now, delay, dur) => (revealAt ? clamp((now - revealAt - delay) / dur, 0, 1) : 0);

    function drawBase(now) {
      dirty = false;
      const pan = map._getMapPanePos();
      const org = map.getPixelOrigin();
      const k = Math.pow(2, map.getZoom());
      const ox = pan.x - org.x;
      const oy = pan.y - org.y;
      const corner = L.point(-pan.x, -pan.y);
      L.DomUtil.setPosition(base.c, corner);
      L.DomUtil.setPosition(live.c, corner);

      const g = base.g;
      begin(base);
      g.lineCap = g.lineJoin = 'round';
      g.strokeStyle = `rgb(${RED})`;
      routes.forEach((r, i) => {
        let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
        for (let j = 0; j < r.w.length; j += 2) {
          const x = (r.s[j] = r.w[j] * k + ox);
          const y = (r.s[j + 1] = r.w[j + 1] * k + oy);
          if (x < x0) x0 = x;
          if (x > x1) x1 = x;
          if (y < y0) y0 = y;
          if (y > y1) y1 = y;
        }
        r.on = x1 > -9 && x0 < W + 9 && y1 > -9 && y0 < H + 9;
        const a = revealed(now, i * 12, 500);
        if (a < 1) dirty = true;
        if (!r.on || !a) return;
        g.globalAlpha = LINE_OPACITY * a;
        g.lineWidth = r.weight;
        // Only stroke segments near the view: zoomed in, a route runs tens of
        // thousands of px off-screen and is very slow to rasterise whole.
        g.beginPath();
        let pen = false;
        for (let j = 2; j < r.s.length; j += 2) {
          const ax = r.s[j - 2], ay = r.s[j - 1], bx = r.s[j], by = r.s[j + 1];
          if ((ax < -9 && bx < -9) || (ax > W + 9 && bx > W + 9) ||
              (ay < -9 && by < -9) || (ay > H + 9 && by > H + 9)) { pen = false; continue; }
          if (!pen) g.moveTo(ax, ay);
          g.lineTo(bx, by);
          pen = true;
        }
        g.stroke();
      });

      const a = revealed(now, 300, 450);
      g.globalAlpha = RING_OPACITY * a;
      g.lineWidth = 1.5;
      nodes.forEach((n) => {
        n.x = n.w.x * k + ox;
        n.y = n.w.y * k + oy;
        n.on = n.x > -30 && n.x < W + 30 && n.y > -30 && n.y < H + 30;
        if (!n.on || !a) return;
        g.beginPath();
        g.arc(n.x, n.y, n.r, 0, TAU);
        g.stroke();
      });
    }

    function drawLive(now) {
      const g = live.g;
      begin(live);
      const a = revealed(now, 300, 450);
      if (!a) return;
      const pulse = still ? 0.5 : 0.5 - 0.5 * Math.cos((now / 1800) * TAU);
      const breathe = still ? 1 : 1.06 - 0.06 * Math.cos((now / 3400) * TAU);

      g.globalAlpha = a * (0.1 + 0.22 * pulse);
      nodes.forEach((n) => {
        if (!n.on) return;
        const R = Math.max(2, n.r * 0.22) * breathe + 3 + 4 * pulse;
        g.drawImage(glow, n.x - R, n.y - R, R * 2, R * 2);
      });
      g.globalAlpha = a * (0.3 + 0.2 * pulse);
      g.fillStyle = `rgb(${RED})`;
      nodes.forEach((n) => {
        if (!n.on) return;
        g.beginPath();
        g.arc(n.x, n.y, Math.max(2, n.r * 0.22) * breathe, 0, TAU);
        g.fill();
      });

      const fa = revealed(now, 1200, 800);
      if (still || !SHOW_FLIGHTS || !fa) return;
      g.fillStyle = '#fff';
      flights.forEach(({ r, phase, ms }) => {
        if (!r.on) return;
        const t = (now / ms + phase) % 1;
        const d = t * r.len;
        let lo = 1, hi = r.cum.length - 1;
        while (lo < hi) {
          const m = (lo + hi) >> 1;
          if (r.cum[m] < d) lo = m + 1; else hi = m;
        }
        const f = (d - r.cum[lo - 1]) / (r.cum[lo] - r.cum[lo - 1] || 1);
        const j = lo * 2;
        const x = r.s[j - 2] + (r.s[j] - r.s[j - 2]) * f;
        const y = r.s[j - 1] + (r.s[j + 1] - r.s[j - 1]) * f;
        // Fade at both ends so lights never pop in or out.
        g.globalAlpha = fa * Math.min(1, t * 10, (1 - t) * 10);
        g.drawImage(glow, x - 7, y - 7, 14, 14);
        g.beginPath();
        g.arc(x, y, 2, 0, TAU);
        g.fill();
      });
    }

    const frame = (now) => {
      raf = 0;
      if (!el.isConnected) return;
      if (dirty) drawBase(now);
      drawLive(now);
      if (hover) { el.style.cursor = hit(hover) ? 'pointer' : ''; hover = null; }
      if (onScreen) raf = requestAnimationFrame(frame);
    };
    const wake = () => { if (!raf && onScreen) raf = requestAnimationFrame(frame); };

    function hit(p) {
      if (!revealAt) return null;
      let best = null, bestD = Infinity;
      nodes.forEach((n) => {
        if (!n.on) return;
        const d = Math.hypot(n.x - p.x, n.y - p.y);
        if (d <= Math.max(n.r, 8) && d < bestD) { best = n; bestD = d; }
      });
      if (best) return { popup: best.popup, latlng: L.latLng(best.lat, best.lng) };
      routes.forEach((r) => {
        if (!r.on) return;
        const reach = r.weight / 2 + 3;
        for (let j = 2; j < r.s.length; j += 2) {
          const ax = r.s[j - 2], ay = r.s[j - 1];
          const bx = r.s[j] - ax, by = r.s[j + 1] - ay;
          const t = clamp(((p.x - ax) * bx + (p.y - ay) * by) / (bx * bx + by * by || 1), 0, 1);
          const d = Math.hypot(ax + bx * t - p.x, ay + by * t - p.y);
          if (d <= reach && d < bestD) { best = r; bestD = d; }
        }
      });
      return best && { popup: best.popup, latlng: map.containerPointToLatLng(p) };
    }

    // Redraw in the same tick as the map moves, so nothing trails the basemap.
    map.on('move viewreset', () => { drawBase(performance.now()); drawLive(performance.now()); });
    map.on('resize', () => { resize(); wake(); });
    map.on('mousemove', (e) => { hover = e.containerPoint; });
    map.on('click', (e) => {
      const h = hit(e.containerPoint);
      if (h) L.popup().setLatLng(h.latlng).setContent(h.popup()).openOn(map);
    });
    new IntersectionObserver(([entry]) => {
      onScreen = entry.isIntersecting;
      if (onScreen) wake();
    }).observe(el);

    resize();
    wake();
    return {
      reveal() { if (!revealAt) { revealAt = performance.now(); dirty = true; wake(); } },
      moveNode(n, lat, lng) { n.lat = lat; n.lng = lng; placeNode(n); dirty = true; },
    };
  }

  window.MapNetwork = { installSmoothZoom, createNetwork };
})();
