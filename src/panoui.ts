// Interfaz de la reconstrucción panorámica: curva sobre el corte axial, panorámica,
// cortes transversales y medición de distancias sobre ellos.
import { Enums, utilities } from '@cornerstonejs/core';
import { saveCanvasPNG } from './native';
import {
  buildCurve, buildPano, buildCross, curveAt, zExtent, planeToImage,
  type Geom, type Curve, type Plane,
} from './pano';

export interface PanoCtx {
  engine: () => any;
  geom: () => Geom | null;
  voi: () => { lower: number; upper: number };
  sharpen: () => number;
  onMode: (on: boolean) => void;
  toast: (m: string, ms?: number) => void;
}

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const N_X = 7; // cortes transversales visibles

interface Meas { a: [number, number]; b: [number, number] }
interface XItem { s: number; plane: Plane | null; canvas: HTMLCanvasElement; ov: HTMLCanvasElement; box: HTMLDivElement; item: HTMLDivElement; label: HTMLDivElement; meas: Meas[] }

export function initPano(ctx: PanoCtx) {
  let active = false;
  let ctrl: [number, number][] = [];
  let curve: Curve | null = null;
  let panoPlane: Plane | null = null;
  let panoMeas: Meas[] = [];
  let finished = false; // doble clic = curva terminada, no se agregan más puntos
  let sCur = -1; // -1 = aún sin posición elegida
  let measureOn = false;
  let zr: [number, number] = [0, 1];
  let timer: any = null;
  const P = { thickness: 10, mode: 'avg' as 'avg' | 'max', xstep: 2, half: 10 };
  const items: XItem[] = [];

  const axialEl = $('vp-axial');
  const svg = $('axial-ov') as unknown as SVGSVGElement;
  const banner = $('axial-banner');
  const panoCanvas = $<HTMLCanvasElement>('pano-canvas');
  const panoOv = $<HTMLCanvasElement>('pano-ov');
  const panoWrap = $('pano-wrap');
  const panoHost = $('pano-host');
  const panoEmpty = $('pano-empty');
  const strip = $('xsec-strip');
  const sliceSl = $<HTMLInputElement>('pano-slice');

  const vp = () => ctx.engine()?.getViewport('axial');
  const pixelMM = (g: Geom) => Math.max(0.1, Math.min(...g.spacing) * 0.8);

  // ------------------------------------------------------------ entrar / salir
  function enter() {
    const g = ctx.geom();
    if (!g) { ctx.toast('Primero abre un estudio.'); return; }
    active = true;
    zr = zExtent(g);
    document.body.classList.add('pano-mode');
    $('panobar').classList.remove('hidden');
    $('grid').classList.add('pano');
    ctx.onMode(true);
    requestAnimationFrame(() => requestAnimationFrame(() => {
      ctx.engine().resize(true, false);
      vp()?.resetCamera();
      vp()?.render();
      const n = vp()?.getNumberOfSlices?.() ?? 100;
      sliceSl.max = String(n - 1);
      syncSlice();
      layout();
      refreshAll();
    }));
  }
  function exit() {
    active = false;
    document.body.classList.remove('pano-mode');
    $('panobar').classList.add('hidden');
    $('grid').classList.remove('pano');
    svg.innerHTML = '';
    banner.classList.add('hidden');
    ctx.onMode(false);
    requestAnimationFrame(() => requestAnimationFrame(() => {
      ctx.engine().resize(true, false);
      ['axial', 'coronal', 'sagittal', '3d'].forEach((id) => ctx.engine().getViewport(id)?.resetCamera());
      ctx.engine().render();
    }));
  }
  function reset() { // nuevo estudio
    finished = false; ctrl = []; curve = null; panoPlane = null; panoMeas = []; sCur = -1;
    if (active) refreshAll();
  }

  // ------------------------------------------------------------ texto guía
  function updateGuide() {
    const step = $('pano-step');
    if (ctrl.length === 0) {
      step.textContent = '① Con la rueda del mouse recorre el corte axial (izquierda) hasta ver el arco dentario. ② Haz clic sobre el arco, de un extremo al otro (de derecha a izquierda del paciente).';
      banner.innerHTML = '<b>Paso 1.</b> Con la rueda del mouse busca un corte donde se vea el arco dentario.<br><b>Paso 2.</b> Haz clic sobre el arco, de <b>derecha a izquierda del paciente</b>, siguiendo los dientes (6 a 8 puntos; con la opción «elipse» la curva se ajusta sola). Arrastra un punto para moverlo; clic derecho sobre un punto lo borra.';
      banner.classList.remove('hidden');
    } else if (ctrl.length < 3) {
      step.textContent = `Llevas ${ctrl.length} punto${ctrl.length > 1 ? 's' : ''}. Sigue marcando sobre el arco hasta el otro extremo y termina con doble clic en el último punto (mínimo 3; lo ideal son 6 a 8).`;
      banner.innerHTML = `<b>${ctrl.length} punto${ctrl.length > 1 ? 's' : ''}.</b> Continúa hacia el otro extremo del arco.`;
      banner.classList.remove('hidden');
    } else {
      const wantE = ($('pano-fit') as HTMLSelectElement).value === 'ellipse';
      const note = wantE ? (curve?.usedEllipse ? ' La curva es una elipse ajustada a tus puntos.' : ' No se pudo ajustar una elipse a estos puntos (¿muy en forma de U?): se usa la curva que pasa por ellos.') : '';
      step.textContent = 'Curva lista.' + note + ' Haz clic en la panorámica o usa la rueda del mouse (o las flechas ← →) para recorrerla diente a diente. ' + (finished ? 'La curva está terminada: puedes arrastrar los puntos para corregirla.' : 'Doble clic en el último punto para terminar la curva; si no, puedes seguir agregando puntos.');
      banner.classList.add('hidden');
    }
  }

  // ------------------------------------------------------------ curva → panorámica
  function schedule(ms = 120) { clearTimeout(timer); timer = setTimeout(regen, ms); }

  function regen() {
    const g = ctx.geom();
    curve = ctrl.length >= 2 ? buildCurve(ctrl, 0.1, ($('pano-fit') as HTMLSelectElement).value as any) : null;
    panoMeas = [];
    if (!g || !curve) {
      panoPlane = null;
      drawPano(); buildXsec(); drawAxial(); updateGuide();
      return;
    }
    if (sCur < 0 || sCur > curve.length) sCur = curve.length / 2;
    panoPlane = buildPano(g, curve, { zMin: zr[0], zMax: zr[1], thickness: P.thickness, mode: P.mode, pixelMM: pixelMM(g) });
    drawPano(); buildXsec(); drawAxial(); updateGuide();
  }
  function refreshAll() { updateGuide(); regen(); }

  // ------------------------------------------------------------ panorámica
  function drawPano() {
    const has = !!panoPlane;
    panoEmpty.classList.toggle('hidden', has);
    panoWrap.style.display = has ? '' : 'none';
    if (!panoPlane) return;
    const { lower, upper } = ctx.voi();
    panoCanvas.width = panoOv.width = panoPlane.w;
    panoCanvas.height = panoOv.height = panoPlane.h;
    panoCanvas.getContext('2d')!.putImageData(planeToImage(panoPlane, lower, upper, ctx.sharpen()), 0, 0);
    layout();
    drawPanoOv();
  }

  function drawPanoOv(pending?: { a: [number, number]; b: [number, number] }) {
    if (!panoPlane || !curve) return;
    const c = panoOv.getContext('2d')!;
    c.clearRect(0, 0, panoOv.width, panoOv.height);
    const rect = panoOv.getBoundingClientRect();
    const k = rect.width > 0 ? panoOv.width / rect.width : 1; // píxeles internos por px de pantalla
    const px = panoPlane.pixelMM;
    // posiciones de todos los cortes
    items.forEach((it, i) => {
      if (it.s < 0 || it.s > curve!.length) return;
      const x = it.s / px;
      const cur = i === Math.floor(N_X / 2);
      c.strokeStyle = cur ? '#e9c46a' : 'rgba(46,196,182,.75)';
      c.lineWidth = (cur ? 2 : 1) * k;
      c.beginPath(); c.moveTo(x, 0); c.lineTo(x, panoOv.height); c.stroke();
      c.fillStyle = cur ? '#e9c46a' : '#7ee8dd';
      c.font = `bold ${13 * k}px sans-serif`; c.textBaseline = 'bottom'; c.textAlign = 'center';
      c.fillText(String(i + 1), x, panoOv.height - 3 * k);
    });
    c.fillStyle = '#e9c46a';
    c.font = `${13 * k}px sans-serif`;
    c.textBaseline = 'top'; c.textAlign = 'left';
    c.fillText('D', 6 * k, 6 * k);
    c.textAlign = 'right'; c.fillText('I', panoOv.width - 6 * k, 6 * k);
    drawMeasures(c, panoMeas, pending, px, k);
  }

  // ------------------------------------------------------------ cortes transversales
  function ensureItems() {
    if (items.length === N_X) return;
    strip.innerHTML = '';
    items.length = 0;
    for (let i = 0; i < N_X; i++) {
      const item = document.createElement('div'); item.className = 'xs-item';
      const label = document.createElement('div'); label.className = 'xs-label';
      const box = document.createElement('div'); box.className = 'xs-box';
      const canvas = document.createElement('canvas');
      const ov = document.createElement('canvas'); ov.className = 'ov-c';
      box.append(canvas, ov); item.append(label, box); strip.append(item);
      const it: XItem = { s: 0, plane: null, canvas, ov, box, item, label, meas: [] };
      items.push(it);
      attachMeasure(ov, () => it.meas, () => it.plane?.pixelMM ?? 0.2, () => drawXsecOv(it),
        (e, p) => { if (!measureOn) { /* clic en un corte: lo centra */ if (it.s >= 0) { sCur = it.s; buildXsec(); drawPanoOv(); drawAxial(); } } });
    }
  }

  function buildXsec() {
    ensureItems();
    const g = ctx.geom();
    items.forEach((it, i) => {
      it.s = sCur + (i - Math.floor(N_X / 2)) * P.xstep;
      it.meas = [];
      it.item.classList.toggle('cur', i === Math.floor(N_X / 2));
      const ok = g && curve && it.s >= 0 && it.s <= curve.length;
      if (ok) {
        it.plane = buildCross(g!, curve!, it.s, { zMin: zr[0], zMax: zr[1], halfWidth: P.half, pixelMM: pixelMM(g!), thickness: 1 });
        it.label.textContent = `${i + 1} · ${it.s.toFixed(1)} mm`;
      } else {
        it.plane = null;
        it.label.textContent = curve ? `${i + 1} · —` : '';
      }
    });
    drawXsec();
  }

  function drawXsec() {
    const { lower, upper } = ctx.voi();
    const sh = ctx.sharpen();
    items.forEach((it) => {
      it.box.style.visibility = it.plane ? 'visible' : 'hidden';
      if (!it.plane) return;
      it.canvas.width = it.ov.width = it.plane.w;
      it.canvas.height = it.ov.height = it.plane.h;
      it.canvas.getContext('2d')!.putImageData(planeToImage(it.plane, lower, upper, sh), 0, 0);
    });
    layout();
    items.forEach(drawXsecOv);
    drawPanoOv();
  }

  function drawXsecOv(it: XItem) {
    if (!it.plane) return;
    const c = it.ov.getContext('2d')!;
    c.clearRect(0, 0, it.ov.width, it.ov.height);
    const rect = it.ov.getBoundingClientRect();
    const k = rect.width > 0 ? it.ov.width / rect.width : 1;
    c.fillStyle = '#e9c46a'; c.font = `${12 * k}px sans-serif`; c.textBaseline = 'top';
    c.textAlign = 'left'; c.fillText('V', 4 * k, 4 * k);
    c.textAlign = 'right'; c.fillText('L', it.ov.width - 4 * k, 4 * k);
    drawMeasures(c, it.meas, pendingOf.get(it.ov), it.plane.pixelMM, k);
  }

  // ------------------------------------------------------------ disposición
  function fit(el: HTMLElement, w: number, h: number, maxW: number, maxH: number) {
    const s = Math.min(maxW / w, maxH / h);
    el.style.width = `${Math.max(1, Math.floor(w * s))}px`;
    el.style.height = `${Math.max(1, Math.floor(h * s))}px`;
  }
  function layout() {
    if (!active) return;
    if (panoPlane) fit(panoWrap, panoPlane.w, panoPlane.h, panoHost.clientWidth, panoHost.clientHeight);
    const W = strip.clientWidth, H = strip.clientHeight;
    const itemW = Math.max(20, W / N_X - 6);
    items.forEach((it) => {
      if (it.plane) fit(it.box, it.plane.w, it.plane.h, itemW, Math.max(20, H - 20));
    });
  }
  new ResizeObserver(() => { layout(); drawPanoOv(); items.forEach(drawXsecOv); drawAxial(); }).observe($('sec-xsec'));
  new ResizeObserver(() => { layout(); drawPanoOv(); }).observe($('sec-pano'));

  // ------------------------------------------------------------ superposición en el corte axial
  function drawAxial() {
    if (!active) return;
    const v = vp();
    if (!v) return;
    const cam = v.getCamera();
    const z = cam.focalPoint[2];
    const toC = (x: number, y: number) => v.worldToCanvas([x, y, z]);
    let out = '';
    if (curve) {
      const stride = Math.max(1, Math.round(1 / curve.step)); // un punto por mm
      const pts: string[] = [];
      for (let i = 0; i < curve.n; i += stride) { const c = toC(curve.x[i], curve.y[i]); pts.push(`${c[0].toFixed(1)},${c[1].toFixed(1)}`); }
      out += `<polyline points="${pts.join(' ')}" fill="none" stroke="#e9c46a" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>`;
      // rieles: límite del ancho a cada lado de la línea central
      for (const sg of [1, -1]) {
        const rp: string[] = [];
        for (let m = 0; m <= curve.length; m += 1) {
          const p = curveAt(curve, m);
          const c = toC(p.x + sg * p.nx * P.half, p.y + sg * p.ny * P.half);
          rp.push(`${c[0].toFixed(1)},${c[1].toFixed(1)}`);
        }
        out += `<polyline points="${rp.join(' ')}" fill="none" stroke="#2ec4b6" stroke-width="1.5" stroke-dasharray="7 4" opacity="0.9"/>`;
      }
      // líneas de corte transversal
      items.forEach((it, i) => {
        if (it.s < 0 || it.s > curve!.length) return;
        const p = curveAt(curve!, it.s);
        const a = toC(p.x + p.nx * P.half, p.y + p.ny * P.half);
        const b = toC(p.x - p.nx * P.half, p.y - p.ny * P.half);
        const cur = i === Math.floor(N_X / 2);
        out += `<line x1="${a[0]}" y1="${a[1]}" x2="${b[0]}" y2="${b[1]}" stroke="${cur ? '#e9c46a' : '#2ec4b6'}" stroke-width="${cur ? 2.5 : 1}" opacity="${cur ? 1 : 0.7}"/>`;
        out += `<text x="${a[0]}" y="${a[1] - 6}" fill="${cur ? '#e9c46a' : '#7ee8dd'}" font-size="${cur ? 14 : 12}" font-weight="bold" text-anchor="middle">${cur ? 'V ' : ''}${i + 1}</text>`;
      });
    }
    ctrl.forEach((q, i) => {
      const c = toC(q[0], q[1]);
      out += `<circle cx="${c[0]}" cy="${c[1]}" r="5" fill="#0b1217" stroke="#2ec4b6" stroke-width="2"/>`;
      out += `<text x="${c[0] + 8}" y="${c[1] - 7}" fill="#bff3ee" font-size="12">${i + 1}</text>`;
    });
    svg.innerHTML = out;
  }
  axialEl.addEventListener(Enums.Events.IMAGE_RENDERED, () => { if (active) { drawAxial(); syncSlice(); } });
  axialEl.addEventListener(Enums.Events.CAMERA_MODIFIED, () => { if (active) drawAxial(); });

  function syncSlice() {
    const v = vp();
    if (!v) return;
    const idx = v.getSliceIndex?.() ?? 0;
    const n = v.getNumberOfSlices?.() ?? 1;
    if (Number(sliceSl.value) !== idx) sliceSl.value = String(idx);
    const z = v.getCamera().focalPoint[2] - zr[0];
    $('pano-slice-v').textContent = `${idx + 1}/${n} · ${z.toFixed(1)} mm`;
  }
  sliceSl.addEventListener('input', () => {
    utilities.jumpToSlice(axialEl as HTMLDivElement, { imageIndex: Number(sliceSl.value) }).then(() => { syncSlice(); drawAxial(); });
  });

  // ------------------------------------------------------------ clic sobre el corte axial = nuevo punto
  let down: { x: number; y: number } | null = null;
  let dragIdx = -1;
  function canvasXY(e: PointerEvent): [number, number] | null {
    const canvas = axialEl.querySelector('canvas');
    if (!canvas) return null;
    const r = canvas.getBoundingClientRect();
    return [e.clientX - r.left, e.clientY - r.top];
  }
  axialEl.addEventListener('pointerdown', (e) => {
    if (!active || e.button !== 0) return;
    down = { x: e.clientX, y: e.clientY };
    // ¿se tomó un punto existente? Se puede arrastrar para corregir la curva
    const v = vp(), c = canvasXY(e);
    dragIdx = -1;
    if (v && c) {
      let best = 14;
      ctrl.forEach((q, i) => {
        const p = v.worldToCanvas([q[0], q[1], v.getCamera().focalPoint[2]]);
        const d = Math.hypot(p[0] - c[0], p[1] - c[1]);
        if (d < best) { best = d; dragIdx = i; }
      });
    }
  });
  // doble clic = terminar la curva (el segundo clic del doble clic creó un punto repetido: se quita)
  axialEl.addEventListener('dblclick', (e) => {
    if (!active || finished || ctrl.length < 3) return;
    e.preventDefault(); e.stopPropagation();
    const v = vp();
    if (v && ctrl.length >= 2) {
      const z = v.getCamera().focalPoint[2];
      const a = v.worldToCanvas([ctrl[ctrl.length - 1][0], ctrl[ctrl.length - 1][1], z]);
      const b = v.worldToCanvas([ctrl[ctrl.length - 2][0], ctrl[ctrl.length - 2][1], z]);
      if (Math.hypot(a[0] - b[0], a[1] - b[1]) < 12) ctrl.pop();
    }
    finished = true;
    updateGuide(); regen();
    ctx.toast(`Curva terminada con ${ctrl.length} puntos.`, 2500);
  }, true);

  // clic derecho sobre un punto = borrarlo
  axialEl.addEventListener('contextmenu', (e) => {
    if (!active) return;
    e.preventDefault(); e.stopPropagation();
    const v = vp(), c = canvasXY(e as PointerEvent);
    if (!v || !c) return;
    let idx = -1, best = 16;
    ctrl.forEach((q, i) => {
      const p = v.worldToCanvas([q[0], q[1], v.getCamera().focalPoint[2]]);
      const d = Math.hypot(p[0] - c[0], p[1] - c[1]);
      if (d < best) { best = d; idx = i; }
    });
    if (idx < 0) return;
    ctrl.splice(idx, 1);
    if (ctrl.length >= 2) { updateGuide(); regen(); } else clearCurve();
    drawAxial();
  }, true);
  axialEl.addEventListener('pointermove', (e) => {
    if (!active || dragIdx < 0 || !(e.buttons & 1)) return;
    const v = vp(), c = canvasXY(e);
    if (!v || !c) return;
    const w = v.canvasToWorld(c);
    ctrl[dragIdx] = [w[0], w[1]];
    drawAxial();
    if (ctrl.length >= 2) schedule(120);
  });
  axialEl.addEventListener('pointerup', (e) => {
    if (dragIdx >= 0) { dragIdx = -1; down = null; if (ctrl.length >= 2) schedule(10); return; }
    if (!active || !down || e.button !== 0) return;
    const moved = Math.hypot(e.clientX - down.x, e.clientY - down.y);
    down = null;
    if (moved > 5) return;
    const v = vp();
    const canvas = axialEl.querySelector('canvas');
    if (!v || !canvas) return;
    const r = canvas.getBoundingClientRect();
    const w = v.canvasToWorld([e.clientX - r.left, e.clientY - r.top]);
    if (finished) { ctx.toast('La curva está terminada. Arrastra un punto para corregirla o usa «Volver a cero».', 2500); return; }
    ctrl.push([w[0], w[1]]);
    updateGuide(); drawAxial();
    if (ctrl.length >= 2) schedule(60);
  });

  // ------------------------------------------------------------ medición sobre panorámica y cortes
  const pendingOf = new WeakMap<HTMLCanvasElement, { a: [number, number]; b: [number, number] }>();

  function attachMeasure(
    ov: HTMLCanvasElement, list: () => Meas[], pxMM: () => number, redraw: () => void,
    onPlainClick: (e: PointerEvent, p: [number, number]) => void,
  ) {
    let pend: [number, number] | null = null;
    let start: [number, number] | null = null;
    let dragging = false;
    const pos = (e: PointerEvent): [number, number] => {
      const r = ov.getBoundingClientRect();
      return [(e.clientX - r.left) * (ov.width / r.width), (e.clientY - r.top) * (ov.height / r.height)];
    };
    const kOf = () => { const r = ov.getBoundingClientRect(); return r.width > 0 ? ov.width / r.width : 1; };
    ov.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      const p = pos(e);
      if (!measureOn) { dragging = true; onPlainClick(e, p); return; }
      if (!pend) { pend = p; start = p; dragging = true; pendingOf.set(ov, { a: p, b: p }); ov.setPointerCapture(e.pointerId); }
      else {
        list().push({ a: pend, b: p }); pend = null; pendingOf.delete(ov); redraw();
        const d = Math.hypot(list()[list().length - 1].b[0] - list()[list().length - 1].a[0], list()[list().length - 1].b[1] - list()[list().length - 1].a[1]) * pxMM();
        ctx.toast(`Distancia: ${d.toFixed(1)} mm`, 2500);
      }
    });
    ov.addEventListener('pointermove', (e) => {
      const p = pos(e);
      if (measureOn && pend) { pendingOf.set(ov, { a: pend, b: p }); redraw(); }
      else if (!measureOn && dragging && (e.buttons & 1)) onPlainClick(e, p);
    });
    ov.addEventListener('pointerup', (e) => {
      const p = pos(e);
      if (measureOn && pend && dragging && start && Math.hypot(p[0] - start[0], p[1] - start[1]) / kOf() > 6) {
        list().push({ a: pend, b: p });
        const d = Math.hypot(p[0] - pend[0], p[1] - pend[1]) * pxMM();
        pend = null; pendingOf.delete(ov); redraw();
        ctx.toast(`Distancia: ${d.toFixed(1)} mm`, 2500);
      }
      dragging = false;
    });
    ov.addEventListener('pointerleave', () => { if (pend) { pendingOf.set(ov, { a: pend, b: pend }); redraw(); } });
    // al borrar mediciones o cambiar de modo se descarta el punto pendiente
    ov.addEventListener('aba3d-cancel', () => { pend = null; pendingOf.delete(ov); });
  }

  function drawMeasures(c: CanvasRenderingContext2D, list: Meas[], pend: { a: [number, number]; b: [number, number] } | undefined, pxMM: number, k: number) {
    const draw = (m: { a: [number, number]; b: [number, number] }, live: boolean) => {
      c.strokeStyle = live ? '#ffffff' : '#7CFC00'; c.lineWidth = 1.6 * k;
      c.beginPath(); c.moveTo(m.a[0], m.a[1]); c.lineTo(m.b[0], m.b[1]); c.stroke();
      for (const q of [m.a, m.b]) { c.fillStyle = c.strokeStyle; c.beginPath(); c.arc(q[0], q[1], 3 * k, 0, 7); c.fill(); }
      const d = Math.hypot(m.b[0] - m.a[0], m.b[1] - m.a[1]) * pxMM;
      const txt = `${d.toFixed(1)} mm`;
      c.font = `bold ${13 * k}px sans-serif`; c.textAlign = 'left'; c.textBaseline = 'bottom';
      const tx = (m.a[0] + m.b[0]) / 2 + 6 * k, ty = (m.a[1] + m.b[1]) / 2 - 4 * k;
      c.lineWidth = 3 * k; c.strokeStyle = '#000'; c.strokeText(txt, tx, ty);
      c.fillStyle = live ? '#fff' : '#7CFC00'; c.fillText(txt, tx, ty);
    };
    list.forEach((m) => draw(m, false));
    if (pend) draw(pend, true);
  }

  let cursorTimer: any = null;
  function moveCursor(s: number) {
    if (!curve || !panoPlane) return;
    sCur = Math.max(0, Math.min(curve.length, s));
    items.forEach((it, i) => { it.s = sCur + (i - Math.floor(N_X / 2)) * P.xstep; });
    drawPanoOv(); drawAxial();
    clearTimeout(cursorTimer);
    cursorTimer = setTimeout(() => { buildXsec(); drawAxial(); }, 40);
  }

  // rueda del mouse sobre la panorámica o los cortes: recorre el arco (1 mm; con Shift 5 mm)
  const wheelMove = (e: WheelEvent) => {
    if (!active || !curve) return;
    e.preventDefault();
    const d = (e.shiftKey ? 5 : 1) * (e.deltaY > 0 ? 1 : -1);
    moveCursor((sCur < 0 ? curve.length / 2 : sCur) + d);
  };
  [panoOv, $('sec-pano'), $('sec-xsec')].forEach((el) => el.addEventListener('wheel', wheelMove as any, { passive: false }));
  window.addEventListener('keydown', (e) => {
    if (!active || !curve || (e.target as HTMLElement)?.tagName === 'SELECT' || (e.target as HTMLElement)?.tagName === 'INPUT') return;
    if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
      e.preventDefault();
      moveCursor((sCur < 0 ? curve.length / 2 : sCur) + (e.shiftKey ? 5 : 1) * (e.key === 'ArrowRight' ? 1 : -1));
    }
  });

  attachMeasure(panoOv, () => panoMeas, () => panoPlane?.pixelMM ?? 0.2, () => drawPanoOv(pendingOf.get(panoOv)),
    (_e, p) => { if (panoPlane) moveCursor(p[0] * panoPlane.pixelMM); });

  // ------------------------------------------------------------ controles
  function clearCurve() { finished = false; curve = null; panoPlane = null; panoMeas = []; sCur = -1; drawPano(); buildXsec(); drawAxial(); updateGuide(); }
  $('pano-undo').onclick = () => { finished = false; ctrl.pop(); if (ctrl.length >= 2) { updateGuide(); regen(); } else clearCurve(); };
  $('pano-clear').onclick = () => { finished = false; ctrl = []; clearCurve(); };
  $('pano-exit').onclick = exit;
  $<HTMLInputElement>('pano-thick').oninput = (e) => {
    P.thickness = Number((e.target as HTMLInputElement).value);
    $('pano-thick-v').textContent = `${P.thickness} mm`;
    schedule(160);
  };
  $<HTMLSelectElement>('pano-fit').onchange = () => schedule(10);
  $<HTMLSelectElement>('pano-mode').onchange = (e) => { P.mode = (e.target as HTMLSelectElement).value as any; schedule(10); };
  $<HTMLSelectElement>('pano-half').onchange = (e) => { P.half = Number((e.target as HTMLSelectElement).value); buildXsec(); drawAxial(); };
  $<HTMLSelectElement>('pano-xstep').onchange = (e) => { P.xstep = Number((e.target as HTMLSelectElement).value); buildXsec(); drawAxial(); };
  $('pano-measure').onclick = () => {
    measureOn = !measureOn;
    $('pano-measure').classList.toggle('active', measureOn);
    [panoOv, ...items.map((i) => i.ov)].forEach((o) => o.dispatchEvent(new Event('aba3d-cancel')));
    ctx.toast(measureOn ? 'Medir: haz clic en el punto inicial y luego en el final (o arrastra).' : 'Medición desactivada: clic en la panorámica para mover los cortes.', 3500);
  };
  $('pano-save').onclick = async () => {
    if (!panoPlane) { ctx.toast('Aún no hay panorámica.'); return; }
    const out = document.createElement('canvas');
    out.width = panoCanvas.width; out.height = panoCanvas.height;
    const c = out.getContext('2d')!;
    c.drawImage(panoCanvas, 0, 0);
    c.drawImage(panoOv, 0, 0); // incluye mediciones
    const where = await saveCanvasPNG(out, `ABA3D-panoramica-${stamp()}.png`);
    ctx.toast(where ? `Panorámica guardada en: ${where}` : 'No se pudo guardar la imagen.', 5000);
  };
  const stamp = () => new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');

  window.addEventListener('keydown', (e) => {
    if (!active) return;
    if (e.key === 'Escape') exit();
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') { e.preventDefault(); $('pano-undo').click(); }
  });

  return {
    enter, exit, reset,
    isActive: () => active,
    /** La ventana de contraste o la nitidez cambiaron: se redibuja sin recalcular. */
    refreshImages: () => { if (!active) return; drawPano(); drawXsec(); },
    getState: () => ({ points: ctrl.length, length: curve?.length ?? 0, w: panoPlane?.w ?? 0, h: panoPlane?.h ?? 0 }),
  };
}
