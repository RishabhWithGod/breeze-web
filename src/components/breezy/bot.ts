// Breezy: the 3D electrician guide. Built from primitives (no model file to download),
// drawn into one canvas, and paused whenever it is off screen or the tab is hidden.
import * as THREE from 'three';

export type BreezyState = 'idle' | 'listen' | 'think' | 'speak' | 'alert' | 'happy' | 'sleep';
type Expr = 'idle' | 'listen' | 'think' | 'speak' | 'alert' | 'happy' | 'sleep';

export const STATES: Record<BreezyState, { name: string; color: string; expr: Expr; meter: string }> = {
  idle: { name: 'Ready', color: '#3ee6ff', expr: 'idle', meter: 'READY' },
  listen: { name: 'Listening', color: '#8fb0ff', expr: 'listen', meter: 'REC' },
  think: { name: 'Thinking', color: '#6b8dff', expr: 'think', meter: '. . .' },
  speak: { name: 'Talking', color: '#3ee6ff', expr: 'speak', meter: 'LIVE' },
  alert: { name: 'Heads-up', color: '#ffb020', expr: 'alert', meter: 'CHECK' },
  happy: { name: 'Done', color: '#3ddc84', expr: 'happy', meter: 'PASS' },
  sleep: { name: 'Asleep', color: '#5a6b8f', expr: 'sleep', meter: 'OFF' },
};

export type Move = 'wave' | 'celebrate' | 'thumbsUp' | 'dance' | 'shrug' | 'tipHat' | 'scan' | 'zap'
  | 'lookAround' | 'checkMeter' | 'stretch' | 'hop' | 'nod' | 'startle' | 'twirl';
type Action = Move | 'point' | null;
const MOVE_TIME: Record<Move, number> = {
  wave: 2.2, celebrate: 1.6, thumbsUp: 1.8, dance: 3.2, shrug: 1.8, tipHat: 2.0, scan: 3.0, zap: 1.6,
  lookAround: 2.8, checkMeter: 2.0, stretch: 2.2, hop: 0.9, nod: 0.9, startle: 0.9, twirl: 1.4,
};
/** What he does on his own while nobody needs him, with how often each comes up. */
const IDLE_MOVES: [Move, number][] = [['lookAround', 4], ['checkMeter', 2.5], ['hop', 2], ['stretch', 1.5], ['scan', 1.2], ['tipHat', 1.2], ['wave', 0.8], ['twirl', 0.8], ['zap', 0.7], ['dance', 0.5], ['thumbsUp', 0.5]];
const HAPPY: Action[] = ['celebrate', 'thumbsUp', 'dance', 'tipHat', 'zap'];
type Arm = { sh: THREE.Group; el: THREE.Group };
type Particle = { life: number; max: number; x: number; y: number; z: number; vx: number; vy: number; vz: number; r: number; g: number; b: number; spark: boolean };
type Patch = { ctx: CanvasRenderingContext2D; tex: THREE.CanvasTexture; w: number; h: number };
type Pose = Record<'aZ' | 'aX' | 'aEX' | 'aEZ' | 'bZ' | 'bX' | 'bEX' | 'bEZ' | 'hX' | 'hZ' | 'lean' | 'hover', number>;

export function webglAvailable(): boolean {
  try {
    const c = document.createElement('canvas');
    return !!(c.getContext('webgl2') || c.getContext('webgl'));
  } catch { return false; }
}

function rr(c: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  r = Math.min(r, w / 2, h / 2);
  c.beginPath(); c.moveTo(x + r, y); c.arcTo(x + w, y, x + w, y + h, r); c.arcTo(x + w, y + h, x, y + h, r);
  c.arcTo(x, y + h, x, y, r); c.arcTo(x, y, x + w, y, r); c.closePath();
}
const damp = (cur: number, tgt: number, k: number, dt: number) => cur + (tgt - cur) * (1 - Math.exp(-k * dt));

export interface BreezyOptions { logoUrl?: string; dist?: number; camY?: number; lookY?: number; reduceMotion?: boolean; /** Plays idle gestures on his own (default on). */ autoIdle?: boolean; /** Called when his state changes. */ onState?: (s: BreezyState) => void }

export class BreezyBot {
  private renderer: THREE.WebGLRenderer;
  private scene = new THREE.Scene();
  private camera: THREE.PerspectiveCamera;
  private bot = new THREE.Group();
  private body = new THREE.Group();
  private headPivot = new THREE.Group();
  private hat!: THREE.Group;
  private zapped = false;
  private armA: Arm; private armB: Arm;
  private lamp: THREE.PointLight;
  private brand!: { chest: Patch; back: Patch; hat: Patch };
  private shadow: THREE.Mesh; private shadowMat: THREE.MeshBasicMaterial;
  private glow: THREE.MeshBasicMaterial; private tape: THREE.MeshStandardMaterial;
  private fctx: CanvasRenderingContext2D; private faceTex: THREE.CanvasTexture;
  private mctx: CanvasRenderingContext2D; private meterTex: THREE.CanvasTexture;
  private pg: THREE.BufferGeometry; private parts: Particle[] = [];
  private disposables: { dispose(): void }[] = [];
  private ro: ResizeObserver; private io: IntersectionObserver;
  private raf = 0; private last = 0; private t = 0; private visible = true; private dead = false;
  private state: BreezyState = 'idle';
  private action: Action = null; private actionT = 0; private actionDur = 0;
  private pointDir: { x: number; y: number } | null = null;
  private look = { x: 0, y: 0 };
  lookTarget = { x: 0, y: 0 };
  /** Extra turn from dragging, in radians. It eases back to facing forward once let go. */
  turn = 0; turnVelocity = 0; dragging = false;
  private blink = 1; private blinkT = 0; private nextBlink = 2;
  private color = new THREE.Color(STATES.idle.color); private colorT = new THREE.Color(STATES.idle.color);
  private pose: Pose = { aZ: -0.18, aX: -0.12, aEX: -0.3, aEZ: 0, bZ: 0.18, bX: -0.12, bEX: -0.3, bEZ: 0, hX: 0, hZ: 0, lean: 0, hover: 0 };
  private reduce: boolean;
  private opts: BreezyOptions;
  /** 0..1 while flying across the screen, with the direction he's heading (-1 left, 1 right). */
  private fly = 0; private flyT = 0; private flyDir = 0;
  private autoIdle: boolean; private idleIn = 2.5;
  private wander = { x: 0, y: 0 }; private wanderIn = 1.5;
  /** Seconds since the cursor last moved his gaze; after a while his eyes wander on their own. */
  private sinceLook = 0;

  constructor(private canvas: HTMLCanvasElement, opts: BreezyOptions = {}) {
    this.opts = opts;
    this.reduce = !!opts.reduceMotion;
    this.autoIdle = opts.autoIdle ?? true;
    const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true, powerPreference: 'low-power' });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 0.92;
    this.renderer = renderer;
    this.camera = new THREE.PerspectiveCamera(28, 1, 0.1, 50);
    this.camera.position.set(0, opts.camY ?? 0.4, opts.dist ?? 6.2);
    this.camera.lookAt(0, opts.lookY ?? 0.3, 0);

    this.buildEnvironment();
    this.scene.add(new THREE.HemisphereLight(0xcfe0ff, 0x0a1530, 1.1));
    const key = new THREE.DirectionalLight(0xffffff, 5); key.position.set(-3, 5, 4); this.scene.add(key);
    const rim = new THREE.DirectionalLight(0x3ee6ff, 4.4); rim.position.set(4, 2, -3); this.scene.add(rim);
    const rim2 = new THREE.DirectionalLight(0x6b8dff, 2.5); rim2.position.set(-4, 1, -2); this.scene.add(rim2);

    const own = <T extends { dispose(): void }>(x: T) => { this.disposables.push(x); return x; };
    const M = {
      ceramic: own(new THREE.MeshPhysicalMaterial({ color: 0xf2f5fb, roughness: 0.32, clearcoat: 1, clearcoatRoughness: 0.12 })),
      vest: own(new THREE.MeshStandardMaterial({ color: 0x0f2a9e, roughness: 0.72, metalness: 0.05, envMapIntensity: 0.3 })),
      tape: own(new THREE.MeshStandardMaterial({ color: 0xd8e4f4, roughness: 0.25, metalness: 0.7, emissive: 0x3ee6ff, emissiveIntensity: 0.25 })),
      hat: own(new THREE.MeshPhysicalMaterial({ color: 0xffa800, roughness: 0.3, clearcoat: 1, clearcoatRoughness: 0.08, envMapIntensity: 0.45 })),
      dark: own(new THREE.MeshStandardMaterial({ color: 0x1f2533, roughness: 0.55, metalness: 0.4 })),
      glove: own(new THREE.MeshStandardMaterial({ color: 0x23272f, roughness: 0.75 })),
      cuff: own(new THREE.MeshStandardMaterial({ color: 0xffbd12, roughness: 0.5 })),
      copper: own(new THREE.MeshStandardMaterial({ color: 0xd07a3e, roughness: 0.28, metalness: 1 })),
      glow: own(new THREE.MeshBasicMaterial({ color: 0x3ee6ff, toneMapped: false })),
      leather: own(new THREE.MeshStandardMaterial({ color: 0x5a3a22, roughness: 0.8 })),
      meterCase: own(new THREE.MeshStandardMaterial({ color: 0xffbd12, roughness: 0.5 })),
    };
    this.glow = M.glow; this.tape = M.tape;
    const mesh = (g: THREE.BufferGeometry, m: THREE.Material) => new THREE.Mesh(own(g), m);

    // Face and meter screens are canvases redrawn each frame.
    const fc = document.createElement('canvas'); fc.width = 512; fc.height = 256;
    this.fctx = fc.getContext('2d')!;
    this.faceTex = own(new THREE.CanvasTexture(fc)); this.faceTex.colorSpace = THREE.SRGBColorSpace; this.faceTex.anisotropy = 4;
    const mc = document.createElement('canvas'); mc.width = 160; mc.height = 96;
    this.mctx = mc.getContext('2d')!;
    this.meterTex = own(new THREE.CanvasTexture(mc)); this.meterTex.colorSpace = THREE.SRGBColorSpace;

    const { bot, body, headPivot } = this;
    this.scene.add(bot); bot.add(body);

    // Torso in a hi-vis vest, lower ceramic shell
    body.add(mesh(new THREE.CapsuleGeometry(0.38, 0.5, 10, 32), M.vest));
    const lower = mesh(new THREE.SphereGeometry(0.392, 32, 16, 0, Math.PI * 2, Math.PI / 2, Math.PI / 2), M.ceramic); lower.position.y = -0.25; body.add(lower);
    const collar = mesh(new THREE.TorusGeometry(0.2, 0.05, 12, 32), M.ceramic); collar.rotation.x = Math.PI / 2; collar.position.y = 0.6; body.add(collar);
    const band = mesh(new THREE.TorusGeometry(0.384, 0.022, 10, 48), M.tape); band.rotation.x = Math.PI / 2; band.position.y = -0.1; body.add(band);
    // Name patch on the chest, company logo across the back (drawn in brandPatches below).
    const chest = this.patch(512, 150);
    const back = this.patch(512, 256);
    const chestM = mesh(new THREE.CylinderGeometry(0.387, 0.387, 0.15, 32, 1, true, -0.7, 1.4), own(new THREE.MeshStandardMaterial({ map: chest.tex, transparent: true, roughness: 0.6, emissive: 0xffffff, emissiveMap: chest.tex, emissiveIntensity: 0.12 })));
    chestM.position.y = 0.08; body.add(chestM);
    const backM = mesh(new THREE.CylinderGeometry(0.387, 0.387, 0.3, 32, 1, true, Math.PI - 0.9, 1.8), own(new THREE.MeshStandardMaterial({ map: back.tex, transparent: true, roughness: 0.55, metalness: 0.2 })));
    backM.position.y = 0.05; body.add(backM);
    // Tool belt with multimeter and wire spool
    const belt = mesh(new THREE.TorusGeometry(0.398, 0.04, 12, 48), M.leather); belt.rotation.x = Math.PI / 2; belt.position.y = -0.27; body.add(belt);
    const buckle = mesh(new THREE.BoxGeometry(0.11, 0.085, 0.03), M.copper); buckle.position.set(0, -0.27, 0.43); body.add(buckle);
    for (const s of [-1, 1]) {
      const p = mesh(new THREE.BoxGeometry(0.13, 0.17, 0.09), M.leather); p.position.set(s * 0.35, -0.36, 0.13); p.rotation.y = s * 1.1; body.add(p);
    }
    const meter = new THREE.Group(); meter.position.set(0.24, -0.38, 0.33); meter.rotation.y = 0.6; body.add(meter);
    meter.add(mesh(new THREE.BoxGeometry(0.15, 0.2, 0.05), M.meterCase));
    const ms = mesh(new THREE.PlaneGeometry(0.115, 0.07), own(new THREE.MeshBasicMaterial({ map: this.meterTex, toneMapped: false }))); ms.position.set(0, 0.04, 0.026); meter.add(ms);
    const dial = mesh(new THREE.CylinderGeometry(0.03, 0.03, 0.02, 20), M.dark); dial.rotation.x = Math.PI / 2; dial.position.set(0, -0.045, 0.03); meter.add(dial);
    const spool = new THREE.Group(); spool.position.set(-0.3, -0.38, 0.24); spool.rotation.set(0, -0.6, Math.PI / 2); body.add(spool);
    spool.add(mesh(new THREE.CylinderGeometry(0.07, 0.07, 0.1, 20), M.copper));
    for (const s of [-1, 1]) { const f = mesh(new THREE.CylinderGeometry(0.095, 0.095, 0.012, 24), M.dark); f.position.y = s * 0.055; spool.add(f); }

    // Hover ring
    const ring = mesh(new THREE.TorusGeometry(0.2, 0.028, 12, 48), M.glow); ring.rotation.x = Math.PI / 2; ring.position.y = -0.7; body.add(ring);
    const nozzle = mesh(new THREE.CylinderGeometry(0.17, 0.12, 0.08, 32), M.dark); nozzle.position.y = -0.66; body.add(nozzle);

    // Head with visor screen
    headPivot.position.y = 0.72; body.add(headPivot);
    headPivot.add(mesh(new THREE.CylinderGeometry(0.1, 0.12, 0.14, 20), M.dark));
    const head = new THREE.Group(); head.position.y = 0.4; head.scale.set(1.08, 0.94, 1); headPivot.add(head);
    head.add(mesh(new THREE.SphereGeometry(0.45, 48, 32), M.ceramic));
    const visorMat = own(new THREE.MeshPhysicalMaterial({ color: 0x101522, map: this.faceTex, emissiveMap: this.faceTex, emissive: 0xffffff, emissiveIntensity: 1.15, roughness: 0.12, metalness: 0.1, clearcoat: 1, clearcoatRoughness: 0.05 }));
    head.add(mesh(new THREE.SphereGeometry(0.456, 64, 32, Math.PI / 2 - 0.98, 1.96, Math.PI / 2 - 0.52, 1.0), visorMat));
    for (const s of [-1, 1]) {
      const ear = mesh(new THREE.CylinderGeometry(0.12, 0.12, 0.09, 28), M.dark); ear.rotation.z = Math.PI / 2; ear.position.x = s * 0.45; head.add(ear);
      const er = mesh(new THREE.TorusGeometry(0.085, 0.014, 8, 32), M.glow); er.rotation.y = Math.PI / 2; er.position.x = s * 0.497; head.add(er);
    }

    // Hard hat with headlamp
    const hat = new THREE.Group(); hat.position.y = 0.53; headPivot.add(hat); this.hat = hat;
    const dome = mesh(new THREE.SphereGeometry(0.53, 48, 24, 0, Math.PI * 2, 0, Math.PI / 2), M.hat); dome.scale.set(1.04, 0.92, 1.08); hat.add(dome);
    const brim = mesh(new THREE.CylinderGeometry(0.62, 0.64, 0.035, 48), M.hat); brim.scale.set(1, 1, 1.12); brim.position.set(0, 0, 0.07); hat.add(brim);
    const ridge = mesh(new THREE.TorusGeometry(0.5, 0.04, 12, 48, Math.PI * 0.62), M.hat); ridge.rotation.y = Math.PI / 2; ridge.scale.set(1.08, 0.94, 1); hat.add(ridge);
    const hatBadge = this.patch(512, 190);
    const decal = mesh(new THREE.SphereGeometry(0.534, 48, 12, Math.PI / 2 - 0.72, 1.44, 0.98, 0.52), own(new THREE.MeshStandardMaterial({ map: hatBadge.tex, transparent: true, roughness: 0.4, metalness: 0.1 })));
    dome.add(decal);
    const lampG = new THREE.Group(); lampG.position.set(0, 0.37, 0.39); lampG.rotation.x = -0.62; hat.add(lampG);
    const lampBody = mesh(new THREE.CylinderGeometry(0.07, 0.08, 0.09, 24), M.dark); lampBody.rotation.x = Math.PI / 2; lampG.add(lampBody);
    const lens = mesh(new THREE.CircleGeometry(0.056, 24), M.glow); lens.position.z = 0.047; lampG.add(lens);
    this.lamp = new THREE.PointLight(0x3ee6ff, 2, 3); this.lamp.position.z = 0.2; lampG.add(this.lamp);
    this.brand = { chest, back, hat: hatBadge };
    this.drawBrand(opts.logoUrl);

    // Arms
    const arm = (side: number): Arm => {
      const sh = new THREE.Group(); sh.position.set(side * 0.47, 0.32, 0); body.add(sh);
      sh.add(mesh(new THREE.SphereGeometry(0.12, 24, 16), M.vest));
      const up = mesh(new THREE.CapsuleGeometry(0.085, 0.2, 8, 16), M.ceramic); up.position.y = -0.2; sh.add(up);
      const el = new THREE.Group(); el.position.y = -0.37; sh.add(el);
      el.add(mesh(new THREE.SphereGeometry(0.08, 16, 12), M.dark));
      const fo = mesh(new THREE.CapsuleGeometry(0.08, 0.16, 8, 16), M.ceramic); fo.position.y = -0.15; el.add(fo);
      const cuff = mesh(new THREE.TorusGeometry(0.085, 0.025, 8, 24), M.cuff); cuff.rotation.x = Math.PI / 2; cuff.position.y = -0.27; el.add(cuff);
      const hand = mesh(new THREE.SphereGeometry(0.115, 24, 16), M.glove); hand.scale.set(1, 1.1, 0.85); hand.position.y = -0.37; el.add(hand);
      const thumb = mesh(new THREE.CapsuleGeometry(0.035, 0.06, 6, 10), M.glove); thumb.position.set(-side * 0.09, -0.34, 0.06); thumb.rotation.z = side * 0.6; el.add(thumb);
      return { sh, el };
    };
    this.armA = arm(-1); this.armB = arm(1);

    // Glow pool under the hover ring
    const sc = document.createElement('canvas'); sc.width = sc.height = 128; const sx = sc.getContext('2d')!;
    const gr = sx.createRadialGradient(64, 64, 0, 64, 64, 64);
    gr.addColorStop(0, 'rgba(62,230,255,.55)'); gr.addColorStop(0.35, 'rgba(62,230,255,.18)'); gr.addColorStop(1, 'rgba(62,230,255,0)');
    sx.fillStyle = gr; sx.fillRect(0, 0, 128, 128);
    this.shadowMat = own(new THREE.MeshBasicMaterial({ map: own(new THREE.CanvasTexture(sc)), transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, color: 0x3ee6ff }));
    this.shadow = mesh(new THREE.PlaneGeometry(1.6, 1.6), this.shadowMat); this.shadow.rotation.x = -Math.PI / 2; this.shadow.position.y = -1.08; bot.add(this.shadow);

    // Thruster motes and spark bursts
    const N = 90;
    this.pg = own(new THREE.BufferGeometry());
    this.pg.setAttribute('position', new THREE.BufferAttribute(new Float32Array(N * 3), 3));
    this.pg.setAttribute('color', new THREE.BufferAttribute(new Float32Array(N * 3), 3));
    const dc = document.createElement('canvas'); dc.width = dc.height = 32; const dx = dc.getContext('2d')!;
    const dg = dx.createRadialGradient(16, 16, 0, 16, 16, 16); dg.addColorStop(0, 'rgba(255,255,255,1)'); dg.addColorStop(1, 'rgba(255,255,255,0)');
    dx.fillStyle = dg; dx.fillRect(0, 0, 32, 32);
    const pts = new THREE.Points(this.pg, own(new THREE.PointsMaterial({ size: 0.07, map: own(new THREE.CanvasTexture(dc)), vertexColors: true, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, toneMapped: false })));
    bot.add(pts);
    for (let i = 0; i < N; i++) this.parts.push({ life: 0, max: 1, x: 0, y: -10, z: 0, vx: 0, vy: 0, vz: 0, r: 0, g: 0, b: 0, spark: false });

    this.ro = new ResizeObserver(() => this.resize()); this.ro.observe(canvas);
    this.io = new IntersectionObserver((e) => { this.visible = e[0]?.isIntersecting ?? true; }); this.io.observe(canvas);
    this.resize(); this.drawMeter();
    this.last = performance.now();
    const loop = (now: number) => {
      if (this.dead) return;
      const dt = Math.min((now - this.last) / 1000, 0.05); this.last = now;
      if (this.visible && !document.hidden) this.update(dt);
      this.raf = requestAnimationFrame(loop);
    };
    this.raf = requestAnimationFrame(loop);
  }

  private patch(w: number, h: number): Patch {
    const c = document.createElement('canvas'); c.width = w; c.height = h;
    const tex = new THREE.CanvasTexture(c); tex.colorSpace = THREE.SRGBColorSpace; tex.anisotropy = 4;
    this.disposables.push(tex);
    return { ctx: c.getContext('2d')!, tex, w, h };
  }

  /** Breeze branding: BREEZY name patch, logo badge on the hard hat, logo across the back of the vest. */
  private drawBrand(logoUrl?: string) {
    const { chest, back, hat } = this.brand;
    const font = '"Bricolage Grotesque", Inter, system-ui, sans-serif';
    const draw = (logo?: HTMLImageElement) => {
      let c = chest.ctx; c.clearRect(0, 0, chest.w, chest.h);
      c.fillStyle = '#0a1846'; rr(c, 12, 10, 488, 130, 30); c.fill();
      c.lineWidth = 6; c.strokeStyle = '#ffc83d'; rr(c, 12, 10, 488, 130, 30); c.stroke();
      c.fillStyle = '#ffc83d'; c.beginPath(); c.moveTo(74, 26); c.lineTo(42, 82); c.lineTo(64, 82); c.lineTo(52, 126); c.lineTo(92, 64); c.lineTo(70, 64); c.lineTo(84, 26); c.closePath(); c.fill();
      c.fillStyle = '#ffffff'; c.font = `800 100px ${font}`; c.textAlign = 'center'; c.textBaseline = 'middle';
      c.fillText('BREEZY', 286, 80, 380);
      chest.tex.needsUpdate = true;

      c = hat.ctx; c.clearRect(0, 0, hat.w, hat.h);
      c.fillStyle = '#0a1846'; rr(c, 40, 22, 432, 146, 34); c.fill();
      if (logo) {
        const s = Math.min(380 / logo.width, 120 / logo.height); const w = logo.width * s, h = logo.height * s;
        c.drawImage(logo, 256 - w / 2, 95 - h / 2, w, h);
      } else { c.fillStyle = '#ffffff'; c.font = `800 80px ${font}`; c.textAlign = 'center'; c.textBaseline = 'middle'; c.fillText('BREEZE', 256, 98); }
      hat.tex.needsUpdate = true;

      c = back.ctx; c.clearRect(0, 0, back.w, back.h);
      if (logo) {
        const s = Math.min(500 / logo.width, 170 / logo.height); const w = logo.width * s, h = logo.height * s;
        c.drawImage(logo, 256 - w / 2, 100 - h / 2, w, h);
      }
      c.fillStyle = '#ffc83d'; c.font = `800 46px ${font}`; c.textAlign = 'center'; c.textBaseline = 'middle';
      c.fillText('ELECTRIC', 256, logo ? 215 : 128);
      back.tex.needsUpdate = true;
    };
    let logo: HTMLImageElement | undefined;
    draw();
    document.fonts?.ready.then(() => { if (!this.dead) draw(logo); });
    if (logoUrl) { const img = new Image(); img.onload = () => { logo = img; if (!this.dead) draw(logo); }; img.src = logoUrl; }
  }

  private buildEnvironment() {
    // A small studio (sky gradient and three soft boxes) for reflections on the ceramic and the hat.
    const env = new THREE.Scene();
    const g = new THREE.SphereGeometry(10, 32, 16);
    const pos = g.attributes.position; const cols: number[] = []; const c = new THREE.Color();
    for (let i = 0; i < pos.count; i++) { const t = (pos.getY(i) / 10 + 1) / 2; c.setRGB(0.02 + 0.5 * t * t, 0.05 + 0.55 * t * t, 0.14 + 0.7 * t * t); cols.push(c.r, c.g, c.b); }
    g.setAttribute('color', new THREE.Float32BufferAttribute(cols, 3));
    env.add(new THREE.Mesh(g, new THREE.MeshBasicMaterial({ vertexColors: true, side: THREE.BackSide })));
    const panel = (w: number, h: number, x: number, y: number, z: number, col: string, k: number) => {
      const m = new THREE.Mesh(new THREE.PlaneGeometry(w, h), new THREE.MeshBasicMaterial({ color: new THREE.Color(col).multiplyScalar(k), side: THREE.DoubleSide }));
      m.position.set(x, y, z); m.lookAt(0, 0, 0); env.add(m);
    };
    panel(6, 4, -4, 5, 5, '#ffffff', 2.2); panel(4, 6, 6, 1, 2, '#3ee6ff', 1.4); panel(5, 2, 0, 3, -7, '#8fb0ff', 1.2);
    const pmrem = new THREE.PMREMGenerator(this.renderer);
    const rt = pmrem.fromScene(env, 0.04);
    this.scene.environment = rt.texture;
    this.disposables.push(rt, pmrem);
    env.traverse((o) => { if (o instanceof THREE.Mesh) { o.geometry.dispose(); (o.material as THREE.Material).dispose(); } });
  }

  private resize() {
    const r = this.canvas.getBoundingClientRect();
    const w = Math.max(1, r.width), h = Math.max(1, r.height);
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    const base = this.opts.dist ?? 6.2;
    this.camera.position.z = w / h < 0.75 ? base * (0.75 / (w / h)) * 0.85 : base;
    this.camera.updateProjectionMatrix();
  }

  setState(s: BreezyState) {
    if (s === this.state) return;
    this.state = s; this.colorT.set(STATES[s].color); this.drawMeter();
    this.opts.onState?.(s);
  }
  wave(dur = 2.2) { this.action = 'wave'; this.actionT = 0; this.actionDur = dur; }
  /** Play one of Breezy's moves. */
  perform(m: Move, dur?: number) {
    if (m === 'celebrate') { this.celebrate(); return; }
    this.action = m; this.actionT = 0; this.actionDur = dur ?? MOVE_TIME[m]; this.zapped = false;
    if (m === 'zap') this.colorT.set('#ffc83d');
    if (m === 'scan') this.colorT.set(STATES.think.color);
  }
  celebrate() {
    this.action = 'celebrate'; this.actionT = 0; this.actionDur = 1.6;
    this.colorT.set(STATES.happy.color); this.drawMeter('PASS'); this.burst();
  }
  /** Point toward a screen direction (x right, y up), relative to the character. */
  pointAt(dx: number, dy: number, hold = 5) {
    const l = Math.hypot(dx, dy) || 1;
    this.pointDir = { x: dx / l, y: dy / l }; this.action = 'point'; this.actionT = 0; this.actionDur = hold;
  }
  clearPoint() { if (this.action === 'point') this.action = null; this.pointDir = null; }
  /** Flying pose while the dock moves him across the screen. dir: -1 heading left, 1 right. */
  setFlying(on: boolean, dir = 0) { this.flyT = on ? 1 : 0; this.flyDir = dir; if (on && this.action === 'point') this.clearPoint(); }
  /** Turn his own idle gestures on or off (off while the bubble is open). */
  setAutoIdle(on: boolean) { this.autoIdle = on; if (on) this.idleIn = 2 + Math.random() * 3; }
  /** Glance toward a screen direction (x right, y up, about -1..1) without pointing. */
  glance(x: number, y: number) { this.lookTarget.x = Math.max(-1, Math.min(1, x)); this.lookTarget.y = Math.max(-1, Math.min(1, y)); this.sinceLook = 0; }
  get busy() { return !!this.action || this.flyT > 0; }

  private burst(at = { x: 0, y: 1.4, z: 0.1 }, count = 46, speed = 1) {
    let n = 0;
    for (const p of this.parts) {
      if (n >= count) break;
      if (p.life > 0 && p.spark) continue;
      const a = Math.random() * Math.PI * 2, e = Math.random() * 1.2 + 0.2, sp = (1.6 + Math.random() * 1.8) * speed;
      p.spark = true; p.life = p.max = 0.8 + Math.random() * 0.6; p.x = at.x; p.y = at.y; p.z = at.z;
      p.vx = Math.cos(a) * Math.cos(e) * sp; p.vy = Math.sin(e) * sp; p.vz = Math.sin(a) * Math.cos(e) * sp;
      const yel = Math.random() < 0.5; p.r = yel ? 1 : 0.25; p.g = yel ? 0.8 : 0.9; p.b = yel ? 0.25 : 1; n++;
    }
  }

  private drawMeter(txt?: string) {
    const c = this.mctx; const s = STATES[this.state];
    c.fillStyle = '#0a1a24'; c.fillRect(0, 0, 160, 96);
    c.fillStyle = s.color; c.shadowColor = s.color; c.shadowBlur = 10;
    c.font = '700 34px "JetBrains Mono", ui-monospace, monospace'; c.textAlign = 'center'; c.textBaseline = 'middle';
    c.fillText(txt || s.meter, 80, 52); c.shadowBlur = 0;
    this.meterTex.needsUpdate = true;
  }

  private drawFace() {
    const c = this.fctx, t = this.t;
    const expr: Expr = HAPPY.includes(this.action) || (this.action === 'wave' && this.state === 'idle') ? 'happy' : this.action === 'scan' ? 'listen' : this.action === 'shrug' ? 'think' : STATES[this.state].expr;
    const col = '#' + this.color.getHexString();
    const bg = c.createLinearGradient(0, 0, 0, 256); bg.addColorStop(0, '#0b1838'); bg.addColorStop(1, '#03070f');
    c.fillStyle = bg; c.fillRect(0, 0, 512, 256);
    c.fillStyle = 'rgba(126,170,255,.05)'; for (let y = 0; y < 256; y += 6) c.fillRect(0, y, 512, 2);
    const cx = 256 + this.look.x * 46, cy = 112 - this.look.y * 26;
    c.save(); c.shadowColor = col; c.shadowBlur = 28; c.fillStyle = col; c.strokeStyle = col; c.lineCap = 'round';
    const gap = 82, ew = 46, eh = 84;
    if (expr === 'idle' || expr === 'speak' || expr === 'listen') {
      const h = Math.max(8, eh * this.blink * (expr === 'listen' ? 1.08 : 1));
      const w = expr === 'listen' ? ew * 1.12 : ew;
      for (const s of [-1, 1]) { rr(c, cx + s * gap - w / 2, cy - h / 2, w, h, w / 2); c.fill(); }
      if (expr === 'speak') for (let i = 0; i < 9; i++) {
        const bh = 6 + Math.abs(Math.sin(t * 13 + i * 1.7) * Math.sin(t * 5.3 + i)) * 26;
        rr(c, cx - 72 + i * 18 - 4, 206 - bh / 2, 8, bh, 4); c.fill();
      }
      if (expr === 'listen') {
        c.lineWidth = 4; c.globalAlpha = 0.5 + 0.5 * Math.sin(t * 4);
        c.beginPath(); c.arc(cx, 206, 10 + (t * 30 % 26), 0, Math.PI * 2); c.stroke(); c.globalAlpha = 1;
      }
    } else if (expr === 'happy') {
      c.lineWidth = 17;
      for (const s of [-1, 1]) { c.beginPath(); c.arc(cx + s * gap, cy + 24, 34, Math.PI * 1.12, Math.PI * 1.88); c.stroke(); }
      c.lineWidth = 9; c.beginPath(); c.arc(cx, cy + 46, 34, Math.PI * 0.18, Math.PI * 0.82); c.stroke();
    } else if (expr === 'think') {
      const tx = cx + 14, ty = cy - 4;
      for (const s of [-1, 1]) { rr(c, tx + s * gap - 20, ty - 30, 40, 60, 20); c.fill(); }
      for (let j = 0; j < 3; j++) { c.globalAlpha = 0.3 + 0.7 * Math.max(0, Math.sin(t * 5 - j * 0.9)); c.beginPath(); c.arc(cx - 24 + j * 24, 200, 8, 0, Math.PI * 2); c.fill(); }
      c.globalAlpha = 1;
    } else if (expr === 'alert') {
      for (const s of [-1, 1]) { rr(c, cx + s * gap - 26, cy - 22, 52, 46 * Math.max(0.2, this.blink), 18); c.fill(); }
      c.lineWidth = 10;
      for (const s of [-1, 1]) { c.beginPath(); c.moveTo(cx + s * gap - 30, cy - 46 - s * 10); c.lineTo(cx + s * gap + 30, cy - 46 + s * 10); c.stroke(); }
      c.font = '700 54px Inter, sans-serif'; c.textAlign = 'center'; c.fillText('!', cx, 222);
    } else {
      c.lineWidth = 12;
      for (const s of [-1, 1]) { c.beginPath(); c.moveTo(cx + s * gap - 26, cy + 14); c.quadraticCurveTo(cx + s * gap, cy + 26, cx + s * gap + 26, cy + 14); c.stroke(); }
      c.font = '700 40px "JetBrains Mono", monospace'; c.globalAlpha = 0.5 + 0.5 * Math.sin(t * 2); c.fillText('z', 392, 70);
      c.font = '700 28px "JetBrains Mono", monospace'; c.fillText('z', 424, 40); c.globalAlpha = 1;
    }
    c.restore();
    this.faceTex.needsUpdate = true;
  }

  private update(dt: number) {
    this.t += dt; const t = this.t; const P = this.pose; const s = this.state;
    const mot = this.reduce ? 0.25 : 1;
    this.nextBlink -= dt;
    if (this.nextBlink < 0) { this.blinkT = 0.16; this.nextBlink = 2 + Math.random() * 3.5; }
    if (this.blinkT > 0) { this.blinkT -= dt; this.blink = Math.abs(Math.cos((1 - this.blinkT / 0.16) * Math.PI)) * 0.9 + 0.1; } else this.blink = 1;

    const T: Pose = { aZ: -0.18, aX: -0.12, aEX: -0.3, aEZ: 0, bZ: 0.18, bX: -0.12, bEX: -0.3, bEZ: 0, hX: 0, hZ: 0, lean: 0, hover: 0 };
    // Idle life: his own gestures every few seconds, and wandering eyes when the cursor is still.
    if (this.autoIdle && !this.action && this.flyT === 0 && !this.dragging && (s === 'idle' || s === 'alert')) {
      this.idleIn -= dt;
      if (this.idleIn < 0) {
        const pool = IDLE_MOVES.filter(([m]) => !(this.reduce && (m === 'twirl' || m === 'dance')));
        let r = Math.random() * pool.reduce((a, [, w]) => a + w, 0);
        const pick = pool.find(([, w]) => (r -= w) < 0)?.[0] ?? 'lookAround';
        this.perform(pick);
        this.idleIn = 4 + Math.random() * 5;
      }
    }
    this.sinceLook += dt; this.wanderIn -= dt;
    if (this.wanderIn < 0) { this.wanderIn = 0.8 + Math.random() * 2.2; this.wander = { x: (Math.random() - 0.5) * 1.1, y: (Math.random() - 0.4) * 0.6 }; }
    let lookT = this.sinceLook > 2.5 ? { ...this.wander } : { ...this.lookTarget };
    if (s === 'think') { T.bX = -1.25; T.bZ = 0.5; T.bEX = -1.9; T.hZ = 0.16; T.hX = -0.12; lookT = { x: 0.3, y: 0.2 }; }
    if (s === 'speak') { T.aZ = -0.35 + Math.sin(t * 2.4) * 0.12; T.aEX = -0.9 + Math.sin(t * 3.1) * 0.25; T.bZ = 0.3; T.bEX = -0.6 + Math.sin(t * 2.7 + 1) * 0.2; T.hZ = Math.sin(t * 1.7) * 0.05; }
    if (s === 'listen') { T.hZ = -0.18; T.lean = 0.08; T.bZ = 0.9; T.bX = -0.4; T.bEX = -2.0; }
    if (s === 'alert') { T.aZ = -0.55; T.bZ = 0.55; T.aEX = -0.6; T.bEX = -0.6; T.lean = -0.08; }
    if (s === 'sleep') { T.hX = 0.32; T.hover = -0.14; T.aZ = -0.06; T.bZ = 0.06; T.aEX = -0.1; T.bEX = -0.1; lookT = { x: 0, y: -0.3 }; }

    let act = this.action;
    if (act) {
      this.actionT += dt;
      if (this.actionT > this.actionDur) {
        if (act === 'celebrate' || act === 'zap' || act === 'scan') { this.colorT.set(STATES[s].color); this.drawMeter(); }
        this.action = act = null; this.pointDir = null;
      }
    }
    if (act === 'wave') { T.bZ = 2.55; T.bX = -0.2; T.bEX = 0; T.bEZ = Math.sin(this.actionT * 11) * 0.55; T.hZ = -0.1; lookT = { x: 0, y: 0.1 }; }
    const at = this.actionT;
    if (act === 'thumbsUp') { T.bX = -1.25; T.bZ = 0.3; T.bEX = -1.3; T.hZ = -0.1; T.hX = Math.sin(at * 9) * 0.08 * Math.min(1, at * 2); lookT = { x: 0.1, y: 0.1 }; }
    if (act === 'dance') { const w = at * 7.5; T.aZ = -1.25 - Math.sin(w) * 0.6; T.bZ = 1.25 - Math.sin(w) * 0.6; T.aEX = -0.9 + Math.sin(w) * 0.4; T.bEX = -0.9 - Math.sin(w) * 0.4; T.hZ = Math.sin(w) * 0.16; lookT = { x: Math.sin(w * 0.5) * 0.4, y: 0.1 }; }
    if (act === 'shrug') { const k = Math.sin(Math.min(1, at / 0.4) * Math.PI / 2); T.aZ = -0.75 * k; T.bZ = 0.75 * k; T.aEX = -1.4 * k; T.bEX = -1.4 * k; T.aEZ = -0.5 * k; T.bEZ = 0.5 * k; T.hZ = 0.2 * k; T.hover = 0.06 * k; }
    if (act === 'tipHat') { T.bX = -0.5; T.bZ = 2.2; T.bEX = -1.7; T.bEZ = 0.5; T.hZ = -0.12; T.hX = 0.12 * Math.sin(Math.min(1, at / this.actionDur) * Math.PI); }
    if (act === 'scan') { lookT = { x: Math.sin(at * 2.4) * 0.95, y: 0.15 }; T.aEX = -0.5; T.bEX = -0.5; }
    if (act === 'zap') {
      T.bX = -1.45; T.bZ = 0.35; T.bEX = -0.1; T.aZ = -0.4; T.lean = -0.06; lookT = { x: 0.3, y: 0 };
      if (!this.zapped && at > 0.35) { this.zapped = true; this.burst({ x: 0.5, y: 0.3, z: 0.75 }, 70, 1.1); }
    }
    if (act === 'lookAround') { const u = at / this.actionDur; lookT = { x: Math.sin(u * Math.PI * 2) * 0.9, y: 0.25 * Math.sin(u * Math.PI * 4) }; T.hZ = Math.sin(u * Math.PI * 2) * 0.12; T.bX = -0.6; T.bZ = 0.4; T.bEX = -2.2; }
    if (act === 'checkMeter') { lookT = { x: -0.1, y: -0.9 }; T.hX = 0.25; T.aZ = -0.25; T.aX = -0.7; T.aEX = -1.3; T.aEZ = Math.sin(at * 14) * 0.15 * Math.min(1, at); }
    if (act === 'stretch') { const k = Math.sin(Math.min(1, at / this.actionDur) * Math.PI); T.aZ = -2.9 * k - 0.18 * (1 - k); T.bZ = 2.9 * k + 0.18 * (1 - k); T.aEX = -0.3 * (1 - k); T.bEX = -0.3 * (1 - k); T.hX = -0.25 * k; T.hover = 0.06 * k; T.lean = -0.08 * k; }
    if (act === 'nod') { T.hX = Math.sin(at * 14) * 0.18 * (1 - at / this.actionDur); }
    if (act === 'startle') { const k = Math.max(0, 1 - at / this.actionDur); T.aZ = -1.0 * k; T.bZ = 1.0 * k; T.aEX = -1.5 * k; T.bEX = -1.5 * k; T.hover = 0.18 * k; T.hX = -0.2 * k; }
    if (act === 'celebrate') { T.aZ = -2.7; T.bZ = 2.7; T.aEX = 0; T.bEX = 0; T.aEZ = Math.sin(this.actionT * 14) * 0.3; T.bEZ = -Math.sin(this.actionT * 14) * 0.3; }
    if (act === 'point' && this.pointDir) {
      const d = this.pointDir; const th = Math.atan2(d.x, -d.y);
      if (d.x < 0) { T.aZ = th; T.aX = -0.35; T.aEX = -0.05; } else { T.bZ = th; T.bX = -0.35; T.bEX = -0.05; }
      lookT = { x: d.x, y: d.y }; T.hZ = -d.x * 0.08; T.lean = 0.04;
    }
    // Flying: lean into the direction of travel, arms swept back, jets on full.
    this.fly = damp(this.fly, this.flyT, 6, dt);
    if (this.fly > 0.02) {
      const f = this.fly;
      T.aZ = T.aZ * (1 - f) + -0.55 * f; T.bZ = T.bZ * (1 - f) + 0.55 * f; T.aX = T.aX * (1 - f) + 0.7 * f; T.bX = T.bX * (1 - f) + 0.7 * f;
      T.aEX = T.aEX * (1 - f) + -0.2 * f; T.bEX = T.bEX * (1 - f) + -0.2 * f; T.lean = T.lean * (1 - f) + 0.32 * f; T.hX = T.hX * (1 - f) + -0.2 * f;
      lookT = { x: this.flyDir * 0.8 * f + lookT.x * (1 - f), y: 0.1 };
    }
    (Object.keys(T) as (keyof Pose)[]).forEach((k) => { P[k] = damp(P[k], T[k], 9, dt); });
    this.look.x = damp(this.look.x, lookT.x, 7, dt); this.look.y = damp(this.look.y, lookT.y, 7, dt);

    this.armA.sh.rotation.set(P.aX, 0, P.aZ); this.armA.el.rotation.set(P.aEX, 0, P.aEZ);
    this.armB.sh.rotation.set(P.bX, 0, P.bZ); this.armB.el.rotation.set(P.bEX, 0, P.bEZ);
    this.headPivot.rotation.set(P.hX - this.look.y * 0.22, this.look.x * 0.45, P.hZ);

    const bob = Math.sin(t * (s === 'sleep' ? 1.2 : 2.1)) * (s === 'sleep' ? 0.04 : 0.08) * Math.max(mot, 0.6) + this.fly * 0.12;
    let jump = 0, spin = 0;
    if (act === 'dance') jump = Math.abs(Math.sin(this.actionT * 7.5)) * 0.12 * mot;
    if (act === 'celebrate') { const u = Math.min(1, this.actionT / 1.0); jump = Math.sin(u * Math.PI) * 0.45 * mot; spin = this.reduce ? 0 : (1 - Math.pow(1 - u, 3)) * Math.PI * 2; }
    if (act === 'hop') { const u = Math.min(1, this.actionT / this.actionDur); jump = Math.sin(u * Math.PI) * 0.32 * Math.max(mot, 0.5); }
    if (act === 'twirl') { const u = Math.min(1, this.actionT / this.actionDur); spin = (u < 0.5 ? 2 * u * u : 1 - Math.pow(-2 * u + 2, 2) / 2) * Math.PI * 2; jump = Math.sin(u * Math.PI) * 0.12; }
    this.bot.position.y = bob + jump + P.hover;
    this.body.rotation.x = P.lean + Math.sin(t * 1.3) * 0.015 * mot;
    if (!this.dragging) { this.turnVelocity *= Math.pow(0.04, dt); this.turn += this.turnVelocity * dt; this.turn = damp(this.turn, 0, act ? 4 : 0.9, dt); }
    this.body.rotation.y = spin + this.turn + Math.sin(t * 0.6) * 0.06 * mot + this.look.x * 0.18;
    this.body.rotation.z = Math.sin(t * 1.1) * 0.03 * Math.max(mot, 0.5) + (act === 'dance' ? Math.sin(this.actionT * 7.5) * 0.12 * mot : 0) - this.fly * this.flyDir * 0.38;
    // Breathing.
    this.body.scale.set(1 + Math.sin(t * 1.9) * 0.008, 1 + Math.sin(t * 1.9 + 1.4) * 0.014, 1);
    const tip = act === 'tipHat' ? Math.sin(Math.min(1, this.actionT / 1.4) * Math.PI) : 0;
    this.hat.position.y = damp(this.hat.position.y, 0.53 + tip * 0.08, 12, dt); this.hat.rotation.x = damp(this.hat.rotation.x, -tip * 0.35, 12, dt);

    this.color.lerp(this.colorT, 1 - Math.exp(-6 * dt));
    this.glow.color.copy(this.color); this.tape.emissive.copy(this.color); this.lamp.color.copy(this.color); this.shadowMat.color.copy(this.color);
    this.lamp.intensity = (s === 'sleep' ? 0.3 : act === 'scan' ? 5 : 2) * (s === 'think' ? 0.6 + 0.4 * Math.sin(t * 6) : 1);
    const sh = 1 / (1 + (this.bot.position.y + 0.05) * 1.6);
    this.shadow.scale.setScalar(0.8 + sh * 0.4); this.shadowMat.opacity = (s === 'sleep' ? 0.35 : 0.9) * sh;
    this.shadow.position.y = -1.08 - this.bot.position.y;

    const pa = this.pg.attributes.position.array as Float32Array, ca = this.pg.attributes.color.array as Float32Array;
    const emit = (s === 'sleep' ? 0 : this.reduce ? 0.5 : 1) * (1 + this.fly * 4) + (act === 'hop' || act === 'startle' ? 1.5 : 0);
    this.parts.forEach((p, i) => {
      if (p.life <= 0 && !p.spark && Math.random() < 0.06 * emit) {
        const a = Math.random() * Math.PI * 2; p.life = p.max = 0.5 + Math.random() * 0.5;
        p.x = Math.cos(a) * 0.16; p.z = Math.sin(a) * 0.16; p.y = -0.72; p.vx = p.x * 0.6; p.vz = p.z * 0.6; p.vy = (-0.6 - Math.random() * 0.4) * (1 + this.fly * 1.6); p.vx += this.fly * this.flyDir * -0.9;
        p.r = this.color.r; p.g = this.color.g; p.b = this.color.b;
      }
      if (p.life > 0) {
        p.life -= dt; p.x += p.vx * dt; p.y += p.vy * dt; p.z += p.vz * dt;
        if (p.spark) p.vy -= 3.2 * dt;
        const f = Math.max(0, p.life / p.max);
        pa[i * 3] = p.x; pa[i * 3 + 1] = p.y; pa[i * 3 + 2] = p.z;
        ca[i * 3] = p.r * f; ca[i * 3 + 1] = p.g * f; ca[i * 3 + 2] = p.b * f;
        if (p.life <= 0) p.spark = false;
      } else pa[i * 3 + 1] = -50;
    });
    this.pg.attributes.position.needsUpdate = true; this.pg.attributes.color.needsUpdate = true;

    this.drawFace();
    this.renderer.render(this.scene, this.camera);
  }

  dispose() {
    this.dead = true; cancelAnimationFrame(this.raf);
    this.ro.disconnect(); this.io.disconnect();
    this.disposables.forEach((d) => d.dispose());
    this.renderer.dispose();
  }
}
