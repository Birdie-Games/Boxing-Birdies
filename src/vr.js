import * as THREE from 'three';

// ---------------------------------------------------------------------------
// WebXR support (Meta Quest 3 and other headsets).
//
// The game keeps steering its normal camera; in VR a "dolly" carrying the
// headset follows that camera's position and heading. The world is shown at
// half scale so it feels like a diorama. Controller buttons and real punches
// are turned into the same key presses the game already understands, and the
// HTML HUD/menus (which a headset can't show) are redrawn onto floating panels.
// ---------------------------------------------------------------------------
const WORLD_SCALE = 2;   // diorama view: 1 m of real movement = 2 game units
export const FP_SCALE = 1.2; // first person: your eyes end up at a bird's head height
const EYE = 1.6;         // typical standing eye height in metres

// Controller layout (xr-standard gamepad): 0 trigger, 1 grip, 4 A/X, 5 B/Y
const MAP = {
  left: { 0: 'KeyJ', 1: 'ShiftLeft', 4: 'KeyQ', 5: 'KeyC' },
  right: { 0: 'KeyK', 1: 'KeyL', 4: 'Space', 5: 'KeyE' },
};
const KEY_LABEL = { KeyJ: 'LT', KeyK: 'RT', KeyL: 'R GRIP', Space: 'A', ShiftLeft: 'L GRIP', KeyQ: 'X', KeyE: 'B', KeyC: 'Y' };

export class VR {
  constructor({ renderer, scene, camera, input, ui }) {
    this.renderer = renderer; this.scene = scene; this.gameCam = camera; this.input = input; this.ui = ui;
    this.supported = false;
    this.dolly = new THREE.Group();
    this.dolly.scale.setScalar(WORLD_SCALE);
    this.cam = new THREE.PerspectiveCamera(70, 1, 0.05, 700);
    this.dolly.add(this.cam);
    this.scale = WORLD_SCALE;
    this.anchor = new THREE.Vector2();
    // Panels live on a rig that lazily follows where you look.
    this.panelRig = new THREE.Group();
    this.dolly.add(this.panelRig);
    // Red flash around your head when you take a punch
    this.flash = new THREE.Mesh(new THREE.SphereGeometry(0.3, 16, 12), new THREE.MeshBasicMaterial({ color: 0xff0000, transparent: true, opacity: 0, side: THREE.BackSide, depthTest: false, toneMapped: false }));
    this.flash.renderOrder = 1000;
    this.cam.add(this.flash);
    this.dolly.visible = false;
    scene.add(this.dolly);
    this.yaw = 0;
    this.held = new Set();
    this.hands = [];
    this.menuPage = 0;
    this.drawT = 0;
    this.stickLatch = { x: 0, y: 0 };
    this.buildPanels();
    this.buildControllers();
    if (navigator.xr && navigator.xr.isSessionSupported) {
      navigator.xr.isSessionSupported('immersive-vr').then((ok) => { this.supported = ok; this.onSupported && this.onSupported(ok); }).catch(() => {});
    }
  }

  get active() { return this.renderer.xr.isPresenting; }

  async enter() {
    if (!navigator.xr) throw new Error('This browser has no WebXR.');
    const session = await navigator.xr.requestSession('immersive-vr', { optionalFeatures: ['local-floor', 'bounded-floor', 'hand-tracking'] });
    this.renderer.xr.setReferenceSpaceType('local-floor');
    this.renderer.xr.setFramebufferScaleFactor(0.9);
    await this.renderer.xr.setSession(session);
    this.renderer.xr.setFoveation(1);
    this.dolly.visible = true;
    this.placed = false;
    session.addEventListener('end', () => { this.dolly.visible = false; this.releaseAll(); this.onEnd && this.onEnd(); });
    this.onStart && this.onStart();
  }

  exit() { const s = this.renderer.xr.getSession(); if (s) s.end(); }

  // ---------- controllers ----------
  buildControllers() {
    const xr = this.renderer.xr;
    const gloveMat = new THREE.MeshPhysicalMaterial({ color: 0xc0141c, roughness: 0.35, clearcoat: 0.6 });
    this.gloveMat = gloveMat;
    for (let i = 0; i < 2; i++) {
      const ray = xr.getController(i);
      const grip = xr.getControllerGrip(i);
      const hand = { ray, grip, handedness: null, gamepad: null, prev: new THREE.Vector3(), vel: new THREE.Vector3(), cd: 0, seen: false };
      ray.addEventListener('connected', (e) => { hand.handedness = e.data.handedness; hand.gamepad = e.data.gamepad; hand.isHand = !!e.data.hand; hand.seen = false; });
      ray.addEventListener('disconnected', () => { hand.gamepad = null; hand.handedness = null; hand.pinch = false; });
      // 'select' is a trigger pull on controllers and a pinch with bare hands: it clicks menus.
      ray.addEventListener('selectstart', () => { if (this.menu.mesh.visible) this.clickMenu(hand); else hand.pinch = true; });
      ray.addEventListener('selectend', () => { hand.pinch = false; });
      // a little boxing glove in each hand
      const glove = new THREE.Mesh(new THREE.SphereGeometry(0.075, 18, 14), gloveMat);
      glove.scale.set(1, 0.9, 1.3); glove.position.z = -0.02;
      const cuff = new THREE.Mesh(new THREE.CylinderGeometry(0.06, 0.065, 0.07, 16), new THREE.MeshStandardMaterial({ color: 0xf5f5f5 }));
      cuff.rotation.x = Math.PI / 2; cuff.position.z = 0.08; glove.add(cuff);
      hand.glove = glove;
      grip.add(glove);
      // pointer laser for the menus
      const laser = new THREE.Line(new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(0, 0, 0), new THREE.Vector3(0, 0, -1.5)]),
        new THREE.LineBasicMaterial({ color: 0xffd23f, transparent: true, opacity: 0.8 }));
      laser.visible = false;
      ray.add(laser);
      hand.laser = laser;
      // a ring where the laser touches the menu: white on the panel, green and bigger on a button
      const dotMat = new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.95, depthTest: false, side: THREE.DoubleSide });
      const dot = new THREE.Mesh(new THREE.RingGeometry(0.03, 0.048, 40), dotMat);
      const edgeMat = new THREE.MeshBasicMaterial({ color: 0x141020, transparent: true, opacity: 0.9, depthTest: false, side: THREE.DoubleSide });
      const edge = new THREE.Mesh(new THREE.RingGeometry(0.024, 0.055, 40), edgeMat); // dark outline so it shows on any colour
      const centre = new THREE.Mesh(new THREE.CircleGeometry(0.009, 20), dotMat);
      edge.position.z = -0.001; dot.add(edge, centre);
      edge.renderOrder = 1000; centre.renderOrder = 1002; dot.renderOrder = 1001; dot.visible = false;
      hand.dot = dot;
      this.dolly.add(ray, grip);
      this.hands.push(hand);
    }
    this.raycaster = new THREE.Raycaster();
  }

  press(code) {
    if (!this.input.down.has(code)) this.input.pressed.add(code);
    this.input.down.add(code);
    this.held.add(code);
  }
  release(code) { if (this.held.delete(code)) this.input.down.delete(code); }
  releaseAll() { for (const c of [...this.held]) this.release(c); this.input.joy.x = this.input.joy.y = 0; }

  pulse(strength = 0.6, ms = 60, which = 'both') {
    for (const h of this.hands) {
      if (!h.gamepad || (which !== 'both' && h.handedness !== which)) continue;
      const act = h.gamepad.hapticActuators && h.gamepad.hapticActuators[0];
      if (act && act.pulse) act.pulse(strength, ms).catch(() => {});
    }
  }

  // Read controllers and feed the game's input. Call at the start of each frame.
  get usingHands() { return this.hands.some((h) => h.handedness && h.isHand); }

  pollInput(dt, { mode, menuOpen, onSnapTurn, hasPrompt = false }) {
    this.input.joy.x = 0; this.input.joy.y = 0;
    const fwd = new THREE.Vector3(0, 0, -1).applyQuaternion(this.cam.quaternion); fwd.y = 0; fwd.normalize();
    for (const h of this.hands) {
      if (!h.handedness || h.handedness === 'none') continue;
      const side = h.handedness;
      const gp = h.isHand ? null : h.gamepad; // Quest hands report a gamepad too, but it only has the pinch
      h.laser.visible = menuOpen;
      // Track hand speed (controllers and bare hands) for real punches.
      const p = h.grip.position;
      if (h.seen && dt > 0) h.vel.lerp(p.clone().sub(h.prev).divideScalar(dt), 0.5);
      h.prev.copy(p); h.seen = true;
      if (!gp) {
        // Bare hands (no sticks or buttons): pinch left hand to walk forward, pinch right hand to use/talk (or jump).
        if (!menuOpen) {
          if (side === 'left' && h.pinch) this.input.joy.y = 1;
          if (side === 'right' && h.pinch && !h.pinchUsed) { h.pinchUsed = true; this.input.pressed.add(hasPrompt ? 'KeyE' : 'Space'); }
        }
        if (!h.pinch) h.pinchUsed = false;
      }
      this.handPunch(h, side, dt, fwd, mode, menuOpen);
      if (!gp) continue;
      const ax = gp.axes.length >= 4 ? [gp.axes[2], gp.axes[3]] : [gp.axes[0] || 0, gp.axes[1] || 0];
      const dead = (v) => (Math.abs(v) < 0.15 ? 0 : v);
      if (side === 'left') { this.input.joy.x = dead(ax[0]); this.input.joy.y = -dead(ax[1]); }
      if (side === 'right') {
        // snap turn (world) / page through long menus
        const x = ax[0], y = ax[1];
        if (Math.abs(x) > 0.7 && !this.stickLatch.x) { this.stickLatch.x = 1; if (!menuOpen) onSnapTurn(x > 0 ? -1 : 1); }
        if (Math.abs(x) < 0.3) this.stickLatch.x = 0;
        if (Math.abs(y) > 0.7 && !this.stickLatch.y) { this.stickLatch.y = 1; if (menuOpen) this.menuPage += y > 0 ? 1 : -1; }
        if (Math.abs(y) < 0.3) this.stickLatch.y = 0;
      }
      for (const [idx, code] of Object.entries(MAP[side])) {
        const b = gp.buttons[idx];
        const on = !!(b && b.pressed);
        const key = side + idx;
        // With a menu up, the triggers point-and-click instead of punching.
        if (menuOpen && idx === '0') { h[key] = on; continue; } // menu clicks come from the 'selectstart' event
        if (on && !h[key]) this.press(code);
        if (!on && h[key]) this.release(code);
        h[key] = on;
      }
    }
  }

  // Real punches: a fast forward swing jabs (left) or hooks (right); a fast upward swing is an uppercut.
  handPunch(h, side, dt, fwd, mode, menuOpen) {
    h.cd -= dt;
    if (menuOpen || this.contactPunches || !(mode === 'fight' || mode === 'training') || h.cd > 0) return;
    const forward = h.vel.dot(fwd), up = h.vel.y, speed = h.vel.length();
    let code = null;
    if (speed > 2.0 && up > 1.7 && up > forward) code = 'KeyL';
    else if (speed > 2.0 && forward > 1.5) code = side === 'left' ? 'KeyJ' : 'KeyK';
    if (code) { h.cd = 0.35; this.input.pressed.add(code); }
  }

  // Move the headset rig to wherever the game put its camera.
  place(dt, { snapYaw = false } = {}) {
    const cam = this.gameCam;
    const dir = new THREE.Vector3(0, 0, -1).applyQuaternion(cam.quaternion);
    const yaw = Math.atan2(-dir.x, -dir.z);
    const target = cam.position.clone().add(new THREE.Vector3(0, -EYE * this.scale, 0));
    if (!this.placed || snapYaw) { this.dolly.position.copy(target); this.yaw = yaw; this.placed = true; }
    else {
      this.dolly.position.lerp(target, 1 - Math.exp(-6 * dt));
      const d = Math.atan2(Math.sin(yaw - this.yaw), Math.cos(yaw - this.yaw));
      this.yaw += d * (1 - Math.exp(-4 * dt));
    }
    this.dolly.rotation.set(0, this.yaw, 0);
  }

  render() { this.renderer.render(this.scene, this.cam); }

  setScale(s) { if (this.scale !== s) { this.scale = s; this.dolly.scale.setScalar(s); this.placed = false; } }

  // Which way you're looking, relative to the rig.
  headYaw() {
    const f = new THREE.Vector3(0, 0, -1).applyQuaternion(this.cam.quaternion);
    return Math.atan2(-f.x, -f.z);
  }

  // Remember where you're standing in your room, so first person starts with your head on the bird.
  recenter() { this.anchor.set(this.cam.position.x, this.cam.position.z); this.recentered = true; }

  // First person: put your head at eyeY above pos, facing yaw. The caller hides the bird you play.
  placeFP(pos, yaw, eyeY) {
    if (!this.recentered) this.recenter();
    const s = this.scale, c = Math.cos(yaw), sn = Math.sin(yaw);
    const ax = this.anchor.x * s, az = this.anchor.y * s;
    // rotate the room anchor by yaw and subtract it, so that spot in your room sits on pos
    this.dolly.position.set(pos.x - (ax * c + az * sn), eyeY - this.cam.position.y * s, pos.z - (-ax * sn + az * c));
    this.yaw = yaw; this.placed = true;
    this.dolly.rotation.set(0, yaw, 0);
  }

  hitFlash(v = 0.45) { this.flashT = v; }

  // Glove world position and hand speed (m/s, rig space).
  handState(h) {
    const p = new THREE.Vector3(); h.glove.getWorldPosition(p);
    return { pos: p, speed: h.vel.length() };
  }

  classifyPunch(h) {
    const fwd = new THREE.Vector3(0, 0, -1).applyQuaternion(this.cam.quaternion); fwd.y = 0; fwd.normalize();
    const v = h.vel, forward = v.dot(fwd), up = v.y;
    const side = Math.abs(v.x * fwd.z - v.z * fwd.x);
    if (up > 1.2 && up > forward) return 'upper';
    if (side > forward * 0.9) return 'hook';
    return 'jab';
  }

  // Both gloves up near your face = guard.
  guardUp() {
    let n = 0;
    for (const h of this.hands) {
      if (!h.handedness) continue;
      const d = h.grip.position.clone().sub(this.cam.position);
      if (d.length() < 0.32 && d.y > -0.25) n++;
    }
    return n >= 2;
  }

  // A quick sideways head movement = slip.
  headSlip(dt) {
    const p = this.cam.position;
    if (this.lastHead && dt > 0) {
      const v = Math.hypot(p.x - this.lastHead.x, p.z - this.lastHead.z) / dt;
      this.headV = v * 0.4 + (this.headV || 0) * 0.6;
    }
    this.lastHead = p.clone();
    return (this.headV || 0) > 1.1;
  }

  // ---------- floating panels ----------
  buildPanels() {
    const mk = (w, h, pw, ph) => {
      const canvas = document.createElement('canvas'); canvas.width = w; canvas.height = h;
      const tex = new THREE.CanvasTexture(canvas); tex.colorSpace = THREE.SRGBColorSpace;
      const mesh = new THREE.Mesh(new THREE.PlaneGeometry(pw, ph), new THREE.MeshBasicMaterial({ map: tex, transparent: true, depthTest: false, depthWrite: false, toneMapped: false }));
      mesh.renderOrder = 999;
      this.panelRig.add(mesh);
      return { canvas, ctx: canvas.getContext('2d'), tex, mesh };
    };
    // Sizes in metres as you see them: big enough to read without squinting.
    this.hud = mk(1024, 512, 1.3, 0.65);
    this.hud.mesh.position.set(0, -0.52, -0.9); this.hud.mesh.rotation.x = -0.5;
    this.menu = mk(1024, 1024, 1.3, 1.3);
    this.menu.mesh.position.set(0, 0.0, -1.2);
    this.menu.mesh.visible = false;
    this.rows = [];
  }

  // Build the menu panel from whatever HTML menu is open.
  menuSource(mode) {
    const ui = this.ui;
    if (ui.modalOpen) {
      const panel = document.querySelector('#modal .panel');
      const body = document.getElementById('modalBody').cloneNode(true);
      body.querySelectorAll('button, .bird-cards, .diff, ul').forEach((n) => n.remove());
      return { title: ui.el.mTitle.textContent, text: body.innerText, buttons: [...panel.querySelectorAll('button')].filter((b) => b.id !== 'vrSet') };
    }
    if (mode === 'title') {
      const m = document.getElementById('titleMenu');
      const bio = m.querySelector('.bird-bio'), dd = m.querySelector('.diff-desc');
      return { title: 'BOXING BIRDIES', text: `${bio ? bio.innerText : ''}\n${dd ? dd.innerText : ''}`, buttons: [...m.querySelectorAll('button')].filter((b) => b.id !== 'vrBtn') };
    }
    return null;
  }

  label(btn) {
    const row = btn.closest('.shop-item');
    if (row) {
      const name = row.querySelector('b'), small = row.querySelector('small');
      return `${name ? name.textContent : ''}${small ? ' (' + small.textContent + ')' : ''}  ·  ${btn.textContent}`;
    }
    return btn.innerText.replace(/\s+/g, ' ').trim();
  }

  drawMenu(src) {
    const { ctx, canvas, tex } = this.menu;
    const W = canvas.width, H = canvas.height;
    ctx.clearRect(0, 0, W, H);
    ctx.fillStyle = 'rgba(22,16,36,0.94)'; roundRect(ctx, 8, 8, W - 16, H - 16, 36); ctx.fill();
    ctx.strokeStyle = '#ffb703'; ctx.lineWidth = 6; ctx.stroke();
    ctx.fillStyle = '#ffb703'; ctx.font = '54px Bungee, sans-serif'; ctx.textAlign = 'left'; ctx.textBaseline = 'top';
    ctx.fillText(fit(ctx, src.title, W - 100), 50, 40);
    ctx.fillStyle = '#fff8ec'; ctx.font = '600 30px Nunito, sans-serif';
    const lines = wrap(ctx, src.text.replace(/\n\s*\n/g, '\n'), W - 100).slice(0, 7);
    lines.forEach((l, i) => ctx.fillText(l, 50, 120 + i * 38));
    const top = 140 + Math.max(1, lines.length) * 38;
    const rowH = 66, per = Math.max(1, Math.floor((H - top - 70) / rowH));
    const pages = Math.max(1, Math.ceil(src.buttons.length / per));
    this.menuPage = Math.max(0, Math.min(pages - 1, this.menuPage));
    const pageButtons = src.buttons.slice(this.menuPage * per, this.menuPage * per + per);
    this.rows = pageButtons.map((btn, i) => ({ btn, x: 50, y: top + i * rowH, w: W - 100, h: rowH - 10 }));
    for (const r of this.rows) {
      const hover = r === this.hoverRow, dis = r.btn.disabled, sel = r.btn.classList.contains('sel');
      ctx.fillStyle = dis ? 'rgba(255,255,255,0.06)' : hover ? '#ffd23f' : sel ? '#ffb703' : r.btn.classList.contains('secondary') ? '#3b3450' : 'rgba(255,183,3,0.85)';
      roundRect(ctx, r.x, r.y, r.w, r.h, 16); ctx.fill();
      ctx.fillStyle = dis ? '#8a8298' : (hover || sel || !r.btn.classList.contains('secondary')) ? '#2a1600' : '#fff8ec';
      ctx.font = '800 30px Nunito, sans-serif'; ctx.textBaseline = 'middle';
      ctx.fillText(fit(ctx, this.label(r.btn), r.w - 40), r.x + 22, r.y + r.h / 2);
      ctx.textBaseline = 'top';
    }
    ctx.fillStyle = '#d8cdb8'; ctx.font = '600 24px Nunito, sans-serif';
    ctx.fillText(`Point and pull the trigger (or pinch) to choose${pages > 1 ? `  ·  page ${this.menuPage + 1}/${pages} (right stick up/down)` : ''}`, 50, H - 56);
    tex.needsUpdate = true;
  }

  hoverAndRows() {
    this.hoverRow = null;
    for (const h of this.hands) if (h.dot) h.dot.visible = false;
    if (!this.menu.mesh.visible) return;
    for (const h of this.hands) {
      if (!h.handedness) continue;
      const m = h.ray.matrixWorld;
      this.raycaster.ray.origin.setFromMatrixPosition(m);
      this.raycaster.ray.direction.set(0, 0, -1).transformDirection(m);
      const hit = this.raycaster.intersectObject(this.menu.mesh, false)[0];
      if (hit && hit.uv) {
        const x = hit.uv.x * this.menu.canvas.width, y = (1 - hit.uv.y) * this.menu.canvas.height;
        const row = this.rows.find((r) => x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h);
        if (row) { this.hoverRow = row; h.hover = row; } else h.hover = null;
        h.laser.scale.z = hit.distance / this.scale / 1.5;
        if (h.dot.parent !== this.menu.mesh) this.menu.mesh.add(h.dot);
        const gp2 = this.menu.mesh.geometry.parameters;
        h.dot.position.set((hit.uv.x - 0.5) * gp2.width, (hit.uv.y - 0.5) * gp2.height, 0.004);
        h.dot.visible = true;
        h.dot.scale.setScalar(row ? 1.35 : 1);
        h.dot.material.color.set(row && !row.btn.disabled ? 0x3fe07a : 0xffffff);
      } else { h.hover = null; h.laser.scale.z = 1; h.dot.visible = false; }
    }
  }

  clickMenu(h) {
    const row = h.hover;
    if (row && !row.btn.disabled) { row.btn.click(); this.pulse(0.3, 30, h.handedness); this.drawT = 0; }
  }

  drawHud(G, world) {
    const { ctx, canvas, tex } = this.hud;
    const W = canvas.width, H = canvas.height;
    ctx.clearRect(0, 0, W, H);
    const text = (t, x, y, size = 30, color = '#fff8ec', font = 'Nunito', weight = '800', align = 'left') => {
      ctx.font = `${weight} ${size}px ${font}, sans-serif`; ctx.fillStyle = color; ctx.textAlign = align; ctx.textBaseline = 'top';
      ctx.lineWidth = 6; ctx.strokeStyle = 'rgba(0,0,0,0.75)'; ctx.strokeText(t, x, y); ctx.fillText(t, x, y);
    };
    const bar = (x, y, w, h, v, c) => { ctx.fillStyle = 'rgba(255,255,255,0.15)'; roundRect(ctx, x, y, w, h, h / 2); ctx.fill(); ctx.fillStyle = c; roundRect(ctx, x, y, Math.max(h, w * Math.max(0, Math.min(1, v))), h, h / 2); ctx.fill(); };
    const c = G.career;
    if (G.fight) {
      const f = G.fight;
      text(f.p.name, 30, 20, 30, '#fff8ec', 'Bungee', '400');
      bar(30, 64, 400, 24, f.p.hp / f.p.maxHp, '#4ade80'); bar(30, 94, 400, 12, f.p.st / f.p.maxSt, '#facc15');
      if (f.playerSuper) { bar(30, 112, 400, 12, f.p.meter / 100, f.p.meter >= 100 ? '#fff7c2' : '#ca8a04'); if (f.p.meter >= 100) text('X: ' + f.playerSuper.name, 30, 130, 24, '#fde047'); }
      text(f.o.name, W - 30, 20, 30, '#fff8ec', 'Bungee', '400', 'right');
      bar(W - 430, 64, 400, 24, f.o.hp / f.o.maxHp, '#4ade80'); bar(W - 430, 94, 400, 12, f.o.st / f.o.maxSt, '#facc15');
      const t = Math.max(0, Math.ceil(f.timeLeft));
      text(`R${f.round}/${f.rounds}  ${Math.floor(t / 60)}:${String(t % 60).padStart(2, '0')}`, W / 2, 30, 40, '#ffb703', 'Bungee', '400', 'center');
      if (f.state === 'kd' && f.kdVictim === f.p) text('MASH THE TRIGGERS TO GET UP!', W / 2, 170, 36, '#fca5a5', 'Bungee', '400', 'center');
      text('Punch for real! Gloves up to block, slip your head to dodge · triggers jab/hook · X super', W / 2, H - 50, 24, '#d8cdb8', 'Nunito', '700', 'center');
    } else if (c && G.mode !== 'title') {
      text(`${c.name}  ·  ${c.rankLabel}  ·  Day ${c.day} ${c.timeLabel}  ·  $${Math.floor(c.money)}`, 30, 20, 30);
      bar(30, 64, 300, 16, c.energy / 100, '#38bdf8'); text('energy', 340, 58, 22, '#d8cdb8');
      if (G.player && !G.player.onGround) { bar(470, 64, 220, 16, G.player.flight / 100, '#d8b4fe'); text('wings', 700, 58, 22, '#d8cdb8'); }
      const g = document.getElementById('hudGoal');
      if (g && g.textContent) text(g.textContent, 30, 96, 24, '#bbf7d0', 'Nunito', '700');
    }
    if (G.training) {
      const tr = G.training, y = 180, x0 = 120, pps = 300;
      ctx.fillStyle = 'rgba(22,16,36,0.85)'; roundRect(ctx, 40, y, W - 80, 110, 20); ctx.fill();
      ctx.strokeStyle = '#ffb703'; ctx.lineWidth = 5; roundRect(ctx, x0 - 45, y + 10, 90, 90, 16); ctx.stroke();
      for (const n of tr.notes) {
        if (n.judged && n.judged !== 'miss') continue;
        const x = x0 + (n.t - tr.t) * pps;
        if (x < 40 || x > W - 60) continue;
        ctx.fillStyle = n.judged === 'miss' ? 'rgba(150,150,150,0.4)' : '#fde68a';
        roundRect(ctx, x - 40, y + 15, 80, 80, 14); ctx.fill();
        text(KEY_LABEL[n.key] || n.key, x, y + 40, 24, '#2a1600', 'Bungee', '400', 'center');
      }
    }
    // prompt, speech, latest toast and big announcements from the HTML HUD
    const prompt = document.getElementById('prompt');
    if (prompt && !prompt.classList.contains('hidden') && !G.fight) {
      text(prompt.innerText.replace(/^E —/, 'B —').replace(/\bF horn\b/, 'horn (not on controller)'), W / 2, 300, 32, '#ffd23f', 'Nunito', '900', 'center');
    }
    const sp = document.getElementById('speech');
    if (sp && !sp.classList.contains('hidden')) text(fit(ctx, sp.innerText, W - 80), W / 2, 350, 26, '#fff8ec', 'Nunito', '800', 'center');
    const toasts = document.getElementById('toasts');
    if (toasts && toasts.lastChild) text(fit(ctx, toasts.lastChild.textContent, W - 80), W / 2, 400, 26, '#4ade80', 'Nunito', '800', 'center');
    const an = document.getElementById('announce');
    if (an && an.classList.contains('show')) text(an.textContent, W / 2, 210, 70, an.classList.contains('red') ? '#ff4d4d' : '#ffb703', 'Bungee', '400', 'center');
    if (!G.fight && G.mode !== 'title') text(this.usingHands ? 'Hands: pinch left to walk · pinch right to use · pinch to click menus' : 'Y menu · B use · A jump/fly · L grip run · right stick turn', W / 2, H - 50, 22, '#d8cdb8', 'Nunito', '700', 'center');
    tex.needsUpdate = true;
  }

  // Redraw panels (about 10 times a second) and handle pointing.
  updatePanels(dt, G, world) {
    // Panels follow your head's position at once and its direction lazily (snapping when a menu opens).
    const hy = this.headYaw();
    const opening = !!this.menuSource(G.mode) && !this.menu.mesh.visible;
    this.panelRig.position.copy(this.cam.position);
    const d = Math.atan2(Math.sin(hy - this.panelRig.rotation.y), Math.cos(hy - this.panelRig.rotation.y));
    this.panelRig.rotation.y += opening ? d : d * (1 - Math.exp(-2.5 * dt));
    if (this.flashT > 0) { this.flashT -= dt; this.flash.material.opacity = Math.max(0, this.flashT) * 0.9; } else this.flash.material.opacity = 0;
    const src = this.menuSource(G.mode);
    this.menu.mesh.visible = !!src;
    this.hud.mesh.visible = G.mode !== 'title' || !src;
    this.hoverAndRows();
    this.drawT -= dt;
    const hoverChanged = this.hoverRow !== this.lastHover;
    if (this.drawT <= 0 || hoverChanged) {
      this.drawT = 0.1; this.lastHover = this.hoverRow;
      if (src) this.drawMenu(src); else this.menuPage = 0;
      this.drawHud(G, world);
    }
  }
}

function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath(); ctx.moveTo(x + r, y); ctx.arcTo(x + w, y, x + w, y + h, r); ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r); ctx.arcTo(x, y, x + w, y, r); ctx.closePath();
}
function wrap(ctx, text, maxW) {
  const out = [];
  for (const para of text.split('\n')) {
    let line = '';
    for (const word of para.split(/\s+/).filter(Boolean)) {
      const t = line ? line + ' ' + word : word;
      if (ctx.measureText(t).width > maxW && line) { out.push(line); line = word; } else line = t;
    }
    if (line) out.push(line);
  }
  return out;
}
function fit(ctx, t, maxW) {
  if (ctx.measureText(t).width <= maxW) return t;
  while (t.length > 3 && ctx.measureText(t + '…').width > maxW) t = t.slice(0, -1);
  return t + '…';
}
