// SPDX-License-Identifier: GPL-3.0-or-later
// Drives "Follow a route" on the phone control page in a real browser, against the real Controller
// with a fake phone and a fake router (no internet, no device). Checks that stops, Plan, speed,
// Start, Pause, Resume and Restore work, and that the route buttons stay on screen.
// Run: GHOST_BROWSER_CHANNEL=msedge node scripts/check-phone-route.mjs [screenshot folder]
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { Controller } from '../backend/controller.mjs';
import { PhoneControl } from '../backend/phone-control.mjs';
import { measurePath, speedMps } from '../backend/routing.mjs';
import { defaults } from '../backend/store.mjs';

const phone = { id: 'android:TEST', serial: 'TEST', name: 'Test phone', platform: 'android', connection: 'usb', state: 'ready' };
const sent = [];
const adapter = { status: async () => ({ available: true, message: 'Ready' }), list: async () => [structuredClone(phone)],
  prepare: async () => {}, set: async (device, point) => { sent.push(point); }, clear: async () => { sent.push('clear'); },
  reset: async () => {}, dispose: async () => {} };
const store = { data: defaults(), load: async () => structuredClone(store.data), save: async value => { store.data = structuredClone(value); } };
// A straight "road" between the stops, about 1.1 km per 0.01°.
const router = { configure() {}, plan: async (waypoints, { speedMph }) => {
  const coordinates = [];
  for (let i = 0; i < waypoints.length - 1; i++) for (let s = 0; s < 50; s++) {
    const a = waypoints[i], b = waypoints[i + 1];
    coordinates.push([a.longitude + (b.longitude - a.longitude) * s / 50, a.latitude + (b.latitude - a.latitude) * s / 50]);
  }
  coordinates.push([waypoints.at(-1).longitude, waypoints.at(-1).latitude]);
  const { distanceMeters } = measurePath(coordinates);
  return { id: randomUUID(), waypoints, coordinates, distanceMeters, durationSeconds: distanceMeters / speedMps(speedMph), speedMph };
} };
const controller = new Controller({ adapters: { android: adapter }, store, router });
await controller.init(); await controller.scanDevices();

const PLACES = { start: { label: 'Placeholder Start, Example Town', latitude: 40.70, longitude: -74.00 },
  end: { label: 'Placeholder Destination With A Very Long Name, Example County, Example State, 00000', latitude: 40.72, longitude: -73.98 } };
const dir = await mkdtemp(path.join(os.tmpdir(), 'ghost-route-'));
const control = new PhoneControl({ controller, dataPath: path.join(dir, 'p.json'), port: 0, address: () => '127.0.0.1', allowAddress: () => true,
  search: async query => [PLACES[query] || PLACES.start] });
await control.start();
const base = `http://127.0.0.1:${control.port}`;
const browser = await chromium.launch(process.env.GHOST_BROWSER_CHANNEL ? { channel: process.env.GHOST_BROWSER_CHANNEL } : {});
const failures = [], shots = process.argv[2];
const gap = page => page.waitForTimeout(1100); // phone commands are limited to one per second
const onScreen = async (page, viewport, selector, name) => {
  const box = await page.locator(selector).boundingBox();
  if (!box || box.x < 0 || box.y < 0 || box.x + box.width > viewport.width + 0.5 || box.y + box.height > viewport.height + 0.5) failures.push(`${name}: ${selector} off screen ${JSON.stringify(box)}`);
};
try {
  for (const [name, viewport] of [['portrait', { width: 375, height: 667 }], ['landscape', { width: 667, height: 375 }]]) {
    const page = await browser.newPage({ viewport, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
    page.on('pageerror', error => failures.push(`${name}: page error ${error.message}`));
    await page.route('https://tile.openstreetmap.org/**', route => route.fulfill({ status: 204 }));
    await page.goto(`${base}/#pair=${control.newPairingCode().pairing.code}`);
    await page.waitForSelector('#control-view:not([hidden])');
    await page.click('[data-mode="route"]');
    if (controller.plannedRouteId()) { // a page opened later shows the route already planned
      await page.waitForFunction(() => document.querySelectorAll('#stops li').length === 2 && document.querySelector('#plan').textContent === 'Planned', null, { timeout: 5000 })
        .catch(() => failures.push(`${name}: the route planned earlier was not shown`));
      await page.click('#clear-stops');
    }
    for (const query of ['start', 'end']) {
      await page.fill('#search', query); await page.press('#search', 'Enter');
      await page.click('#results button');
      await page.click('#add-stop');
      await gap(page); // searches are limited too
    }
    if (await page.locator('#stops li').count() !== 2) failures.push(`${name}: expected 2 stops`);
    if (await page.locator('.stop-marker').count() !== 2) failures.push(`${name}: expected 2 stop markers on the map`);
    await page.click('#plan');
    await page.waitForFunction(() => document.querySelector('#plan').textContent === 'Planned');
    if (!await page.locator('.leaflet-overlay-pane path').count()) failures.push(`${name}: route line not drawn`);
    await gap(page);
    await page.click('[data-mph="12"]');
    await page.waitForFunction(() => document.querySelector('#route-play').textContent.includes('12 mph'));
    await gap(page);
    await page.click('#route-play');
    await page.waitForFunction(() => document.querySelector('#route-play').textContent === 'Pause route');
    await page.waitForFunction(() => document.querySelector('#status-text').textContent.startsWith('Following route · 12 mph'));
    await page.waitForFunction(() => Number(document.querySelector('#route-progress').value) > 0, null, { timeout: 5000 });
    for (const selector of ['#route-play', '#restore', '#speed', '[data-mph="45"]']) await onScreen(page, viewport, selector, name);
    const scrollW = await page.evaluate(() => Math.max(document.querySelector('#sheet').scrollWidth - document.querySelector('#sheet').clientWidth, document.documentElement.scrollWidth - innerWidth));
    if (scrollW > 0) failures.push(`${name}: sideways overflow ${scrollW}px`);
    if (shots) await page.screenshot({ path: path.join(shots, `route-${name}.png`) });
    await gap(page);
    await page.click('#route-play'); // pause
    await page.waitForFunction(() => document.querySelector('#route-play').textContent.startsWith('Resume route'));
    if (controller.snapshot().route?.status !== 'paused') failures.push(`${name}: controller route not paused`);
    await gap(page);
    await page.click('#route-play'); // resume
    await page.waitForFunction(() => document.querySelector('#route-play').textContent === 'Pause route');
    await gap(page);
    await page.click('#restore');
    await page.waitForFunction(() => document.querySelector('#pill').textContent === 'Real location');
    if (sent.at(-1) !== 'clear' || controller.snapshot().route) failures.push(`${name}: Restore did not clear the phone and the route`);
    if (await page.locator('#stops li').count() !== 2 || await page.textContent('#plan') !== 'Planned') failures.push(`${name}: the planned route should stay after Restore`);
    await page.close();
    await new Promise(resolve => setTimeout(resolve, 1100));
  }
  // A route started from the phone is picked up by a page opened later (or on the computer).
  await controller.startRoute({ deviceId: phone.id, routeId: controller.plannedRouteId() });
  const page = await browser.newPage({ viewport: { width: 375, height: 667 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  await page.route('https://tile.openstreetmap.org/**', route => route.fulfill({ status: 204 }));
  await page.goto(`${base}/#pair=${control.newPairingCode().pairing.code}`);
  await page.waitForFunction(() => document.querySelector('[data-mode="route"]').getAttribute('aria-pressed') === 'true', null, { timeout: 5000 })
    .catch(() => failures.push('reload: did not switch to Route for a running route'));
  await page.waitForFunction(() => document.querySelectorAll('#stops li').length === 2 && document.querySelector('.leaflet-overlay-pane path'), null, { timeout: 5000 })
    .catch(() => failures.push('reload: stops and line of the running route not shown'));
  await page.close();
  await controller.stopLocation();
} finally {
  await browser.close(); await control.stop(); await controller.dispose(); await rm(dir, { recursive: true, force: true });
}
if (failures.length) { console.error(failures.join('\n')); process.exit(1); }
console.log(`phone route ok: stops, plan, speed preset, start, pause, resume and restore work in portrait and landscape; a reopened page shows the running route (${sent.length} phone commands)`);
