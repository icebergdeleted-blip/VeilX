// SPDX-License-Identifier: GPL-3.0-or-later
// Phone control page. Talks only to the VeilX computer that served it (same origin).
(() => {
  const $ = id => document.getElementById(id);

  // Appearance for this phone only (kept in this browser). System follows the phone's setting.
  const THEMES = ['system', 'light', 'dark'];
  const THEME_NAMES = { system: 'System', light: 'Light', dark: 'Dark' };
  function readTheme() { try { const value = localStorage.getItem('veilx-theme'); return THEMES.includes(value) ? value : 'system'; } catch { return 'system'; } }
  function applyTheme(theme) {
    if (theme === 'system') delete document.documentElement.dataset.theme; else document.documentElement.dataset.theme = theme;
    const button = $('theme');
    if (button) { button.setAttribute('aria-label', `Appearance: ${THEME_NAMES[theme]}. Tap to change.`); button.title = `Appearance: ${THEME_NAMES[theme]}`; button.dataset.mode = theme; }
  }
  applyTheme(readTheme());
  $('theme').addEventListener('click', () => {
    const next = THEMES[(THEMES.indexOf(readTheme()) + 1) % THEMES.length];
    try { localStorage.setItem('veilx-theme', next); } catch {}
    applyTheme(next);
  });
  let state = null, map = null, pin = null, spoof = null, chosen = null, sending = false, timer = null, searchNumber = 0;
  // Route mode. `stops` is this page's list; `plan` is the road route the computer planned for it.
  let mode = 'place', stops = [], plan = null, seenPlanId, planFetching = false, lastRouteId = null, planLine = null;
  const stopMarkers = [];
  const MAX_STOPS = 12;

  async function api(path, body) {
    const response = await fetch(path, body === undefined ? { cache: 'no-store' } : {
      method: 'POST', cache: 'no-store', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    const data = await response.json().catch(() => ({}));
    if (response.status === 401) { showPair(); throw new Error(data.error || 'Pair this phone first.'); }
    if (!response.ok) throw new Error(data.error || `Request failed (${response.status}).`);
    return data;
  }

  function showPair() {
    clearTimeout(timer); timer = null;
    $('control-view').hidden = true; $('pair-view').hidden = false;
  }

  function showControl() {
    $('pair-view').hidden = true; $('control-view').hidden = false;
    if (map) return;
    map = L.map('map', { zoomControl: false, attributionControl: true, tap: true }).setView([39.5, -98.35], 4);
    map.createPane('phone').style.zIndex = 650; // the phone's dot stays above route stop markers
    L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '© OpenStreetMap' }).addTo(map);
    map.on('click', event => choose({ latitude: event.latlng.lat, longitude: event.latlng.lng, label: 'Dropped pin' }, false));
    const session = state?.session;
    if (session && Number.isFinite(session.latitude)) map.setView([session.latitude, session.longitude], 14);
  }

  // Poll every second while a route moves, so the dot and progress keep up; otherwise every 3 seconds.
  function schedule() {
    clearTimeout(timer);
    const moving = ['running', 'starting'].includes(state?.route?.status);
    timer = setTimeout(refresh, moving ? 1000 : 3000);
  }

  const fixed = value => Number(value).toFixed(5);
  function choose(place, center = true) {
    chosen = { latitude: Number(Number(place.latitude).toFixed(6)), longitude: Number(Number(place.longitude).toFixed(6)), label: place.label || 'Dropped pin' };
    if (pin) pin.setLatLng([chosen.latitude, chosen.longitude]);
    else pin = L.circleMarker([chosen.latitude, chosen.longitude], { radius: 10, color: '#fff', weight: 3, fillColor: '#087bff', fillOpacity: 1 }).addTo(map);
    if (center) map.setView([chosen.latitude, chosen.longitude], Math.max(map.getZoom(), 15));
    $('chosen').hidden = false; $('hint').hidden = true;
    $('chosen-label').textContent = chosen.label;
    $('chosen-coords').textContent = `${fixed(chosen.latitude)}, ${fixed(chosen.longitude)}`;
    $('apple-maps').href = `https://maps.apple.com/?ll=${chosen.latitude},${chosen.longitude}&q=${encodeURIComponent(chosen.label)}`;
    $('results').hidden = true;
    render();
  }

  const routeActive = () => Boolean(state?.route && state?.session);
  const miles = meters => `${(meters / 1609.344).toFixed(meters < 16093 ? 2 : 1)} mi`;
  const duration = seconds => !Number.isFinite(seconds) ? '' : seconds < 60 ? `${Math.max(1, Math.ceil(seconds))} sec`
    : seconds < 3600 ? `${Math.ceil(seconds / 60)} min` : `${Math.floor(seconds / 3600)} hr ${Math.ceil(seconds % 3600 / 60)} min`;
  const ROUTE_STATUS = { running: mph => `Following route · ${mph} mph`, paused: () => 'Route paused', completed: () => 'Arrived', starting: () => 'Starting route…' };

  function drawRoute() {
    if (!map) return;
    if (planLine) { planLine.remove(); planLine = null; }
    stopMarkers.splice(0).forEach(marker => marker.remove());
    if (mode !== 'route') return;
    if (plan) planLine = L.polyline(plan.line, { color: '#087bff', weight: 5, opacity: 0.85, interactive: false }).addTo(map);
    stops.forEach((stop, index) => stopMarkers.push(L.marker([stop.latitude, stop.longitude], { interactive: false, keyboard: false,
      icon: L.divIcon({ className: 'stop-marker', html: `<span>${index + 1}</span>`, iconSize: [28, 28], iconAnchor: [14, 14] }) }).addTo(map)));
  }

  function fitRoute() {
    if (!planLine) return;
    // Keep the route clear of the sheet: below the map in portrait, a side panel on phones held sideways.
    const sheet = $('sheet'), side = sheet.offsetWidth < innerWidth * 0.8;
    map.fitBounds(planLine.getBounds(), side
      ? { paddingTopLeft: [sheet.offsetLeft + sheet.offsetWidth + 24, 24], paddingBottomRight: [70, 24], maxZoom: 16 }
      : { paddingTopLeft: [24, 80], paddingBottomRight: [60, Math.min(sheet.offsetHeight + 16, innerHeight * 0.7)], maxZoom: 16 });
  }

  function stopsChanged() { plan = null; drawRoute(); render(); }

  // Adopt a route planned elsewhere (on the computer, or on this page before a reload).
  async function syncPlan() {
    const id = state.plannedRouteId ?? null;
    const routeNeedsPlan = state.route && id === state.route.id && plan?.id !== id;
    if (planFetching || (id === seenPlanId && !routeNeedsPlan)) return;
    seenPlanId = id;
    if (!id) { if (plan) { plan = null; drawRoute(); render(); } return; }
    planFetching = true;
    try {
      const data = await api('/api/route');
      if (data.plan && data.plan.id === (state.plannedRouteId ?? null)) {
        plan = data.plan; stops = plan.waypoints.map(stop => ({ ...stop }));
        drawRoute(); render();
      }
    } catch { seenPlanId = undefined; /* try again on the next refresh */ }
    finally { planFetching = false; }
  }

  function renderRoute() {
    const inRoute = mode === 'route', route = state.route, active = routeActive(), busy = sending || state.busy;
    document.querySelectorAll('[data-mode]').forEach(button => button.setAttribute('aria-pressed', String(button.dataset.mode === mode)));
    $('route-panel').hidden = !inRoute; $('set').hidden = inRoute; $('route-play').hidden = !inRoute;
    // While a route runs, the stops can't change: hide the editing tools so the progress stays in view.
    $('stops').hidden = $('route-tools').hidden = active;
    if (inRoute && active) $('chosen').hidden = true; else if (chosen) $('chosen').hidden = false;
    $('hint').textContent = inRoute ? 'Tap the map or search, then add the pin as a stop.' : 'Tap the map, search, or pick a saved place.';
    const list = $('stops'), key = JSON.stringify([stops.map(stop => stop.label), active, busy]);
    if (list.dataset.key !== key) {
      list.dataset.key = key;
      list.replaceChildren(...stops.map((stop, index) => {
        const item = document.createElement('li');
        const number = Object.assign(document.createElement('span'), { className: 'num', textContent: String(index + 1) });
        const text = document.createElement('div');
        text.append(Object.assign(document.createElement('strong'), { textContent: stop.label }),
          Object.assign(document.createElement('small'), { textContent: index === 0 ? 'Start' : index === stops.length - 1 ? 'Destination' : 'Via' }));
        const remove = Object.assign(document.createElement('button'), { type: 'button', textContent: '×', disabled: active || busy });
        remove.setAttribute('aria-label', `Remove stop ${index + 1}`);
        remove.onclick = () => { stops.splice(index, 1); stopsChanged(); };
        item.append(number, text, remove);
        return item;
      }));
    }
    $('add-stop').disabled = !chosen || active || busy || stops.length >= MAX_STOPS;
    $('plan').disabled = stops.length < 2 || active || busy || Boolean(plan);
    $('plan').textContent = plan ? 'Planned' : 'Plan route';
    $('clear-stops').disabled = !stops.length || active || busy;
    const mph = state.routeSpeedMph;
    if (document.activeElement !== $('speed')) $('speed').value = mph;
    $('speed').disabled = busy || route?.status === 'completed';
    document.querySelectorAll('[data-mph]').forEach(button => {
      button.setAttribute('aria-pressed', String(Number(button.dataset.mph) === mph));
      button.disabled = $('speed').disabled;
    });
    const shown = active ? route : null;
    $('route-summary').hidden = !plan && !shown;
    if (plan || shown) {
      const total = shown?.distanceMeters ?? plan.distanceMeters;
      $('route-distance').textContent = miles(total);
      $('route-time').textContent = shown?.status === 'completed' ? 'Arrived'
        : shown ? `${duration(shown.remainingSeconds)} left · ${miles(Math.max(0, total - shown.traveledMeters))}`
        : `about ${duration(total / (mph * 0.44704))} at ${mph} mph`;
      $('route-progress').max = total; $('route-progress').value = shown?.traveledMeters || 0;
    }
    const play = $('route-play'), status = shown?.status;
    play.textContent = busy && !shown ? 'Working…' : status === 'running' ? 'Pause route' : status === 'paused' ? `Resume route · ${mph} mph`
      : status === 'starting' ? 'Starting…' : status === 'completed' ? 'Route completed' : `Start route · ${mph} mph`;
    play.disabled = busy || (shown ? !['running', 'paused'].includes(status)
      : !plan || plan.id !== state.plannedRouteId || !state.devices.length);
    $('route-note').textContent = shown ? shown.message
      : plan && plan.id !== state.plannedRouteId ? 'A different route was planned on the computer. Plan this one again.'
      : plan ? (state.devices.length ? 'Start moves your phone to the first stop, then follows the road.' : 'Connect a phone to VeilX to start. The route is ready.')
      : stops.length < 2 ? 'Add a start and a destination, in order. Stops are sent from the computer to its routing service when you plan.'
      : 'Plan the route to see it on the map.';
  }

  function render() {
    if (!state) return;
    const session = state.session, live = session?.status === 'active';
    $('pill').textContent = !session ? 'Real location' : live ? 'Spoofing' : session.status === 'stopping' ? 'Restoring…' : session.status === 'applying' || session.status === 'reconnecting' ? 'Connecting…' : 'Needs attention';
    $('pill').className = `pill ${live ? 'live' : session ? 'warn' : ''}`;
    const phoneName = session?.deviceName || state.devices[0]?.name || 'Phone';
    const when = session?.lastRefreshAt ? new Date(session.lastRefreshAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', second: '2-digit' }) : '';
    const routeLabel = routeActive() && ROUTE_STATUS[state.route.status]?.(state.route.speedMph);
    $('status-text').textContent = session
      ? `${routeLabel || session.label || 'Custom location'} · ${phoneName}${live && when ? ` · ${when}` : ''}`
      : state.devices.length ? `${phoneName} ready` : 'No phone connected to VeilX';
    if (session && !live && session.message) $('status-text').textContent = session.message;
    $('set').textContent = session ? 'Update location' : 'Set location';
    $('set').disabled = sending || state.busy || !chosen || (!session && !state.devices.length) || Boolean(state.route);
    $('restore').disabled = sending || state.busy || !session;
    $('locate').disabled = !session;
    if (session && Number.isFinite(session.latitude) && map) {
      const at = [session.latitude, session.longitude];
      if (spoof) spoof.setLatLng(at);
      else spoof = L.circleMarker(at, { pane: 'phone', radius: 8, color: '#fff', weight: 3, fillColor: '#1f9d55', fillOpacity: 1 }).addTo(map).bindTooltip('Phone is here');
    } else if (spoof) { spoof.remove(); spoof = null; }
    const chips = $('saved');
    const names = state.savedPlaces.map(item => item.label).join('\n');
    if (chips.dataset.names !== names) {
      chips.dataset.names = names;
      chips.replaceChildren(...state.savedPlaces.map(item => {
        const chip = document.createElement('button');
        chip.type = 'button'; chip.textContent = `★ ${item.label}`;
        chip.onclick = () => choose(item);
        return chip;
      }));
    }
    renderRoute();
  }

  function say(text, error = false) { $('message').textContent = text; $('message').className = `message ${error ? 'error' : ''}`; }

  function accept(next) {
    state = next;
    if (next.plan) { plan = next.plan; seenPlanId = plan.id; drawRoute(); } // the answer to Plan route
    // A route was started here or on the computer: show it.
    if (state.route?.id && state.route.id !== lastRouteId && mode !== 'route') { mode = 'route'; drawRoute(); }
    lastRouteId = state.route?.id ?? null;
    render();
    syncPlan();
  }

  async function refresh() {
    try { const next = await api('/api/state'); showControl(); accept(next); }
    catch (error) {
      if (!$('pair-view').hidden) return;
      say('Can’t reach VeilX on your computer. Check Tailscale and that the computer is awake.', true); $('pill').textContent = 'Offline'; $('pill').className = 'pill warn';
    }
    if ($('pair-view').hidden) schedule();
  }

  async function command(path, body, done) {
    sending = true; render(); say('Sending…');
    try { const data = await api(path, body); accept(data); say(typeof done === 'function' ? done(data) : done); return data; }
    catch (error) { say(error.message, true); return null; }
    finally { sending = false; render(); if ($('pair-view').hidden) schedule(); }
  }

  async function pair(code) {
    $('pair-error').textContent = '';
    try { await api('/api/pair', { code }); $('pair-code').value = ''; await refresh(); }
    catch (error) { $('pair-error').textContent = error.message; }
  }

  $('pair-form').addEventListener('submit', event => { event.preventDefault(); pair($('pair-code').value.trim()); });

  $('search-form').addEventListener('submit', async event => {
    event.preventDefault();
    const query = $('search').value.trim();
    $('search').blur();
    const coords = query.match(/^(-?\d+(?:\.\d+)?)\s*[,;\s]\s*(-?\d+(?:\.\d+)?)$/);
    if (coords) {
      const [lat, lon] = [Number(coords[1]), Number(coords[2])];
      if (Math.abs(lat) <= 90 && Math.abs(lon) <= 180) choose({ latitude: lat, longitude: lon, label: 'Coordinates' });
      return;
    }
    if (query.length < 2) return;
    const results = $('results'), request = ++searchNumber;
    results.hidden = false;
    results.replaceChildren(Object.assign(document.createElement('p'), { textContent: 'Searching…' }));
    try {
      const places = await api(`/api/search?q=${encodeURIComponent(query)}`);
      if (request !== searchNumber) return;
      if (!places.length) { results.replaceChildren(Object.assign(document.createElement('p'), { textContent: 'No places found.' })); return; }
      results.replaceChildren(...places.map(place => {
        const row = document.createElement('button');
        row.type = 'button';
        const title = document.createElement('span'); title.textContent = place.label;
        const sub = document.createElement('small'); sub.textContent = `${fixed(place.latitude)}, ${fixed(place.longitude)}`;
        row.append(title, sub);
        row.onclick = () => { choose(place); $('search').value = place.label; };
        return row;
      }));
    } catch (error) {
      if (request === searchNumber) results.replaceChildren(Object.assign(document.createElement('p'), { textContent: error.message }));
    }
  });
  $('search').addEventListener('input', () => { if (!$('search').value) $('results').hidden = true; });

  $('locate').addEventListener('click', () => { const s = state?.session; if (s) map.setView([s.latitude, s.longitude], Math.max(map.getZoom(), 15)); });
  $('zoom-in').addEventListener('click', () => map.zoomIn());
  $('zoom-out').addEventListener('click', () => map.zoomOut());
  $('coords-form').addEventListener('submit', event => {
    event.preventDefault();
    const lat = Number($('lat').value), lon = Number($('lon').value);
    if ($('lat').value && $('lon').value && Number.isFinite(lat) && Number.isFinite(lon) && Math.abs(lat) <= 90 && Math.abs(lon) <= 180) choose({ latitude: lat, longitude: lon, label: 'Coordinates' });
    else say('Use a latitude from −90 to 90 and longitude from −180 to 180.', true);
  });
  $('set').addEventListener('click', () => chosen && command('/api/set', chosen, 'Location set. Open Apple Maps to check.'));
  $('restore').addEventListener('click', () => command('/api/restore', {}, 'Restored. Apps may take a moment to update.'));

  // Route mode
  document.querySelectorAll('[data-mode]').forEach(button => button.addEventListener('click', () => {
    mode = button.dataset.mode; drawRoute(); render();
    if (mode === 'route') fitRoute();
  }));
  $('add-stop').addEventListener('click', () => {
    if (!chosen || stops.length >= MAX_STOPS) return;
    stops.push({ ...chosen }); stopsChanged();
  });
  $('clear-stops').addEventListener('click', () => { stops = []; stopsChanged(); });
  $('plan').addEventListener('click', async () => {
    const data = await command('/api/route/plan', { stops }, 'Route planned. Check it on the map, then start.');
    if (data?.plan) fitRoute();
  });
  function setSpeed(value) {
    const mph = Number(value);
    if (!Number.isFinite(mph) || mph < 1 || mph > 120) { say('Choose a speed from 1 to 120 mph.', true); $('speed').value = state.routeSpeedMph; return; }
    if (mph === state.routeSpeedMph) return;
    command('/api/route/speed', { mph }, `Speed set to ${mph} mph.`);
  }
  $('speed').addEventListener('change', () => setSpeed($('speed').value));
  document.querySelectorAll('[data-mph]').forEach(button => button.addEventListener('click', () => setSpeed(button.dataset.mph)));
  $('route-play').addEventListener('click', () => {
    const status = routeActive() ? state.route.status : null;
    if (status === 'running') command('/api/route/pause', {}, 'Paused. Your phone holds the last route location.');
    else if (status === 'paused') command('/api/route/resume', {}, 'Route resumed.');
    else if (plan) command('/api/route/start', { routeId: plan.id }, data => data.route?.status === 'running' ? 'Route started. Open Apple Maps to check.' : (data.route?.message || 'The route did not start.'));
  });

  // A scanned QR code carries the pairing code in the URL fragment (never sent to the server).
  const fragment = new URLSearchParams(location.hash.slice(1)).get('pair');
  if (fragment && /^\d{6}$/.test(fragment)) {
    history.replaceState(null, '', location.pathname);
    $('pair-view').hidden = false;
    pair(fragment);
  } else refresh();
})();
