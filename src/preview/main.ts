import '../card';
import type { Plan } from '../types';
import { createMockHass, cameraPicture, dreameFrame } from './mock-hass';

// your own plan (plans/casa.json, kept out of git) wins over the bundled example;
// ?plan=example forces the example
const plans = import.meta.glob<{ default: Plan }>('../../plans/*.json', { eager: true });
const wanted = new URLSearchParams(location.search).get('plan');
const pick = (name: string) => plans[`../../plans/${name}.json`]?.default;
const plan = (wanted && pick(wanted)) || pick('casa') || pick('example')!;

const mock = createMockHass(plan);
const card = document.createElement('neon-house-card') as any;
card.setAttribute('fill', '');
document.getElementById('app')!.appendChild(card);
// a festive top-bar button for the first string of lights, shown while the (fake) season is on
const SEASON = 'binary_sensor.preview_xmas_season';
const xmas = plan.floors.flatMap((f) => f.devices ?? []).find((d) => d.type === 'light' && 'kind' in d && d.kind === 'string');
if (xmas) mock.set(SEASON, 'on', { friendly_name: 'Xmas season' });
card.setConfig({
  type: 'custom:neon-house-card',
  plan,
  stats: true,
  coords: true,
  buttons: xmas ? [{ entity: xmas.entity, icon: '🎄', style: 'festive', visible: [{ entity: SEASON, state: 'on' }] }] : [],
});
card.hass = mock.hass;
mock.subscribe((h) => (card.hass = h));

// saving the plan reloads the page: keep the view where it was
const VIEW_KEY = 'neon-house-preview-view';
try {
  const saved = JSON.parse(sessionStorage.getItem(VIEW_KEY) ?? 'null');
  if (saved && card.engine) {
    card.engine.flight = undefined; // cancel the opening flight
    card.engine.camera.position.fromArray(saved.pos);
    card.engine.controls.target.fromArray(saved.target);
    card.engine.controls.update();
  }
} catch {
  /* first visit */
}
setInterval(() => {
  try {
    const e = card.engine;
    if (e) sessionStorage.setItem(VIEW_KEY, JSON.stringify({ pos: e.camera.position.toArray(), target: e.controls.target.toArray() }));
  } catch {
    /* storage blocked: the view just resets on reload */
  }
}, 1000);

// HA's more-info dialog doesn't exist here: show what would open
card.addEventListener('hass-more-info', (e: CustomEvent) => {
  document.getElementById('dev-log')!.textContent = `more-info → ${e.detail.entityId}`;
});

// ---- dev panel: drive the fake house ----
const $ = <T extends HTMLElement>(s: string) => document.querySelector(s) as T;
$('#dev-weather').addEventListener('change', (e) => {
  if (plan.weather_entity) mock.set(plan.weather_entity, (e.target as HTMLSelectElement).value);
});
$('#dev-sun').addEventListener('change', (e) => {
  const night = (e.target as HTMLSelectElement).value === 'night';
  mock.set('sun.sun', night ? 'below_horizon' : 'above_horizon', { elevation: night ? -20 : 28, azimuth: night ? 320 : 205 });
});
const buttons = $('#dev-buttons');
for (const cam of mock.cameras) {
  if (!cam.motion.length) continue;
  const b = document.createElement('button');
  b.textContent = `Motion at ${cam.name}`;
  b.onclick = () => {
    const id = cam.motion[0];
    mock.set(id, 'on');
    setTimeout(() => mock.set(id, 'off'), 8000);
  };
  buttons.appendChild(b);
}
if (xmas) {
  const b = document.createElement('button');
  b.textContent = 'Xmas season on/off';
  b.onclick = () => mock.set(SEASON, mock.hass.states[SEASON].state === 'on' ? 'off' : 'on');
  buttons.appendChild(b);
}
for (const id of mock.valves) {
  const b = document.createElement('button');
  b.textContent = `Water: ${id.split('.')[1].replace(/_/g, ' ')}`;
  b.onclick = () => mock.set(id, mock.hass.states[id].state === 'open' ? 'closed' : 'open');
  buttons.appendChild(b);
}
if (mock.vacuum) {
  const id = mock.vacuum;
  const map = mock.vacuumMap;
  const err = mock.vacuumError;
  // with a map entity the robot reports where it is: drive a loop in front of the dock, a new spot every 1.5 s
  const loop = [[0, 400], [-1500, 900], [-3500, 1200], [-4200, 2300], [-2000, 2500], [-600, 1600]];
  let step = 0;
  let timer = 0;
  const b = document.createElement('button');
  b.textContent = 'Vacuum start/stop';
  b.onclick = () => {
    const start = mock.hass.states[id].state !== 'cleaning';
    clearInterval(timer);
    if (err) mock.set(err, 'OK');
    mock.set(id, start ? 'cleaning' : 'docked');
    if (map && !start) mock.set(map, dreameFrame(0, 0));
    if (map && start)
      timer = window.setInterval(() => {
        const [dx, dy] = loop[step++ % loop.length];
        mock.set(map, dreameFrame(dx, dy));
      }, 1500);
  };
  buttons.appendChild(b);
  if (err) {
    // stuck far from the dock
    const s = document.createElement('button');
    s.textContent = 'Vacuum stuck';
    s.onclick = () => {
      clearInterval(timer);
      const stuck = mock.hass.states[err].state !== 'OK';
      mock.set(err, stuck ? 'OK' : 'Stuck – cannot move forward');
      mock.set(id, stuck ? 'docked' : 'paused');
      if (map) mock.set(map, stuck ? dreameFrame(0, 0) : dreameFrame(-11970, -4640, 147));
    };
    buttons.appendChild(s);
  }
}
if (mock.car) {
  const c = mock.car;
  if (c.charging) {
    // plugged in and charging, the battery filling up while it does
    let timer = 0;
    const b = document.createElement('button');
    b.textContent = 'Car charging on/off';
    b.onclick = () => {
      const on = mock.hass.states[c.charging!].state !== 'on';
      clearInterval(timer);
      mock.set(c.charging!, on ? 'on' : 'off');
      if (c.plug) mock.set(c.plug, on ? 'on' : 'off');
      if (on && c.battery)
        timer = window.setInterval(() => {
          const level = Number(mock.hass.states[c.battery!].state);
          mock.set(c.battery!, String(Math.min(100, level + 1)));
        }, 1500);
    };
    buttons.appendChild(b);
  }
  if (c.lock) {
    const b = document.createElement('button');
    b.textContent = 'Car lock/unlock';
    b.onclick = () => mock.set(c.lock!, mock.hass.states[c.lock!].state === 'locked' ? 'unlocked' : 'locked');
    buttons.appendChild(b);
  }
  if (c.battery) {
    const b = document.createElement('button');
    b.textContent = 'Car battery 66/35/12%';
    b.onclick = () => {
      const now = Number(mock.hass.states[c.battery!].state);
      mock.set(c.battery!, now > 40 ? '35' : now > 15 ? '12' : '66');
    };
    buttons.appendChild(b);
  }
}
{
  // the car's insurance: 19 days left → 3 → expired → renewed (off) → 19 again
  const b = document.createElement('button');
  b.textContent = 'Car document 19d/3d/expired/ok';
  const steps = [19, 3, -2, null];
  let i = 0;
  b.onclick = () => {
    const days = steps[++i % steps.length];
    const due = new Date(Date.now() + (days ?? 300) * 86_400_000);
    const iso = `${due.getFullYear()}-${String(due.getMonth() + 1).padStart(2, '0')}-${String(due.getDate()).padStart(2, '0')}`;
    mock.set(mock.reminder, days == null ? 'off' : 'on', { days_left: days, expiry_date: iso });
  };
  buttons.appendChild(b);
}
// refresh the fake camera pictures now and then
setInterval(() => {
  for (const cam of mock.cameras) mock.set(cam.entity, 'idle', { entity_picture: cameraPicture(cam.name) });
}, 10000);
