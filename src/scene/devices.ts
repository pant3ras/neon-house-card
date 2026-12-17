import * as THREE from 'three';
import { CSS2DObject } from 'three/examples/jsm/renderers/CSS2DRenderer.js';
import type {
  ApplianceDevice,
  CameraDevice,
  CarDevice,
  ClimateDevice,
  Device,
  Floor,
  HomeAssistant,
  HassEntity,
  LightDevice,
  MeterDevice,
  SensorDevice,
  SprinklerDevice,
  TvDevice,
  VacuumDevice,
  Vec2,
} from '../types';
import { brightness, isOn, isUnavailable, lightColor, num, stateOf } from '../ha';
import { formatWatts, type HouseLoad } from '../energy';
import { projectOnSegment } from '../plan/walls';
import { decodeDreamePose, dreameToPlan } from './dreame';
import { LineBuilder, lineMaterial, pointInPolygon, w3 } from './geo';
import type { Theme } from './theme';

export interface DeviceCtx {
  theme: Theme;
  hass?: HomeAssistant;
  /** quality: shadows and light counts */
  high: boolean;
  /** something changed outside an update (a picture finished loading) */
  requestRender(): void;
}

export interface DeviceView {
  device: Device;
  floor: Floor;
  object: THREE.Object3D;
  /** entities whose changes affect this device */
  entities: string[];
  /** label above the device ("important" markers) */
  badge?: { obj: CSS2DObject; el: HTMLElement; important: boolean };
  update(ctx: DeviceCtx): void;
  /** per-frame animation; return true while something still moves */
  tick?(dt: number, time: number): boolean;
  /** lights: colour and strength they add to their room (0 when off) */
  glow?(): { color: THREE.Color; amount: number } | null;
  /** cameras: is motion seen right now */
  alarm?(): boolean;
  /** cameras: show or hide the view wedge on the floor */
  setExtras?(visible: boolean): void;
  /** electricity meters: what the house draws right now */
  setLoad?(load: HouseLoad | undefined): void;
  /** something wrong with the device right now (a stuck robot), for "needs attention" and the alert bar */
  problem?(): string | null;
  /** a short status line for its panel (a car: "66% · 288 km · locked") */
  summary?(): string;
  /** world position (for flying the view there) */
  focus(): THREE.Vector3;
}

const DEG = Math.PI / 180;
/** plan rotation (clockwise from −y) to a three.js y-rotation */
const yaw = (rot = 0) => -rot * DEG;
/** unit vector of a plan rotation in plan coordinates */
const facing = (rot = 0): [number, number] => [Math.sin(rot * DEG), -Math.cos(rot * DEG)];

function pickable(obj: THREE.Object3D, view: DeviceView) {
  obj.traverse((o) => (o.userData.pick = { kind: 'device', view }));
}

function makeBadge(cls: string, important: boolean): { obj: CSS2DObject; el: HTMLElement; important: boolean } {
  const el = document.createElement('div');
  el.className = `nh-badge ${cls}`;
  const obj = new CSS2DObject(el);
  return { obj, el, important };
}

function edgeBox(w: number, h: number, d: number, color: number, width = 1.2) {
  const lb = new LineBuilder();
  const g = new THREE.EdgesGeometry(new THREE.BoxGeometry(w, h, d));
  const p = g.getAttribute('position');
  for (let i = 0; i < p.count; i += 2)
    lb.seg(new THREE.Vector3().fromBufferAttribute(p, i), new THREE.Vector3().fromBufferAttribute(p, i + 1));
  g.dispose();
  return lb.build(lineMaterial(color, width));
}

/** null for an unknown type (a typo in the plan; the plan warnings name it) */
export function createDevice(device: Device, floor: Floor, ctx: DeviceCtx): DeviceView | null {
  if (!device?.entity || (!Array.isArray(device.pos) && !Array.isArray((device as LightDevice).path))) return null;
  switch (device.type) {
    case 'light':
      return lightView(device, floor, ctx);
    case 'camera':
      return cameraView(device, floor, ctx);
    case 'tv':
      return tvView(device, floor, ctx);
    case 'climate':
      return climateView(device, floor, ctx);
    case 'appliance':
      return applianceView(device, floor, ctx);
    case 'vacuum':
      return vacuumView(device, floor, ctx);
    case 'sensor':
      return sensorView(device, floor, ctx);
    case 'car':
      return carView(device, floor, ctx);
    case 'sprinkler':
      return sprinklerView(device, floor, ctx);
    case 'meter':
      return meterView(device, floor, ctx);
    default:
      return null;
  }
}

// ---------- utility meters ----------

const METER_ICON: Record<MeterDevice['kind'], string> = { electricity: '⚡', gas: '🔥', water: '💧' };
const METER_COLOR: Record<MeterDevice['kind'], number> = { electricity: 0xffd23b, gas: 0xff8a3d, water: 0x3fa9ff };

function meterView(d: MeterDevice, floor: Floor, ctx: DeviceCtx): DeviceView {
  const t = ctx.theme;
  const accent = METER_COLOR[d.kind] ?? t.wallEdge;
  const underground = d.underground ?? d.kind === 'water';
  const g = new THREE.Group();
  const body = new THREE.MeshStandardMaterial({ color: t.name === 'day' ? 0xe9edf2 : t.device, roughness: 0.5 });
  const glow = new THREE.MeshBasicMaterial({ color: accent, toneMapped: false });

  if (underground) {
    // a meter pit: a round lid flush with the ground, ringed in the meter's colour
    g.position.copy(w3(d.pos, d.z ?? 0.03));
    const lid = new THREE.Mesh(new THREE.CylinderGeometry(0.3, 0.3, 0.04, 28), body);
    g.add(lid);
    const ring = new THREE.Mesh(new THREE.TorusGeometry(0.3, 0.015, 6, 40), glow);
    ring.rotation.x = Math.PI / 2;
    ring.position.y = 0.025;
    g.add(ring);
  } else {
    g.position.copy(w3(d.pos, d.z ?? (d.kind === 'electricity' ? 1.8 : 0.6)));
    g.rotation.y = yaw(d.rot);
    const [w, h, dep] = d.kind === 'electricity' ? [0.4, 0.55, 0.12] : [0.32, 0.26, 0.2];
    g.add(new THREE.Mesh(new THREE.BoxGeometry(w, h, dep), body));
    g.add(edgeBox(w, h, dep, t.deviceEdge, 1));
    // a small lit display on the front (local −z faces into the room)
    const display = new THREE.Mesh(new THREE.PlaneGeometry(w * 0.55, h * 0.18), glow);
    display.position.set(0, h * 0.18, -dep / 2 - 0.002);
    display.rotation.y = Math.PI;
    g.add(display);
    if (d.kind === 'gas') {
      // the gas pipe in and out
      const pipeMat = new THREE.MeshStandardMaterial({ color: 0xd8b13a, metalness: 0.6, roughness: 0.4 });
      for (const sx of [-0.1, 0.1]) {
        const pipe = new THREE.Mesh(new THREE.CylinderGeometry(0.018, 0.018, 0.35, 10), pipeMat);
        pipe.position.set(sx, -h / 2 - 0.17, 0);
        g.add(pipe);
      }
    }
  }

  // the electricity meter's label opens the house's power draw
  const live = d.kind === 'electricity';
  const badge = makeBadge(live ? 'nh-meter nh-tap' : 'nh-meter', true);
  badge.obj.position.set(0, underground ? 0.45 : 0.45, 0);
  g.add(badge.obj);

  let load: HouseLoad | undefined;
  let hass: HomeAssistant | undefined;
  const render = () => {
    const s = stateOf(hass, d.entity);
    const idx = stateOf(hass, d.index);
    const fmt = (x?: HassEntity, unit?: string) => {
      if (!x || isUnavailable(x)) return '–';
      const u = unit ?? x.attributes.unit_of_measurement;
      return `${round2(x.state)}${u ? ` ${u}` : ''}`;
    };
    const figures = [fmt(s, d.unit), ...(idx ? [fmt(idx)] : [])];
    const ico = `<span class="ico">${METER_ICON[d.kind] ?? '◆'}</span>`;
    badge.el.classList.toggle('off', isUnavailable(s) && !load);
    badge.el.innerHTML = load
      ? `${ico}${load.metered || !load.estimated ? '' : '≈ '}${escape(formatWatts(load.total))}<span class="sub"> · ${escape(figures.join(' · '))}</span>`
      : `${ico}${escape(figures[0])}${figures[1] ? `<span class="sub"> · ${escape(figures[1])}</span>` : ''}`;
  };

  const view: DeviceView = {
    device: d,
    floor,
    object: g,
    entities: [d.entity, ...(d.index ? [d.index] : [])],
    badge,
    update(c) {
      hass = c.hass;
      render();
    },
    focus: () => g.getWorldPosition(new THREE.Vector3()),
  };
  if (live)
    view.setLoad = (l) => {
      load = l;
      // the display brightens with the load: dim at a few watts, full from about 3 kW
      const k = l ? 0.35 + 0.65 * Math.min(1, Math.log10(1 + l.total) / 3.5) : 1;
      glow.color.setHex(accent).multiplyScalar(k);
      render();
    };
  pickable(g, view);
  return view;
}

const round2 = (s: string) => {
  const n = Number(s);
  return Number.isFinite(n) ? String(Math.round(n * 100) / 100) : s;
};

// ---------- sprinklers ----------

function sprinklerView(d: SprinklerDevice, floor: Floor, ctx: DeviceCtx): DeviceView {
  const t = ctx.theme;
  const radius = d.radius ?? 4;
  const arc = Math.min(360, Math.max(10, d.arc ?? 360)) * DEG;
  const g = new THREE.Group();
  g.position.copy(w3(d.pos, d.z ?? 0.02));

  const head = new THREE.Mesh(
    new THREE.CylinderGeometry(0.05, 0.06, 0.1, 14),
    new THREE.MeshStandardMaterial({ color: t.name === 'day' ? 0x3d4a5c : 0x1a2c4c, emissive: 0x000000 }),
  );
  head.position.y = 0.05;
  g.add(head);

  // the patch it waters: a faint disc or sector, brighter while running
  const areaGeo = new THREE.CircleGeometry(radius, 48, 0, arc);
  areaGeo.rotateX(-Math.PI / 2);
  const areaMat = new THREE.MeshBasicMaterial({ color: 0x3fa9ff, transparent: true, opacity: 0.04, depthWrite: false, side: THREE.DoubleSide });
  const area = new THREE.Mesh(areaGeo, areaMat);
  // the flat sector spans plan angles 90° … 90° − arc; turn its middle onto `rot`
  area.rotation.y = Math.PI / 2 - arc / 2 - (d.rot ?? 0) * DEG;
  area.position.y = 0.01;
  g.add(area);

  // spray: droplets flying out on little arcs
  const count = ctx.high ? 220 : 120;
  const pos = new Float32Array(count * 3);
  const seeds = Array.from({ length: count }, () => [Math.random(), Math.random(), 0.6 + Math.random() * 0.4]);
  const sprayGeo = new THREE.BufferGeometry();
  sprayGeo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  const sprayMat = new THREE.PointsMaterial({
    size: 0.06,
    color: t.name === 'day' ? 0x3a8fd8 : 0x8fd8ff,
    transparent: true,
    opacity: 0,
    depthWrite: false,
    blending: t.name === 'day' ? THREE.NormalBlending : THREE.AdditiveBlending,
  });
  const spray = new THREE.Points(sprayGeo, sprayMat);
  spray.frustumCulled = false;
  g.add(spray);

  const badge = makeBadge('nh-water', false);
  badge.obj.position.set(0, 0.6, 0);
  g.add(badge.obj);

  let open = false;
  let level = 0;
  let time = 0;
  const centre = (d.rot ?? 0) * DEG; // plan angle of the arc's middle

  const view: DeviceView = {
    device: d,
    floor,
    object: g,
    entities: [d.entity],
    badge,
    update(c) {
      const s = stateOf(c.hass, d.entity);
      open = isOn(s);
      badge.important = open;
      badge.el.classList.toggle('active', open);
      badge.el.classList.toggle('off', isUnavailable(s));
      badge.el.innerHTML = `<span class="ico">💧</span>${escape(d.name ?? s?.attributes.friendly_name ?? d.entity)}${open ? ' · watering' : ''}`;
    },
    tick(dt) {
      const target = open ? 1 : 0;
      level += (target - level) * Math.min(1, dt * 3);
      if (Math.abs(level - target) < 0.01) level = target;
      time += dt;
      areaMat.opacity = 0.04 + 0.12 * level;
      sprayMat.opacity = 0.85 * level;
      if (level > 0) {
        for (let i = 0; i < count; i++) {
          const [a, ph, reach] = seeds[i];
          const k = (ph + time * 0.7) % 1;
          // plan angle within the arc, then plan → world (x = sin, z = −cos)
          const ang = centre + (a - 0.5) * arc;
          const r = k * radius * reach;
          pos[i * 3] = Math.sin(ang) * r;
          pos[i * 3 + 1] = 0.1 + 4 * radius * 0.18 * k * (1 - k);
          pos[i * 3 + 2] = -Math.cos(ang) * r;
        }
        sprayGeo.attributes.position.needsUpdate = true;
      }
      return open || level > 0;
    },
    focus: () => g.getWorldPosition(new THREE.Vector3()),
  };
  pickable(head, view);
  return view;
}

// ---------- lights ----------

function lightView(d: LightDevice, floor: Floor, ctx: DeviceCtx): DeviceView {
  const kind = d.kind ?? 'bulb';
  if (kind === 'string' && Array.isArray(d.path) && d.path.length >= 2) return stringLightView(d, floor, ctx);
  if (kind === 'tree') return treeLightView(d, floor, ctx);
  const g = new THREE.Group();
  const z = d.z ?? (kind === 'strip' ? 0.9 : kind === 'flood' ? 2.6 : kind === 'lamp' ? 1.3 : kind === 'desk' ? 1.15 : floor.height - 0.15);
  g.position.copy(w3(d.pos, z));
  g.rotation.y = yaw(d.rot);

  const mat = new THREE.MeshStandardMaterial({ color: 0x222833, emissive: 0x000000, roughness: 0.4 });
  let shape: THREE.Mesh;
  if (kind === 'strip') shape = new THREE.Mesh(new THREE.BoxGeometry(d.length ?? 1.2, 0.03, 0.03), mat);
  else if (kind === 'flood') shape = new THREE.Mesh(new THREE.BoxGeometry(0.18, 0.1, 0.08), mat);
  else shape = new THREE.Mesh(new THREE.SphereGeometry(kind === 'lamp' ? 0.12 : kind === 'desk' ? 0.075 : 0.09, 18, 12), mat);
  g.add(shape);
  const standMat = new THREE.MeshStandardMaterial({ color: ctx.theme.device });
  if (kind === 'lamp') {
    const stand = new THREE.Mesh(new THREE.CylinderGeometry(0.015, 0.015, z, 8), standMat);
    stand.position.y = -z / 2;
    g.add(stand);
  }
  if (kind === 'desk') {
    // a desk lamp: short stand on a round foot, standing on whatever is below (the desk)
    const stand = new THREE.Mesh(new THREE.CylinderGeometry(0.012, 0.012, 0.36, 8), standMat);
    stand.position.y = -0.2;
    const foot = new THREE.Mesh(new THREE.CylinderGeometry(0.075, 0.08, 0.02, 20), standMat);
    foot.position.y = -0.38;
    g.add(stand, foot);
  }

  const light = new THREE.PointLight(0xffffff, 0, kind === 'flood' ? 9 : kind === 'strip' ? 4.5 : kind === 'desk' ? 3.5 : 6.5, 1.6);
  light.position.y = kind === 'strip' ? 0.15 : -0.05;
  if (kind === 'flood') light.position.set(0, -0.3, -0.6);
  g.add(light);

  // a soft halo sprite so the lamp reads as "on" from far away
  const halo = new THREE.Sprite(
    new THREE.SpriteMaterial({ map: haloTexture(), color: 0xffffff, transparent: true, opacity: 0, depthWrite: false, blending: THREE.AdditiveBlending }),
  );
  // long strips (a string of fairy lights) would get a halo the size of a room: cap it
  halo.scale.setScalar(kind === 'strip' ? Math.min(1.4, (d.length ?? 1.2) * 0.9) : kind === 'desk' ? 0.45 : 0.7);
  g.add(halo);

  let color = new THREE.Color(0xffd9a0);
  let level = 0;
  let shown = 0;

  const view: DeviceView = {
    device: d,
    floor,
    object: g,
    entities: [d.entity],
    update(c) {
      const s = stateOf(c.hass, d.entity);
      color = lightColor(s);
      level = brightness(s);
      mat.color.set(isUnavailable(s) ? 0x3a3f4a : 0x2a3140);
      halo.material.color.copy(color);
    },
    tick(dt) {
      // fade in/out instead of switching instantly
      const diff = level - shown;
      if (Math.abs(diff) < 0.003) shown = level;
      else shown += diff * Math.min(1, dt * 8);
      light.color.copy(color);
      light.intensity = shown * (kind === 'flood' ? 10 : kind === 'strip' ? 3 : kind === 'desk' ? 2 : 3.5) * (ctx.theme.name === 'day' ? 0.6 : 1);
      mat.emissive.copy(color).multiplyScalar(shown * 1.6);
      halo.material.opacity = shown * (ctx.theme.name === 'day' ? 0.3 : 0.85);
      return shown !== level;
    },
    glow() {
      return level > 0 ? { color, amount: level } : null;
    },
    focus: () => g.getWorldPosition(new THREE.Vector3()),
  };
  pickable(g, view);
  return view;
}

/**
 * String lights (fairy lights, Christmas lights) along a path, e.g. all round the roof eaves:
 * a thin wire with bulbs every `spacing` metres, multicoloured if asked, twinkling if asked.
 * No real light sources – the bulbs glow through the bloom, which keeps a long string cheap.
 */
function stringLightView(d: LightDevice, floor: Floor, ctx: DeviceCtx): DeviceView {
  const path = d.path!;
  const closed = d.closed ?? true;
  const z = d.z ?? floor.height - 0.05;
  const spacing = Math.max(0.1, d.spacing ?? 0.3);
  const g = new THREE.Group();

  const corners = closed ? [...path, path[0]] : path;
  const wire = new LineBuilder();
  const bulbs: THREE.Vector3[] = [];
  for (let i = 0; i < corners.length - 1; i++) {
    const a = w3(corners[i], z);
    const b = w3(corners[i + 1], z);
    wire.seg(a, b);
    const n = Math.max(1, Math.round(a.distanceTo(b) / spacing));
    // every other bulb hangs a little lower, which reads as a string rather than a ruler
    for (let k = 0; k < n; k++) bulbs.push(a.clone().lerp(b, k / n).add(new THREE.Vector3(0, k % 2 ? -0.07 : -0.03, 0)));
  }
  if (!closed) bulbs.push(w3(path[path.length - 1], z));
  g.add(wire.build(lineMaterial(ctx.theme.name === 'day' ? 0x2b3340 : 0x16243f, 1, 0.8)));

  const palette = d.multicolor
    ? [0xff3b47, 0x3dff7a, 0x3ba8ff, 0xffd23b, 0xff5ef0].map((c) => new THREE.Color(c))
    : null;
  const pos = new Float32Array(bulbs.length * 3);
  const col = new Float32Array(bulbs.length * 3);
  const base = bulbs.map((_, i) => (palette ? palette[i % palette.length] : new THREE.Color(0xffd9a0)));
  bulbs.forEach((p, i) => p.toArray(pos, i * 3));
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  geo.setAttribute('color', new THREE.BufferAttribute(col, 3));
  const mat = new THREE.PointsMaterial({
    size: 0.32,
    map: haloTexture(),
    vertexColors: true,
    transparent: true,
    depthWrite: false,
    blending: ctx.theme.name === 'day' ? THREE.NormalBlending : THREE.AdditiveBlending,
  });
  const points = new THREE.Points(geo, mat);
  g.add(points);

  let on = false;
  let shown = 0;
  let time = 0;
  const paint = () => {
    for (let i = 0; i < base.length; i++) {
      const twinkle = d.twinkle ? 0.65 + 0.35 * Math.sin(time * 2.2 + i * 1.7) : 1;
      // switched off the bulbs stay faintly visible; switched on they go past 1 so the bloom picks them up
      const k = 0.12 + 1.8 * shown * twinkle;
      col[i * 3] = base[i].r * k;
      col[i * 3 + 1] = base[i].g * k;
      col[i * 3 + 2] = base[i].b * k;
    }
    geo.attributes.color.needsUpdate = true;
  };
  paint();

  const view: DeviceView = {
    device: d,
    floor,
    object: g,
    entities: [d.entity],
    update(c) {
      const s = stateOf(c.hass, d.entity);
      on = isOn(s);
      if (!palette) {
        const cl = lightColor(s);
        base.forEach((b) => b.copy(cl));
      }
    },
    tick(dt) {
      time += dt;
      const target = on ? 1 : 0;
      shown += (target - shown) * Math.min(1, dt * 5);
      if (Math.abs(shown - target) < 0.01) shown = target;
      paint();
      // keep running only while fading, or while twinkling
      return shown !== target || (on && !!d.twinkle);
    },
    // a string inside a room tints it a little, like a dim lamp in the mix of its bulb colours
    glow() {
      if (!on) return null;
      const mix = new THREE.Color(0, 0, 0);
      for (const b of base) mix.add(b);
      return { color: mix.multiplyScalar(1 / Math.max(1, base.length)), amount: 0.5 };
    },
    focus: () => bulbs[0].clone().add(g.getWorldPosition(new THREE.Vector3())),
  };
  pickable(points, view);
  return view;
}

/**
 * A Christmas tree with its lights (a Twinkly string, or a light group of the strings on it): a green cone
 * on a short trunk, a star on top and two strands of bulbs spiralling up round it – multicoloured and
 * twinkling unless the plan says otherwise. One soft light inside lets it tint the room around it.
 */
function treeLightView(d: LightDevice, floor: Floor, ctx: DeviceCtx): DeviceView {
  const day = ctx.theme.name === 'day';
  const h = Math.max(0.6, d.height ?? 1.8);
  const trunkH = Math.min(0.25, h * 0.14);
  const R = h * 0.3; // radius where the branches start
  const g = new THREE.Group();
  g.position.copy(w3(d.pos, d.z ?? 0));

  const trunk = new THREE.Mesh(new THREE.CylinderGeometry(0.05, 0.06, trunkH, 10), new THREE.MeshStandardMaterial({ color: day ? 0x6b4a2e : 0x3a2818 }));
  trunk.position.y = trunkH / 2;
  const green = day ? 0x2f7a47 : 0x0e3a22;
  const needles = new THREE.MeshStandardMaterial({ color: green, emissive: 0x000000, roughness: 0.85, flatShading: true });
  const cone = new THREE.Mesh(new THREE.ConeGeometry(R, h - trunkH, 14, 1), needles);
  cone.position.y = trunkH + (h - trunkH) / 2;
  g.add(trunk, cone);

  // the star on top, with a halo once the lights are on
  const starMat = new THREE.MeshStandardMaterial({ color: 0x8a7a3a, emissive: 0x000000, roughness: 0.3 });
  const star = new THREE.Mesh(new THREE.OctahedronGeometry(0.075), starMat);
  star.position.y = h + 0.05;
  star.scale.set(1, 1.35, 0.45);
  const starHalo = new THREE.Sprite(
    new THREE.SpriteMaterial({ map: haloTexture(), color: 0xffd23b, transparent: true, opacity: 0, depthWrite: false, blending: THREE.AdditiveBlending }),
  );
  starHalo.position.copy(star.position);
  starHalo.scale.setScalar(0.45);
  g.add(star, starHalo);

  // two strands winding up just off the cone's surface, a thin wire between their bulbs
  const turns = 5;
  const perStrand = ctx.high ? 70 : 45;
  const wire = new LineBuilder();
  const bulbs: THREE.Vector3[] = [];
  for (let s = 0; s < 2; s++) {
    let prev: THREE.Vector3 | undefined;
    for (let i = 0; i < perStrand; i++) {
      const t = ((i + 0.5) / perStrand) * 0.94; // stop just under the star
      const a = s * Math.PI + t * turns * Math.PI * 2;
      const r = R * (1 - t) + 0.03;
      const p = new THREE.Vector3(Math.cos(a) * r, trunkH + t * (h - trunkH), Math.sin(a) * r);
      if (prev) wire.seg(prev, p);
      bulbs.push(p);
      prev = p;
    }
  }
  g.add(wire.build(lineMaterial(day ? 0x2b3340 : 0x16243f, 1, 0.6)));

  const multicolor = d.multicolor !== false;
  const twinkle = d.twinkle !== false;
  const palette = [0xff3b47, 0x3dff7a, 0x3ba8ff, 0xffd23b, 0xff5ef0].map((c) => new THREE.Color(c));
  const base = bulbs.map((_, i) => (multicolor ? palette[i % palette.length].clone() : new THREE.Color(0xffd9a0)));
  const pos = new Float32Array(bulbs.length * 3);
  const col = new Float32Array(bulbs.length * 3);
  bulbs.forEach((p, i) => p.toArray(pos, i * 3));
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  geo.setAttribute('color', new THREE.BufferAttribute(col, 3));
  const mat = new THREE.PointsMaterial({
    size: 0.22,
    map: haloTexture(),
    vertexColors: true,
    transparent: true,
    depthWrite: false,
    blending: day ? THREE.NormalBlending : THREE.AdditiveBlending,
  });
  g.add(new THREE.Points(geo, mat));

  const light = new THREE.PointLight(0xffffff, 0, 4, 1.6);
  light.position.y = h * 0.45;
  g.add(light);

  const mix = new THREE.Color();
  const mixBase = () => {
    mix.setRGB(0, 0, 0);
    for (const b of base) mix.add(b);
    mix.multiplyScalar(1 / Math.max(1, base.length));
  };
  mixBase();

  let on = false;
  let level = 0;
  let shown = 0;
  let time = 0;
  const paint = () => {
    // a dimmed tree still reads as lit, just softer
    const dim = 0.4 + 0.6 * level;
    for (let i = 0; i < base.length; i++) {
      const tw = twinkle ? 0.6 + 0.4 * Math.sin(time * 2.2 + i * 1.7) : 1;
      const k = 0.1 + 1.8 * shown * tw * dim;
      col[i * 3] = base[i].r * k;
      col[i * 3 + 1] = base[i].g * k;
      col[i * 3 + 2] = base[i].b * k;
    }
    geo.attributes.color.needsUpdate = true;
    starMat.emissive.setHex(0xffd23b).multiplyScalar(shown * 1.4);
    starHalo.material.opacity = shown * (day ? 0.35 : 0.9);
    needles.emissive.setHex(0x0c3a1c).multiplyScalar(shown * 0.6);
    light.color.copy(mix);
    light.intensity = shown * 2.2 * dim * (day ? 0.6 : 1);
  };
  paint();

  const view: DeviceView = {
    device: d,
    floor,
    object: g,
    entities: [d.entity],
    update(c) {
      const s = stateOf(c.hass, d.entity);
      on = isOn(s);
      level = brightness(s);
      needles.color.setHex(isUnavailable(s) ? (day ? 0x56605a : 0x1c2620) : green);
      if (!multicolor) {
        const cl = lightColor(s);
        base.forEach((b) => b.copy(cl));
        mixBase();
      }
    },
    tick(dt) {
      time += dt;
      const target = on ? 1 : 0;
      shown += (target - shown) * Math.min(1, dt * 5);
      if (Math.abs(shown - target) < 0.01) shown = target;
      paint();
      return shown !== target || (on && twinkle);
    },
    glow() {
      return on ? { color: mix.clone(), amount: 0.6 } : null;
    },
    focus: () => g.getWorldPosition(new THREE.Vector3()).add(new THREE.Vector3(0, h / 2, 0)),
  };
  pickable(g, view);
  return view;
}

let _halo: THREE.Texture | null = null;
function haloTexture(): THREE.Texture {
  if (_halo) return _halo;
  const c = document.createElement('canvas');
  c.width = c.height = 64;
  const x = c.getContext('2d')!;
  const grad = x.createRadialGradient(32, 32, 0, 32, 32, 32);
  grad.addColorStop(0, 'rgba(255,255,255,1)');
  grad.addColorStop(0.25, 'rgba(255,255,255,.55)');
  grad.addColorStop(1, 'rgba(255,255,255,0)');
  x.fillStyle = grad;
  x.fillRect(0, 0, 64, 64);
  _halo = new THREE.CanvasTexture(c);
  return _halo;
}

// ---------- cameras ----------

function cameraView(d: CameraDevice, floor: Floor, ctx: DeviceCtx): DeviceView {
  const t = ctx.theme;
  const g = new THREE.Group();
  const z = d.z ?? 2.5;
  g.position.copy(w3(d.pos, z));
  const head = new THREE.Group();
  head.rotation.y = yaw(d.rot);
  g.add(head);

  const bodyMat = new THREE.MeshStandardMaterial({ color: t.name === 'day' ? 0xf2f4f7 : 0x1a2a4a, emissive: 0x000000 });
  const body = new THREE.Mesh(new THREE.BoxGeometry(0.14, 0.12, 0.2), bodyMat);
  head.add(body);
  const lens = new THREE.Mesh(
    new THREE.CylinderGeometry(0.035, 0.035, 0.03, 16),
    new THREE.MeshStandardMaterial({ color: 0x050505, emissive: 0x1a6cff, emissiveIntensity: 0.6 }),
  );
  lens.rotation.x = Math.PI / 2;
  lens.position.z = -0.11;
  head.add(lens);
  head.add(edgeBox(0.14, 0.12, 0.2, t.deviceEdge, 1));

  // field of view on the floor below: a fan that fades out towards its far edge
  const fov = (d.fov ?? 100) * DEG;
  const range = d.range ?? 7;
  const steps = 24;
  const rim: THREE.Vector3[] = [];
  for (let i = 0; i <= steps; i++) {
    const a = -fov / 2 + (fov * i) / steps;
    rim.push(new THREE.Vector3(Math.sin(a) * range, 0, -Math.cos(a) * range)); // −z is "forward"
  }
  const fan: number[] = [];
  const alpha: number[] = [];
  for (let i = 0; i < steps; i++) {
    fan.push(0, 0, 0, rim[i + 1].x, 0, rim[i + 1].z, rim[i].x, 0, rim[i].z);
    alpha.push(1, 1, 1, 1, 1, 1, 1, 0, 1, 1, 1, 0);
  }
  const wedgeGeo = new THREE.BufferGeometry();
  wedgeGeo.setAttribute('position', new THREE.Float32BufferAttribute(fan, 3));
  wedgeGeo.setAttribute('color', new THREE.Float32BufferAttribute(alpha, 4));
  const wedgeMat = new THREE.MeshBasicMaterial({
    color: t.wallEdge,
    vertexColors: true,
    transparent: true,
    opacity: 0.09,
    depthWrite: false,
    side: THREE.DoubleSide,
    ...OUTSIDE_ONLY,
  });
  const wedge = new THREE.Mesh(wedgeGeo, wedgeMat);
  wedge.position.y = -z + 0.035;
  wedge.rotation.y = yaw(d.rot);
  wedge.renderOrder = 4;
  g.add(wedge);
  // outline: the two sides fading out, the far arc faint
  const wl = new LineBuilder();
  wl.seg(new THREE.Vector3(), rim[0]);
  wl.seg(new THREE.Vector3(), rim[steps]);
  for (let i = 0; i < steps; i++) wl.seg(rim[i], rim[i + 1]);
  const wedgeLineMat = lineMaterial(t.wallEdge, 1, 0.3);
  Object.assign(wedgeLineMat, OUTSIDE_ONLY);
  const wedgeLines = wl.build(wedgeLineMat);
  wedgeLines.position.y = -z + 0.04;
  wedgeLines.rotation.y = yaw(d.rot);
  g.add(wedgeLines);

  // a beam from the camera down to the floor makes the mount readable from far
  const beam = new LineBuilder();
  beam.seg(new THREE.Vector3(0, 0, 0), new THREE.Vector3(0, -z + 0.04, 0));
  const beamLine = beam.build(lineMaterial(t.wallEdge, 1, 0.35));
  g.add(beamLine);

  const motion = d.motion ?? [];
  let alarm = false;
  let pulse = 0;
  const badge = makeBadge('nh-cam', true);
  badge.obj.position.set(0, 0.32, 0);
  g.add(badge.obj);

  const view: DeviceView = {
    device: d,
    floor,
    object: g,
    entities: [d.entity, ...motion],
    badge,
    update(c) {
      const hits = motion.filter((m) => isOn(stateOf(c.hass, m)));
      alarm = hits.length > 0;
      const s = stateOf(c.hass, d.entity);
      const name = d.name ?? s?.attributes.friendly_name?.replace(/ (live view|hd stream|sd stream)$/i, '') ?? d.entity;
      badge.el.classList.toggle('alarm', alarm);
      badge.el.classList.toggle('off', isUnavailable(s));
      const what = hits.map((h) => detectionWord(h, c.hass));
      badge.el.innerHTML = `<span class="ico">◉</span>${escape(name)}${alarm ? ` · <b>${escape([...new Set(what)].join(', ') || 'motion')}</b>` : ''}`;
      const col = alarm ? t.alert : t.wallEdge;
      wedgeMat.color.set(col);
      wedgeLineMat.color.set(col);
      bodyMat.emissive.set(alarm ? t.alert : 0x000000);
      if (!alarm) {
        wedgeMat.opacity = 0.09;
        bodyMat.emissiveIntensity = 0;
      }
    },
    tick(dt) {
      if (!alarm) return false;
      pulse += dt * 4;
      const k = 0.5 + 0.5 * Math.sin(pulse);
      wedgeMat.opacity = 0.25 + 0.3 * k;
      bodyMat.emissiveIntensity = 0.4 + 0.6 * k;
      return true;
    },
    alarm: () => alarm,
    setExtras(visible) {
      wedge.visible = wedgeLines.visible = beamLine.visible = visible;
    },
    focus: () => g.getWorldPosition(new THREE.Vector3()),
  };
  pickable(head, view);
  // the cone on the ground is marked, so a tap on it inside a room can go to the room instead
  wedge.userData.pick = { kind: 'device', view, wedge: true };
  return view;
}

/**
 * Camera cones are drawn outside the house only: room floors write 1 into the stencil buffer
 * (see ROOM_FLOOR_STENCIL) and the cones skip every pixel marked that way.
 */
const OUTSIDE_ONLY = {
  stencilWrite: true,
  stencilRef: 1,
  stencilFunc: THREE.NotEqualStencilFunc,
  stencilFail: THREE.KeepStencilOp,
  stencilZFail: THREE.KeepStencilOp,
  stencilZPass: THREE.KeepStencilOp,
} as const;

export const ROOM_FLOOR_STENCIL = {
  stencilWrite: true,
  stencilRef: 1,
  stencilFunc: THREE.AlwaysStencilFunc,
  stencilZPass: THREE.ReplaceStencilOp,
} as const;

/**
 * what a detection sensor reports: judged by its friendly name first (entity ids can lag
 * behind a rename or be reshuffled by an integration), then by its entity id
 */
export function detectionWord(entityId: string, hass?: HomeAssistant): string {
  for (const text of [hass?.states[entityId]?.attributes.friendly_name, entityId]) {
    const t = String(text ?? '').toLowerCase();
    if (/person|people|human/.test(t)) return 'person';
    if (/vehicle|car\b/.test(t)) return 'vehicle';
    if (/\bpet|animal|dog|cat\b/.test(t)) return 'pet';
    if (/package|parcel/.test(t)) return 'package';
  }
  return 'motion';
}

// ---------- TV ----------

function tvView(d: TvDevice, floor: Floor, ctx: DeviceCtx): DeviceView {
  const t = ctx.theme;
  const W = d.width ?? 1.23;
  const H = W * (9 / 16);
  const g = new THREE.Group();
  g.position.copy(w3(d.pos, d.z ?? 1.25));
  g.rotation.y = yaw(d.rot);
  const frameMat = new THREE.MeshStandardMaterial({ color: 0x0b0d12, roughness: 0.3, metalness: 0.4 });
  const frame = new THREE.Mesh(new THREE.BoxGeometry(W + 0.04, H + 0.04, 0.05), frameMat);
  g.add(frame);
  const screenMat = new THREE.MeshBasicMaterial({ color: 0x050608, toneMapped: false });
  const screen = new THREE.Mesh(new THREE.PlaneGeometry(W, H), screenMat);
  screen.position.z = -0.027; // the screen faces the device's "forward" (−z)
  screen.rotation.y = Math.PI;
  g.add(screen);
  g.add(edgeBox(W + 0.04, H + 0.04, 0.05, t.deviceEdge, 1));
  const glowLight = new THREE.PointLight(0x4f8bff, 0, 4, 1.8);
  glowLight.position.z = -0.6;
  g.add(glowLight);

  let current: string | undefined;
  let on = false;
  const loader = new THREE.TextureLoader();
  loader.crossOrigin = 'anonymous';

  const view: DeviceView = {
    device: d,
    floor,
    object: g,
    entities: [d.entity, ...(d.power ? [d.power] : [])],
    update(c) {
      const s = stateOf(c.hass, d.entity);
      on = !!s && ['on', 'playing', 'paused', 'idle'].includes(s.state);
      const pic: string | undefined = s?.attributes.entity_picture;
      if (on && pic && pic !== current && c.hass) {
        current = pic;
        const url = pic.startsWith('http') || pic.startsWith('data:') ? pic : c.hass.hassUrl(pic);
        loader.load(url, (tex) => {
          if (current !== pic) return tex.dispose();
          tex.colorSpace = THREE.SRGBColorSpace;
          screenMat.map?.dispose();
          screenMat.map = tex;
          screenMat.color.set(0xffffff);
          screenMat.needsUpdate = true;
          c.requestRender();
        });
      }
      if (!on || !pic) {
        current = undefined;
        if (screenMat.map) {
          screenMat.map.dispose();
          screenMat.map = null;
          screenMat.needsUpdate = true;
        }
      }
      // without artwork a lit screen shows the source as a calm colour
      if (!screenMat.map) screenMat.color.set(on ? appColor(s?.attributes.app_name ?? s?.attributes.source) : 0x050608);
      glowLight.intensity = on ? 2.2 : 0;
      glowLight.color.set(on ? appColor(s?.attributes.app_name ?? s?.attributes.source) : 0x000000);
    },
    focus: () => g.getWorldPosition(new THREE.Vector3()),
  };
  pickable(g, view);
  return view;
}

/** recognisable colours for common TV apps */
function appColor(app?: string): number {
  const a = (app ?? '').toLowerCase();
  if (a.includes('netflix')) return 0xe50914;
  if (a.includes('youtube')) return 0xff2a2a;
  if (a.includes('disney')) return 0x1f4fd8;
  if (a.includes('prime')) return 0x00a8e1;
  if (a.includes('hbo') || a.includes('max')) return 0x6b2cff;
  if (a.includes('spotify')) return 0x1db954;
  if (a.includes('tv') || a.includes('hdmi')) return 0x2f7dff;
  return 0x3a6dff;
}

// ---------- climate ----------

function climateView(d: ClimateDevice, floor: Floor, ctx: DeviceCtx): DeviceView {
  const t = ctx.theme;
  const g = new THREE.Group();
  g.position.copy(w3(d.pos, d.z ?? floor.height - 0.4));
  g.rotation.y = yaw(d.rot);
  const mat = new THREE.MeshStandardMaterial({ color: t.name === 'day' ? 0xffffff : 0x1c2c4c, emissive: 0x000000 });
  g.add(new THREE.Mesh(new THREE.BoxGeometry(0.9, 0.28, 0.22), mat));
  g.add(edgeBox(0.9, 0.28, 0.22, t.deviceEdge, 1));

  // airflow: little dashes drifting out of the unit
  const flowCount = 36;
  const flowGeo = new THREE.BufferGeometry();
  const flowPos = new Float32Array(flowCount * 3);
  const seeds = Array.from({ length: flowCount }, () => Math.random());
  flowGeo.setAttribute('position', new THREE.BufferAttribute(flowPos, 3));
  const flowMat = new THREE.PointsMaterial({ size: 0.05, color: 0x6fd0ff, transparent: true, opacity: 0, depthWrite: false, blending: THREE.AdditiveBlending });
  const flow = new THREE.Points(flowGeo, flowMat);
  g.add(flow);

  const badge = makeBadge('nh-climate', true);
  badge.obj.position.set(0, 0.35, 0);
  g.add(badge.obj);
  let active = false;
  let phase = 0;

  const view: DeviceView = {
    device: d,
    floor,
    object: g,
    entities: [d.entity],
    badge,
    update(c) {
      const s = stateOf(c.hass, d.entity);
      const mode = s?.state ?? 'off';
      active = !!s && mode !== 'off' && !isUnavailable(s);
      const heat = mode === 'heat' || s?.attributes.hvac_action === 'heating';
      const col = heat ? 0xff8a3d : 0x5fd0ff;
      flowMat.color.set(col);
      mat.emissive.set(active ? col : 0x000000);
      mat.emissiveIntensity = active ? 0.35 : 0;
      const cur = s?.attributes.current_temperature;
      const target = s?.attributes.temperature;
      badge.el.classList.toggle('active', active);
      badge.el.innerHTML = `<span class="ico">❄</span>${cur != null ? `${cur}°` : '–'}${active && target != null ? ` → ${target}°` : ''}`;
      if (!active) flowMat.opacity = 0;
    },
    tick(dt) {
      if (!active) return false;
      phase += dt;
      for (let i = 0; i < flowCount; i++) {
        const k = (seeds[i] + phase * 0.35) % 1;
        const x = (seeds[(i * 7) % flowCount] - 0.5) * 0.8;
        flowPos[i * 3] = x * (1 + k * 0.6);
        flowPos[i * 3 + 1] = -0.15 - k * 0.9;
        flowPos[i * 3 + 2] = -0.15 - k * 1.4;
      }
      flowGeo.attributes.position.needsUpdate = true;
      flowMat.opacity = 0.75;
      return true;
    },
    focus: () => g.getWorldPosition(new THREE.Vector3()),
  };
  pickable(g, view);
  return view;
}

// ---------- appliances ----------

function applianceView(d: ApplianceDevice, floor: Floor, ctx: DeviceCtx): DeviceView {
  const t = ctx.theme;
  const kind = d.kind ?? 'plug';
  const size: Record<string, [number, number, number]> = {
    purifier: [0.32, 0.6, 0.32],
    dehumidifier: [0.36, 0.55, 0.26],
    fan: [0.35, 1.0, 0.35],
    plug: [0.08, 0.08, 0.05],
    washer: [0.6, 0.85, 0.6],
  };
  const [w, h, dep] = size[kind];
  const g = new THREE.Group();
  g.position.copy(w3(d.pos, d.z ?? (kind === 'plug' ? 0.3 : h / 2)));
  g.rotation.y = yaw(d.rot);
  const mat = new THREE.MeshStandardMaterial({ color: t.name === 'day' ? 0xf4f6f8 : t.device, emissive: 0x000000, roughness: 0.5 });
  g.add(new THREE.Mesh(new THREE.BoxGeometry(w, h, dep), mat));
  g.add(edgeBox(w, h, dep, t.deviceEdge, 1));
  const ring = new THREE.Mesh(
    new THREE.TorusGeometry(Math.min(w, dep) * 0.38, 0.012, 6, 28),
    new THREE.MeshBasicMaterial({ color: t.ok, transparent: true, opacity: 0 }),
  );
  ring.rotation.x = Math.PI / 2;
  ring.position.y = h / 2 + 0.01;
  g.add(ring);
  let active = false;

  const view: DeviceView = {
    device: d,
    floor,
    object: g,
    entities: [d.entity, ...(d.power ? [d.power] : [])],
    update(c) {
      const s = stateOf(c.hass, d.entity);
      const watts = num(stateOf(c.hass, d.power));
      active = d.power && watts !== undefined ? watts > (d.active_watts ?? 5) : isOn(s);
      mat.emissive.set(active ? t.ok : 0x000000);
      mat.emissiveIntensity = active ? 0.3 : 0;
      (ring.material as THREE.MeshBasicMaterial).opacity = active ? 0.9 : 0;
    },
    tick(dt) {
      if (!active) return false;
      ring.rotation.z += dt * 3;
      return true;
    },
    focus: () => g.getWorldPosition(new THREE.Vector3()),
  };
  pickable(g, view);
  return view;
}

// ---------- vacuum ----------

function vacuumView(d: VacuumDevice, floor: Floor, ctx: DeviceCtx): DeviceView {
  const t = ctx.theme;
  const g = new THREE.Group();
  const home = w3(d.pos, 0.06);
  g.position.copy(home);
  const mat = new THREE.MeshStandardMaterial({ color: t.name === 'day' ? 0xffffff : 0x1d2b48, emissive: 0x000000 });
  const body = new THREE.Mesh(new THREE.CylinderGeometry(0.17, 0.17, 0.09, 28), mat);
  g.add(body);
  const ringMat = new THREE.MeshBasicMaterial({ color: t.wallEdge, transparent: true, opacity: 0.9 });
  const ring = new THREE.Mesh(new THREE.TorusGeometry(0.17, 0.008, 6, 36), ringMat);
  ring.rotation.x = Math.PI / 2;
  ring.position.y = 0.046;
  g.add(ring);
  const dock = new THREE.Mesh(new THREE.BoxGeometry(0.3, 0.12, 0.08), new THREE.MeshStandardMaterial({ color: t.device }));
  // the dock stands behind the parked robot, against the wall it faces away from
  const [fx, fy] = facing(d.rot);
  dock.position.copy(w3([d.pos[0] - fx * 0.24, d.pos[1] - fy * 0.24], 0.06));
  dock.rotation.y = yaw(d.rot);
  const root = new THREE.Group();
  root.add(g, dock);

  // a red ring pulsing on the floor round the robot while it reports an error
  const haloMat = new THREE.MeshBasicMaterial({ color: t.alert, transparent: true, opacity: 0.85, toneMapped: false, depthWrite: false, side: THREE.DoubleSide });
  const halo = new THREE.Mesh(new THREE.RingGeometry(0.22, 0.28, 40), haloMat);
  halo.rotation.x = -Math.PI / 2;
  halo.position.y = -0.045;
  halo.visible = false;
  g.add(halo);

  const badge = makeBadge('nh-vac', false);
  badge.obj.position.set(0, 0.3, 0);
  g.add(badge.obj);
  let cleaning = false;
  let phase = 0;
  let pulse = 0;
  let error = '';
  let room = '';
  /** where the robot's map says it is (null without a map) */
  let target: THREE.Vector3 | null = null;

  const view: DeviceView = {
    device: d,
    floor,
    object: root,
    entities: [d.entity, ...(d.map ? [d.map] : []), ...(d.error ? [d.error] : [])],
    badge,
    update(c) {
      const s = stateOf(c.hass, d.entity);
      const st = s?.state ?? 'unknown';
      cleaning = st === 'cleaning' || st === 'returning';
      error = errorText(stateOf(c.hass, d.error)) || (st === 'error' ? 'error' : '');
      const pose = d.map ? decodeDreamePose(stateOf(c.hass, d.map)?.state) : null;
      if (pose) {
        const p = dreameToPlan(pose, d.pos, d.rot ?? 0, d.map_rot ?? 0);
        target = w3(p, home.y);
        room = roomAt(floor, p);
      } else {
        target = null;
        room = '';
      }
      ringMat.color.set(error ? t.alert : cleaning ? t.ok : t.wallEdge);
      mat.emissive.set(error ? t.alert : cleaning ? t.ok : 0x000000);
      mat.emissiveIntensity = error ? 0.35 : cleaning ? 0.25 : 0;
      halo.visible = !!error;
      const bat = s?.attributes.battery_level;
      const where = room ? ` <span class="sub">· ${escape(room)}</span>` : '';
      badge.el.classList.toggle('alarm', !!error);
      badge.el.innerHTML = error
        ? `<span class="ico">⚠</span>${escape(error)}${where}`
        : `<span class="ico">⬤</span>${escape(st)}${bat != null ? ` · ${bat}%` : ''}${cleaning ? where : ''}`;
      badge.important = cleaning || !!error;
      if (target) {
        // a big jump (first load, the robot carried elsewhere) is a jump, not a slide through walls
        if (g.position.distanceTo(target) > 2.5) g.position.copy(target);
      } else if (!cleaning) g.position.copy(home);
    },
    tick(dt) {
      let busy = false;
      if (target) {
        // the map updates every few seconds: glide to each new spot
        if (g.position.distanceTo(target) > 0.005) {
          g.position.lerp(target, Math.min(1, dt * 2.5));
          busy = true;
        }
      } else if (cleaning) {
        phase += dt * 0.35;
        // no map: a lazy figure-eight in front of the dock while cleaning
        g.position.set(home.x + Math.sin(phase) * 1.4, home.y, home.z + Math.sin(phase * 2) * 0.8 + 0.9);
        busy = true;
      }
      if (error) {
        pulse += dt;
        const k = 0.5 + 0.5 * Math.sin(pulse * 4);
        halo.scale.setScalar(1 + 0.45 * k);
        haloMat.opacity = 0.9 - 0.55 * k;
        busy = true;
      }
      return busy;
    },
    problem: () => (error ? `${error}${room ? ` · ${room}` : ''}` : null),
    focus: () => g.getWorldPosition(new THREE.Vector3()),
  };
  pickable(root, view);
  return view;
}

const NO_ERROR = new Set(['', '0', 'ok', 'none', 'no_error', 'no error', 'false', 'off', 'unknown', 'unavailable']);

/** the robot's error from its error entity: '' when there is none */
function errorText(s?: HassEntity): string {
  const v = (s?.state ?? '').trim();
  if (NO_ERROR.has(v.toLowerCase())) return '';
  return /^\d+$/.test(v) ? `error ${v}` : v;
}

/** the room a plan point is in – or right next to, since a robot hugging a wall can read a few cm outside */
function roomAt(floor: Floor, p: Vec2): string {
  const rooms = (floor.rooms ?? []).filter((r) => Array.isArray(r.polygon) && r.polygon.length >= 3);
  const inside = rooms.find((r) => pointInPolygon(p, r.polygon));
  if (inside) return inside.name;
  let best = '';
  let bestDist = 0.6;
  for (const r of rooms)
    for (let i = 0; i < r.polygon.length; i++) {
      const { dist } = projectOnSegment(p, r.polygon[i], r.polygon[(i + 1) % r.polygon.length]);
      if (dist < bestDist) {
        bestDist = dist;
        best = r.name;
      }
    }
  return best;
}

// ---------- sensors ----------

function sensorView(d: SensorDevice, floor: Floor, ctx: DeviceCtx): DeviceView {
  const t = ctx.theme;
  const g = new THREE.Group();
  g.position.copy(w3(d.pos, d.z ?? 1.5));
  const puck = new THREE.Mesh(
    new THREE.CylinderGeometry(0.05, 0.05, 0.03, 16),
    new THREE.MeshStandardMaterial({ color: t.name === 'day' ? 0xffffff : t.device, emissive: t.wallEdge, emissiveIntensity: 0.15 }),
  );
  puck.rotation.x = Math.PI / 2;
  g.add(puck);
  const badge = makeBadge('nh-sensor', false);
  badge.obj.position.set(0, 0.18, 0);
  g.add(badge.obj);
  const view: DeviceView = {
    device: d,
    floor,
    object: g,
    entities: [d.entity],
    badge,
    update(c) {
      const s = stateOf(c.hass, d.entity);
      const unit = s?.attributes.unit_of_measurement ?? '';
      badge.el.classList.toggle('off', isUnavailable(s));
      badge.el.textContent = isUnavailable(s) ? '–' : `${s!.state}${unit}`;
    },
    focus: () => g.getWorldPosition(new THREE.Vector3()),
  };
  pickable(g, view);
  return view;
}

// ---------- car ----------

// A coupé-SUV drawn after the Mazda CX-6e (4.85 × 1.935 × 1.62 m, 2.9 m wheelbase): its side profile in
// metres, nose at x = 0. Other sizes stretch it.
const CAR = { L: 4.85, H: 1.62, wheelF: 0.95, wheelR: 3.85, wheel: 0.38, arch: 0.44, sill: 0.2 };

/** a wheel arch cut into the sill, from its front over the wheel to its back */
function carArch(cx: number): Vec2[] {
  const a0 = Math.asin((CAR.sill - CAR.wheel) / CAR.arch); // where it meets the sill, below the hub
  const out: Vec2[] = [];
  for (let i = 0; i <= 12; i++) {
    const t = Math.PI - a0 - (i / 12) * (Math.PI - 2 * a0);
    out.push([cx + CAR.arch * Math.cos(t), CAR.wheel + CAR.arch * Math.sin(t)]);
  }
  return out;
}

/** the body up to the windows: low nose, long hood, a ducktail at the back */
const CAR_BODY: Vec2[] = [
  [0.1, CAR.sill],
  ...carArch(CAR.wheelF),
  ...carArch(CAR.wheelR),
  [4.74, CAR.sill], [4.82, 0.32], [4.85, 0.55], [4.85, 0.86], [4.81, 1.0], [4.66, 1.06],
  [3.7, 1.05], [2.4, 1.02], [1.45, 0.98],
  [0.95, 0.94], [0.45, 0.88], [0.14, 0.8], [0.03, 0.68], [0, 0.5], [0.03, 0.32],
];
/** windows and the black roof: a raked windscreen and a fastback falling to the ducktail */
const CAR_CABIN: Vec2[] = [
  [1.47, 0.95], [4.62, 1.02], [4.38, 1.18], [3.95, 1.4], [3.45, 1.55], [2.8, 1.62], [2.25, 1.585], [1.95, 1.4], [1.6, 1.08],
];

/** how much narrower the car is at a point: a rounded nose and tail in plan, sides leaning in above `from` */
function carNarrow(z: number, y: number, L: number, from: number, to: number, lean: number): number {
  const nose = Math.max(0, (-z - (L / 2 - 0.85)) / 0.85);
  const tail = Math.max(0, (z - (L / 2 - 0.6)) / 0.6);
  let k = 1 - 0.17 * nose * nose - 0.1 * tail * tail;
  if (y > from) k *= 1 - lean * Math.min(1, (y - from) / (to - from));
  return k;
}

interface CarPartShape {
  profile: Vec2[];
  width: number;
  bevel: number;
  /** lean the sides in from this height to that one, by this share */
  from: number;
  to: number;
  lean: number;
}

/** a side profile extruded across the car, edges rounded, nose towards −z */
function carPart(p: CarPartShape, L: number, sx: number, sy: number): THREE.BufferGeometry {
  const shape = new THREE.Shape(p.profile.map(([x, y]) => new THREE.Vector2(x * sx, y * sy)));
  const depth = Math.max(0.01, p.width - 2 * p.bevel);
  const geo = new THREE.ExtrudeGeometry(shape, {
    depth,
    bevelEnabled: true,
    bevelThickness: p.bevel,
    bevelSize: p.bevel,
    bevelOffset: -p.bevel,
    bevelSegments: 3,
    curveSegments: 4,
  });
  geo.translate(-L / 2, 0, -depth / 2);
  geo.rotateY(-Math.PI / 2);
  const pos = geo.getAttribute('position') as THREE.BufferAttribute;
  for (let i = 0; i < pos.count; i++) pos.setX(i, pos.getX(i) * carNarrow(pos.getZ(i), pos.getY(i), L, p.from, p.to, p.lean));
  pos.needsUpdate = true;
  geo.computeVertexNormals();
  return geo;
}

const CHARGING_STATES = /^(on|true|charging)$/i;
const UNLOCKED_STATES = new Set(['unlocked', 'unlocking', 'open', 'opening', 'jammed']);

function carView(d: CarDevice, floor: Floor, ctx: DeviceCtx): DeviceView {
  const t = ctx.theme;
  const L = d.length ?? 4.7;
  const W = d.width ?? 1.9;
  const H = d.height ?? 1.6;
  const sx = L / CAR.L;
  const sy = H / CAR.H;
  const g = new THREE.Group();
  g.position.copy(w3(d.pos, 0));
  g.rotation.y = yaw(d.rot);
  const car = new THREE.Group();

  const paintColor = new THREE.Color(d.color ?? (t.name === 'day' ? 0x3d4a5c : 0x1b2c54));
  const paint = new THREE.MeshStandardMaterial({
    color: paintColor,
    metalness: 0.3,
    roughness: 0.38,
    emissive: t.name === 'neon' ? paintColor.clone().multiplyScalar(0.12) : 0x000000,
  });
  const glass = new THREE.MeshStandardMaterial({ color: 0x0a0f18, metalness: 0.4, roughness: 0.12, emissive: t.name === 'neon' ? 0x06122a : 0x000000 });
  const black = new THREE.MeshStandardMaterial({ color: 0x0b0d11, roughness: 0.85 });

  const body: CarPartShape = { profile: CAR_BODY, width: W, bevel: 0.06, from: 0.86 * sy, to: 1.06 * sy, lean: 0.04 };
  const cabin: CarPartShape = { profile: CAR_CABIN, width: W * 0.9, bevel: 0.07, from: 0.98 * sy, to: 1.62 * sy, lean: 0.2 };
  car.add(new THREE.Mesh(carPart(body, L, sx, sy), paint), new THREE.Mesh(carPart(cabin, L, sx, sy), glass));

  // neon outlines of the body and the windows on both sides, and the B-pillar
  const lb = new LineBuilder();
  const side = (pts: Vec2[], part: CarPartShape, s: number, closed: boolean) => {
    const v = pts.map(([px, py]) => {
      const y = py * sy;
      const z = px * sx - L / 2;
      return new THREE.Vector3(s * (part.width / 2 - part.bevel + 0.004) * carNarrow(z, y, L, part.from, part.to, part.lean), y, z);
    });
    if (closed) lb.loop(v);
    else for (let i = 0; i + 1 < v.length; i++) lb.seg(v[i], v[i + 1]);
  };
  for (const s of [-1, 1]) {
    side(CAR_BODY, body, s, true);
    side(CAR_CABIN, cabin, s, true);
    side([[2.98, 1.0], [2.86, 1.6]], cabin, s, false);
  }
  car.add(lb.build(lineMaterial(t.deviceEdge, 1.2)));

  // black trim: arch eyebrows, sills, the lower bumpers and the mirrors
  const a0 = Math.asin((CAR.sill - CAR.wheel) / CAR.arch);
  const brow = new THREE.TorusGeometry(CAR.arch * sy + 0.01, 0.04, 6, 24, Math.PI - 2 * a0);
  brow.rotateZ(a0);
  brow.rotateY(Math.PI / 2);
  for (const wz of [CAR.wheelF, CAR.wheelR])
    for (const s of [-1, 1]) {
      const m = new THREE.Mesh(brow, black);
      m.position.set(s * (W / 2 - 0.035), CAR.wheel * sy, wz * sx - L / 2);
      car.add(m);
    }
  const sillLen = (CAR.wheelR - CAR.wheelF - 2 * CAR.arch) * sx;
  for (const s of [-1, 1]) {
    const sill = new THREE.Mesh(new THREE.BoxGeometry(0.03, 0.11, sillLen), black);
    sill.position.set(s * (W / 2 - 0.01), 0.26 * sy, ((CAR.wheelF + CAR.wheelR) / 2) * sx - L / 2);
    const mirror = new THREE.Mesh(new THREE.BoxGeometry(0.15, 0.07, 0.11), black);
    mirror.position.set(s * (W / 2 + 0.03), 1.0 * sy, 1.62 * sx - L / 2);
    car.add(sill, mirror);
  }
  // the lower grille under the nose and the diffuser under the tail
  const bumperF = new THREE.Mesh(new THREE.BoxGeometry(W * 0.62, 0.17, 0.05), black);
  bumperF.position.set(0, 0.36 * sy, -L / 2 + 0.03 * sx);
  const bumperR = new THREE.Mesh(new THREE.BoxGeometry(W * 0.7, 0.14, 0.05), black);
  bumperR.position.set(0, 0.33 * sy, L / 2 - 0.045 * sx);
  car.add(bumperF, bumperR);

  // wheels: black tyres, gunmetal five-spoke rims
  const r = CAR.wheel * sy;
  const tyreGeo = new THREE.CylinderGeometry(r, r, 0.25, 28).rotateZ(Math.PI / 2);
  const rimGeo = new THREE.CylinderGeometry(r * 0.7, r * 0.7, 0.02, 28).rotateZ(Math.PI / 2);
  const spokeGeo = new THREE.BoxGeometry(0.012, r * 0.62, 0.075).translate(0, r * 0.34, 0);
  const tyreMat = new THREE.MeshStandardMaterial({ color: 0x07090d, roughness: 0.9 });
  const rimMat = new THREE.MeshStandardMaterial({ color: 0x8a93a0, metalness: 0.7, roughness: 0.3, emissive: t.name === 'neon' ? 0x1c2533 : 0x000000 });
  for (const wz of [CAR.wheelF, CAR.wheelR])
    for (const s of [-1, 1]) {
      const wheel = new THREE.Group();
      wheel.add(new THREE.Mesh(tyreGeo, tyreMat));
      const rim = new THREE.Mesh(rimGeo, rimMat);
      rim.position.x = s * 0.126;
      wheel.add(rim);
      for (let k = 0; k < 5; k++) {
        const spoke = new THREE.Mesh(spokeGeo, black);
        spoke.position.x = s * 0.138;
        spoke.rotation.x = (k * 2 * Math.PI) / 5;
        wheel.add(spoke);
      }
      wheel.position.set(s * (W / 2 - 0.15), r, wz * sx - L / 2);
      car.add(wheel);
    }

  // lights: a light bar across the nose with the headlights under its ends and a lit badge;
  // a full-width bar at the back
  const front = new THREE.MeshBasicMaterial({ color: 0xe6f7ff, toneMapped: false });
  const rear = new THREE.MeshBasicMaterial({ color: 0xff2a3d, toneMapped: false });
  const fw = W * 0.8;
  const bar = new THREE.Mesh(new THREE.BoxGeometry(fw, 0.03, 0.03), front);
  bar.position.set(0, 0.74 * sy, -L / 2 + 0.075 * sx);
  car.add(bar);
  for (const s of [-1, 1]) {
    const hl = new THREE.Mesh(new THREE.BoxGeometry(0.3, 0.05, 0.03), front);
    hl.position.set(s * (fw / 2 - 0.15), 0.69 * sy, -L / 2 + 0.06 * sx);
    car.add(hl);
  }
  const logo = new THREE.Mesh(new THREE.TorusGeometry(0.075, 0.012, 6, 24), front);
  logo.position.set(0, 0.6 * sy, -L / 2 + 0.005);
  const tail = new THREE.Mesh(new THREE.BoxGeometry(W * 0.84, 0.04, 0.02), rear);
  tail.position.set(0, 0.93 * sy, L / 2 - 0.012 * sx);
  car.add(logo, tail);

  // charging: the port on the right rear wing lights up, a green halo pulses on the ground
  const ok = new THREE.MeshBasicMaterial({ color: t.ok, toneMapped: false });
  const port = new THREE.Mesh(new THREE.BoxGeometry(0.02, 0.1, 0.15), ok);
  port.position.set((W / 2) * carNarrow(L / 2 - 0.75 * sx, 0.92 * sy, L, body.from, body.to, body.lean) + 0.005, 0.92 * sy, L / 2 - 0.75 * sx);
  car.add(port);
  const halo = new LineBuilder();
  const ring: THREE.Vector3[] = [];
  for (let i = 0; i < 48; i++) {
    const a = (i / 48) * Math.PI * 2;
    ring.push(new THREE.Vector3(Math.cos(a) * (W / 2 + 0.35), 0.04, Math.sin(a) * (L / 2 + 0.35)));
  }
  halo.loop(ring);
  const haloMat = lineMaterial(t.ok, 2.2, 0.8);
  const haloLine = halo.build(haloMat);
  const glowMat = new THREE.MeshBasicMaterial({ color: t.ok, transparent: true, opacity: 0.12, depthWrite: false });
  const glow = new THREE.Mesh(new THREE.PlaneGeometry(W + 0.5, L + 0.5).rotateX(-Math.PI / 2), glowMat);
  glow.position.y = 0.02;
  car.add(haloLine, glow);
  g.add(car);

  // an outline of the bay stays when the car is away
  const bay = new LineBuilder();
  const hw = W / 2 + 0.25, hl2 = L / 2 + 0.3;
  bay.loop([new THREE.Vector3(-hw, 0.03, -hl2), new THREE.Vector3(hw, 0.03, -hl2), new THREE.Vector3(hw, 0.03, hl2), new THREE.Vector3(-hw, 0.03, hl2)]);
  g.add(bay.build(lineMaterial(t.wallEdge, 1.2, 0.5)));

  // the label: battery, range, charging and the lock
  const plugs = d.plug ? (Array.isArray(d.plug) ? d.plug : [d.plug]) : [];
  const badge = d.battery || d.range || d.lock || d.charging ? makeBadge('nh-car', true) : undefined;
  if (badge) {
    badge.obj.position.set(0, H + 0.5, 0);
    g.add(badge.obj);
  }

  let present = true;
  let charging = false;
  let plugged = false;
  let summary = '';
  const render = (hass?: HomeAssistant) => {
    const bat = stateOf(hass, d.battery);
    const level = bat && !isUnavailable(bat) ? Number(bat.state) : NaN;
    const ch = stateOf(hass, d.charging);
    charging = !!ch && CHARGING_STATES.test(ch.state);
    plugged = charging || plugs.some((id) => isOn(stateOf(hass, id)));
    const lk = stateOf(hass, d.lock);
    const locked = lk?.state === 'locked';
    const unlocked = !!lk && UNLOCKED_STATES.has(lk.state);
    const rng = stateOf(hass, d.range);
    const range = rng && !isUnavailable(rng) ? `${Number.isFinite(Number(rng.state)) ? Math.round(Number(rng.state)) : rng.state} ${rng.attributes.unit_of_measurement ?? ''}`.trim() : '';
    const pct = Number.isFinite(level) ? Math.round(Math.min(100, Math.max(0, level))) : NaN;

    summary = [
      Number.isFinite(pct) ? `${pct}%` : '',
      range,
      charging ? 'charging' : plugged ? 'plugged in' : '',
      locked ? 'locked' : unlocked ? lk!.state : '',
    ]
      .filter(Boolean)
      .join(' · ');
    if (!badge) return;
    const parts: string[] = [];
    if (charging) parts.push('<span class="bolt">⚡</span>');
    else if (plugged) parts.push('<span class="plug">🔌</span>');
    if (Number.isFinite(pct)) parts.push(`<span class="bat"><i style="width:${pct}%"></i></span>${pct}%`);
    if (range) parts.push(`<span class="sub">· ${escape(range)}</span>`);
    if (locked) parts.push('<span class="lk" title="locked">🔒</span>');
    else if (unlocked) parts.push(`<span class="unl" title="${escape(lk!.state)}">🔓</span>`);
    badge.el.innerHTML = parts.join(' ') || '–';
    badge.el.classList.toggle('charging', charging);
    badge.el.classList.toggle('low', pct < 20);
    badge.el.classList.toggle('mid', pct >= 20 && pct < 40);
    badge.el.classList.toggle('open', unlocked);
    badge.el.classList.toggle('off', !parts.length);
  };

  const view: DeviceView = {
    device: d,
    floor,
    object: g,
    entities: [...new Set([d.entity, d.presence, d.battery, d.range, d.charging, d.lock, ...plugs].filter((e): e is string => !!e))],
    badge,
    update(c) {
      const s = stateOf(c.hass, d.presence ?? d.entity);
      present = d.presence ? isOn(s) || s?.state === 'home' : true;
      car.visible = present;
      render(c.hass);
      haloLine.visible = glow.visible = charging;
      port.visible = plugged;
      if (badge) badge.el.style.display = present ? '' : 'none';
    },
    tick(_dt, time) {
      if (!present || !charging) return false;
      const k = 0.5 + 0.5 * Math.sin(time * 2.6);
      haloMat.opacity = 0.3 + 0.6 * k;
      glowMat.opacity = 0.05 + 0.12 * k;
      ok.color.setHex(t.ok).multiplyScalar(0.55 + 0.45 * k);
      return true;
    },
    summary: () => summary,
    focus: () => g.getWorldPosition(new THREE.Vector3()),
  };
  pickable(g, view);
  return view;
}

function escape(s: string) {
  return s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
}
