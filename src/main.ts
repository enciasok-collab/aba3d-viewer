import './style.css';
import {
  init as csInit, RenderingEngine, Enums, volumeLoader, setVolumesForViewports, cache, getRenderingEngine, eventTarget, utilities,
} from '@cornerstonejs/core';
import * as csTools from '@cornerstonejs/tools';
import dicomImageLoader from '@cornerstonejs/dicom-image-loader';
import { readStudy, formatDate, type StudyInfo, type SeriesInfo } from './loader';
import { autoloadFiles, droppedPathsToFiles, onNativeDrop, isDesktop, saveCanvasPNG, quitApp, saveDiagnostic } from './native';
import { expandZips } from './zip';
import { decimateData } from './decimate';
import { initSafe, type Safe } from './safe';
import { computeStats, presetVOI, sharpenKernel, type VolStats, type VOI, type PresetName } from './voi';
import { geomFromVolume, type Geom } from './pano';
import { initPano } from './panoui';
import { look, rgbPoints, mapName } from './look';
import { PolylineTool } from './polyline';
import { initExams, findExisting, saveCopy, restoreMeasurements, saveMeasurements, setSession, dataEnabled, dataRoot, askChoice, examKey } from './exams';
import { dataFiles } from './native';
import { reduceMetal, metalThreshold } from './mar';
import { initAirway } from './airwayui';

const {
  ToolGroupManager, WindowLevelTool, PanTool, ZoomTool, StackScrollTool, LengthTool, AngleTool, ProbeTool,
  CrosshairsTool, TrackballRotateTool, OrientationMarkerTool, PlanarRotateTool, Enums: TEnums,
} = csTools as any;
const { MouseBindings } = TEnums;

const RE_ID = 'aba3d-re';
const MPR_GROUP = 'aba3d-mpr';
const G3D = 'aba3d-3d';
const VPS = [
  { id: 'axial', el: 'vp-axial', orientation: Enums.OrientationAxis.AXIAL },
  { id: 'coronal', el: 'vp-coronal', orientation: Enums.OrientationAxis.CORONAL },
  { id: 'sagittal', el: 'vp-sagittal', orientation: Enums.OrientationAxis.SAGITTAL },
];
const MPR_IDS = VPS.map((v) => v.id);

const HINTS: Record<string, string> = {
  WindowLevel: 'Contraste: arrastra con el botón izquierdo (arriba/abajo = brillo · izquierda/derecha = contraste).',
  Crosshairs: 'Cruz: haz clic en cualquier plano y los otros dos se mueven a ese punto.',
  Pan: 'Mover: arrastra la imagen con el botón izquierdo.',
  Zoom: 'Zoom: arrastra hacia arriba/abajo con el botón izquierdo (o rueda presionada = mover, botón derecho = zoom).',
  Length: 'Distancia lineal: clic en el punto inicial y clic en el punto final (o arrastra). Úsala en Axial, Coronal o Sagital.',
  Polyline: 'Distancia continua: clic en cada punto; la línea gira en cada clic. Doble clic (o Enter) para terminar.',
  PlanarRotate: 'Rotar: arrastra sobre un corte (Sagital, Coronal o Axial) para girar la imagen y dejar vertical el eje del diente. Las medidas siguen en mm reales. R = restablecer.',
  Angle: 'Ángulo: clic en el primer punto, clic en el vértice y clic en el tercer punto.',
  Probe: 'Densidad: haz clic en un punto de la imagen (Axial, Coronal o Sagital).',
};

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
let engine: RenderingEngine;
let currentVolumeId: string | null = null;
let activeTool = 'WindowLevel';
let stats: VolStats | null = null;
let geom: Geom | null = null;
let curVOI: VOI = { lower: 0, upper: 1 };
let sharpAmount = 0;
let safe: Safe | null = null;
let localVolumeId: string | null = null;
let decimated = 1;
let settingVOI = false;
let pointerInMpr = false; // solo se aceptan cambios de ventana hechos por el usuario con el mouse
let pano: ReturnType<typeof initPano>;
let airway: ReturnType<typeof initAirway> | null = null;

function toast(msg: string, ms = 3500) {
  const t = $('toast');
  t.textContent = msg;
  t.classList.remove('hidden');
  clearTimeout((toast as any)._t);
  (toast as any)._t = setTimeout(() => t.classList.add('hidden'), ms);
}
function setLoading(text: string | null, frac = 0) {
  const o = $('loading');
  if (text === null) { o.classList.add('hidden'); return; }
  o.classList.remove('hidden');
  $('loading-text').textContent = text;
  $('loading-bar').style.width = `${Math.round(frac * 100)}%`;
}
function setHint(t: string) { $('hint').textContent = t; }

async function boot() {
  // Sin reducción de resolución: ni al mover la imagen ni durante la carga progresiva
  await csInit({ rendering: { lossyDownsampling: { final: false, interactive: false, interleavedLoading: false } } } as any);
  try { cache.setMaxCacheSize(4 * 1024 * 1024 * 1024); } catch { /* opcional */ }
  dicomImageLoader.init({ maxWebWorkers: Math.max(1, Math.min(6, (navigator.hardwareConcurrency || 2) - 1)) });
  csTools.init();

  [WindowLevelTool, PanTool, ZoomTool, StackScrollTool, LengthTool, AngleTool, ProbeTool, CrosshairsTool,
    TrackballRotateTool, OrientationMarkerTool, PolylineTool, PlanarRotateTool].forEach((T) => T && csTools.addTool(T));

  engine = new RenderingEngine(RE_ID);
  engine.setViewports([
    ...VPS.map((v) => ({
      viewportId: v.id,
      type: Enums.ViewportType.ORTHOGRAPHIC,
      element: $(v.el) as HTMLDivElement,
      defaultOptions: { orientation: v.orientation, background: [0, 0, 0] as [number, number, number] },
    })),
    {
      viewportId: '3d',
      type: Enums.ViewportType.VOLUME_3D,
      element: $('vp-3d') as HTMLDivElement,
      defaultOptions: { background: [0.02, 0.05, 0.07] as [number, number, number] },
    },
  ]);

  registerLooks();

  // Grupo MPR
  const mpr = ToolGroupManager.createToolGroup(MPR_GROUP);
  MPR_IDS.forEach((id) => mpr.addViewport(id, RE_ID));
  ['WindowLevel', 'Pan', 'Zoom', 'StackScroll', 'Length', 'Polyline', 'Angle', 'Probe', 'PlanarRotate'].forEach((n) => mpr.addTool(n));
  mpr.addTool('Crosshairs', {
    getReferenceLineColor: (vpId: string) => ({ axial: '#e9c46a', coronal: '#2ec4b6', sagittal: '#e76f51' } as any)[vpId] || '#fff',
    getReferenceLineControllable: () => true,
    getReferenceLineDraggableRotatable: () => true,
    getReferenceLineSlabThicknessControlsOn: () => false,
  });
  mpr.setToolActive('StackScroll', { bindings: [{ mouseButton: MouseBindings.Wheel }] });
  applyTool('WindowLevel');

  // Grupo 3D
  const g3 = ToolGroupManager.createToolGroup(G3D);
  g3.addViewport('3d', RE_ID);
  ['TrackballRotate', 'Zoom', 'Pan'].forEach((n) => g3.addTool(n));
  set3DMode('rotate');
  if (OrientationMarkerTool) {
    try { g3.addTool('OrientationMarker', { overlayMarkerType: 1 }); g3.setToolEnabled('OrientationMarker'); } catch { /* opcional */ }
  }

  // Aviso con el resultado de cada medición
  eventTarget.addEventListener(TEnums.Events.ANNOTATION_COMPLETED, ((e: any) => {
    const st = e.detail?.annotation?.data?.cachedStats;
    const first: any = st && Object.values(st)[0];
    if (!first) return;
    if (first.length != null) toast(`${first.segments > 1 ? 'Distancia continua' : 'Distancia'}: ${Number(first.length).toFixed(1)} mm`, 3000);
    else if (first.angle != null) toast(`Ángulo: ${Number(first.angle).toFixed(1)}°`, 3000);
    else if (first.value != null) toast(`Densidad: ${Math.round(first.value)}`, 3000);
  }) as any);

  VPS.forEach((v) => $(v.el).addEventListener('pointerdown', () => { pointerInMpr = true; }, true));
  window.addEventListener('pointerup', () => setTimeout(() => { pointerInMpr = false; }, 80), true);

  // Cambios de contraste hechos con el mouse -> sincronizar los otros planos y los controles
  VPS.forEach((v) => {
    $(v.el).addEventListener(Enums.Events.VOI_MODIFIED, ((e: any) => {
      if (settingVOI || !pointerInMpr) return; // ignora la ventana que Cornerstone impone por su cuenta
      const r = e.detail?.range;
      if (r && Number.isFinite(r.lower) && Number.isFinite(r.upper)) setVOI({ lower: r.lower, upper: r.upper }, v.id);
    }) as any);
  });

  pano = initPano({
    engine: () => engine,
    geom: () => geom,
    voi: () => effVOI(curVOI),
    sharpen: () => sharpAmount,
    onMode: (on) => {
      if (on) {
        $('grid').classList.remove('single');
        document.querySelectorAll('.vp').forEach((x) => x.classList.remove('max'));
        applyTool('none');
        setHint('');
      } else {
        applyTool(activeTool);
        setHint(HINTS[activeTool] || '');
      }
    },
    toast,
  });

  airway = initAirway({ engine: () => engine, geom: () => geom, stats: () => stats, setLoading: (t, f) => setLoading(t, f ?? 0), toast });
  safe = initSafe($('stage'), () => geom, () => effVOI(curVOI));
  wireUI();
  new ResizeObserver(() => engine.resize(true, false)).observe($('grid'));
  setHint(HINTS.WindowLevel);
  applySharpen();

  // Modo pendrive: si hay un estudio junto al ejecutable, se abre solo.
  if (isDesktop) {
    await initExams((id) => openExam(id));
    setLoading('Buscando estudio…', 0);
    const files = await autoloadFiles((f) => setLoading('Leyendo estudio del dispositivo…', f));
    setLoading(null);
    if (files?.length) await openFiles(files);
    onNativeDrop(async (paths) => {
      setLoading('Leyendo archivos…', 0);
      const fs = await droppedPathsToFiles(paths, (f) => setLoading('Leyendo archivos…', f));
      await openFiles(fs);
    });
  }
}

function polyTool(): PolylineTool | null {
  return (ToolGroupManager.getToolGroup(MPR_GROUP)?.getToolInstance('Polyline') as PolylineTool) || null;
}
/** Cierra una distancia continua que quedó a medio trazar. */
function finishPolyline() { const t = polyTool(); if (t?.isBusy()) t.finish(); }

/** Deja activa solo la herramienta pedida en el botón izquierdo ('none' = ninguna). */
function applyTool(name: string) {
  const mpr = ToolGroupManager.getToolGroup(MPR_GROUP);
  if (!mpr) return;
  mpr.setToolDisabled('Crosshairs');
  finishPolyline();
  ['WindowLevel', 'Length', 'Polyline', 'Angle', 'Probe'].forEach((n) => mpr.setToolPassive(n));
  mpr.setToolDisabled('PlanarRotate');
  mpr.setToolActive('Pan', { bindings: [{ mouseButton: MouseBindings.Auxiliary }] });
  mpr.setToolActive('Zoom', { bindings: [{ mouseButton: MouseBindings.Secondary }] });
  if (name === 'none') return;
  if (name === 'Pan') mpr.setToolActive('Pan', { bindings: [{ mouseButton: MouseBindings.Primary }, { mouseButton: MouseBindings.Auxiliary }] });
  else if (name === 'Zoom') mpr.setToolActive('Zoom', { bindings: [{ mouseButton: MouseBindings.Primary }, { mouseButton: MouseBindings.Secondary }] });
  else mpr.setToolActive(name, { bindings: [{ mouseButton: MouseBindings.Primary }] });
}

function selectTool(name: string) {
  if (pano?.isActive()) pano.exit();
  applyTool(name);
  activeTool = name;
  document.querySelectorAll('#toolbar button').forEach((b) => b.classList.toggle('active', (b as HTMLElement).dataset.tool === name));
  setHint(HINTS[name] || '');
  if (['Length', 'Polyline', 'Angle', 'Probe'].includes(name)) toast(HINTS[name], 4500);
}

// ---------------------------------------------------------------- contraste, brillo, nitidez
function bounds() {
  const lo = stats ? stats.min : 0;
  const hi = stats ? Math.max(lo + 1, stats.p(0.9995)) : 1;
  return { lo, hi, span: hi - lo };
}
function voiToSliders(v: VOI) {
  const { hi, span } = bounds();
  const center = (v.lower + v.upper) / 2, width = v.upper - v.lower;
  const t = Math.max(0, Math.min(1, (hi - center) / span));
  const c = Math.max(0, Math.min(1, 1 - Math.sqrt(Math.max(0, width) / span)));
  return { t, c };
}
function slidersToVOI(t: number, c: number): VOI {
  const { hi, span } = bounds();
  const width = Math.max(span * 0.01, span * (1 - c) * (1 - c));
  const center = hi - t * span;
  return { lower: center - width / 2, upper: center + width / 2 };
}
function syncSliders() {
  const { t, c } = voiToSliders(curVOI);
  ($('sl-bright') as HTMLInputElement).value = String(Math.round(t * 1000));
  ($('sl-contrast') as HTMLInputElement).value = String(Math.round(c * 1000));
}
// ---------------------------------------------------------------- solo dientes e implantes
let segOn = false;
let segThr = 1500;
function segRange(): [number, number] {
  if (!stats) return [0, 1];
  return stats.hu ? [300, Math.max(1000, stats.max * 0.98)] : [stats.p(0.7), Math.max(stats.p(0.7) + 1, stats.max * 0.98)];
}
function segDefault(): number { return stats ? (stats.hu ? 1500 : stats.p(0.97)) : 1500; }
function effVOI(v: VOI): VOI {
  if (!segOn || !stats) return v;
  return { lower: segThr, upper: Math.max(segThr + 1, stats.max) };
}
function applySeg() {
  $('btn-seg').classList.toggle('active', segOn);
  $('seg-wrap').classList.toggle('hidden', !segOn);
  setVOI(curVOI);
  apply3DPreset(($('preset-3d') as HTMLSelectElement).value);
}

// ---------------------------------------------------------------- invertir y colores
function registerLooks() {
  const reg = (utilities as any).colormap?.registerColormap;
  if (!reg) return;
  (['gray', 'density'] as const).forEach((c) => [false, true].forEach((inv) => {
    const name = `aba3d-${c}${inv ? '-inv' : ''}`;
    try { reg({ ColorSpace: 'RGB', Name: name, name, RGBPoints: rgbPoints(c, inv) }); } catch (e) { console.warn(e); }
  }));
}
function applyLook() {
  { const b = $('btn-look'); b.textContent = (look.color === 'gray' ? 'Grises' : 'Colores') + (look.invert ? ' invertido' : ''); b.classList.toggle('active', look.color !== 'gray' || look.invert); }
  try {
    MPR_IDS.forEach((id) => (engine.getViewport(id) as any)?.setProperties({ colormap: { name: mapName() }, voiRange: effVOI(curVOI) }));
    engine.renderViewports(MPR_IDS);
  } catch (e) { console.warn(e); }
  pano?.refreshImages();
  safe?.redraw();
}

function setVOI(v: VOI, exceptId?: string) {
  if (!(Number.isFinite(v.lower) && Number.isFinite(v.upper) && v.upper > v.lower) && stats) v = { lower: stats.min, upper: stats.max > stats.min ? stats.max : stats.min + 1 };
  curVOI = v;
  settingVOI = true;
  try {
    const ev = effVOI(v);
    MPR_IDS.filter((id) => id !== exceptId).forEach((id) => (engine.getViewport(id) as any)?.setProperties({ voiRange: ev }));
    engine.renderViewports(MPR_IDS);
  } finally { settingVOI = false; }
  syncSliders();
  pano?.refreshImages();
  safe?.redraw();
}
function applyPreset(name: PresetName) {
  if (!stats) return;
  setVOI(presetVOI(name, stats));
}
function applySharpen() {
  document.body.classList.toggle('sharp', sharpAmount > 0);
  $('sharpen-k').setAttribute('kernelMatrix', sharpenKernel(sharpAmount));
}

// ---------------------------------------------------------------- 3D: girar / mover
function set3DMode(mode: 'rotate' | 'pan') {
  const g3 = ToolGroupManager.getToolGroup(G3D);
  if (!g3) return;
  const Shift = (TEnums as any).KeyboardBindings?.Shift ?? 16;
  const Ctrl = (TEnums as any).KeyboardBindings?.Ctrl ?? 17;
  g3.setToolPassive('TrackballRotate'); g3.setToolPassive('Pan'); g3.setToolPassive('Zoom');
  if (mode === 'rotate') {
    g3.setToolActive('TrackballRotate', { bindings: [{ mouseButton: MouseBindings.Primary }] });
    g3.setToolActive('Pan', { bindings: [{ mouseButton: MouseBindings.Auxiliary }, { mouseButton: MouseBindings.Primary, modifierKey: Shift }] });
  } else {
    g3.setToolActive('Pan', { bindings: [{ mouseButton: MouseBindings.Primary }, { mouseButton: MouseBindings.Auxiliary }] });
    g3.setToolActive('TrackballRotate', { bindings: [{ mouseButton: MouseBindings.Primary, modifierKey: Shift }] });
  }
  g3.setToolActive('Zoom', { bindings: [{ mouseButton: MouseBindings.Secondary }, { mouseButton: MouseBindings.Wheel }, { mouseButton: MouseBindings.Primary, modifierKey: Ctrl }] });
  document.getElementById('btn-3d-rot')?.classList.toggle('active', mode === 'rotate');
  document.getElementById('btn-3d-pan')?.classList.toggle('active', mode === 'pan');
}

// ---------------------------------------------------------------- marca de "dónde estoy mirando" en los cortes
const GAZE = '#ff4fa3';
function gazeSvg(id: string): SVGSVGElement {
  const host = document.getElementById(id === 'axial' ? 'vp-axial' : id === 'coronal' ? 'vp-coronal' : 'vp-sagittal')!;
  let s = host.querySelector('svg.gaze') as SVGSVGElement | null;
  if (!s) { s = document.createElementNS('http://www.w3.org/2000/svg', 'svg') as SVGSVGElement; s.setAttribute('class', 'gaze'); host.appendChild(s); }
  return s;
}
function drawGazeRect() {
  if (!currentVolumeId || pano?.isActive()) return;
  const v3: any = engine?.getViewport('3d');
  if (!v3) return;
  const cam = v3.getCamera();
  const sub = (a: number[], b: number[]) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
  const nrm = (a: number[]) => { const l = Math.hypot(a[0], a[1], a[2]) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };
  const cross = (a: number[], b: number[]) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const fp = cam.focalPoint as number[];
  const dv = sub(fp, cam.position), dist = Math.hypot(dv[0], dv[1], dv[2]) || 1;
  const dir = nrm(dv);
  const right = nrm(cross(dir, cam.viewUp));
  const up = nrm(cross(right, dir));
  const cv: HTMLCanvasElement = v3.getCanvas();
  const aspect = cv.clientWidth / Math.max(1, cv.clientHeight);
  const halfH = cam.parallelProjection ? cam.parallelScale : dist * Math.tan(((cam.viewAngle ?? 30) * Math.PI) / 360);
  const halfW = halfH * aspect;
  const at = (sx: number, sy: number, sd = 0) => [0, 1, 2].map((i) => fp[i] + right[i] * halfW * sx + up[i] * halfH * sy + dir[i] * halfH * sd);
  const corners = [at(-1, -1), at(1, -1), at(1, 1), at(-1, 1)];
  const tip = at(0, 0, 0.9);
  MPR_IDS.forEach((id) => {
    const vp: any = engine.getViewport(id);
    const svg = gazeSvg(id);
    if (!vp) { svg.innerHTML = ''; return; }
    try {
      const P = (w: number[]) => vp.worldToCanvas(w as any) as [number, number];
      const pc = corners.map(P), c = P(fp), t = P(tip);
      let out = `<polygon points="${pc.map((p) => p.join(',')).join(' ')}" fill="${GAZE}" fill-opacity="0.08" stroke="${GAZE}" stroke-width="2" stroke-dasharray="6 4"/>`;
      out += `<line x1="${c[0]}" y1="${c[1]}" x2="${t[0]}" y2="${t[1]}" stroke="${GAZE}" stroke-width="2"/>`;
      out += `<circle cx="${c[0]}" cy="${c[1]}" r="5" fill="${GAZE}" stroke="#fff" stroke-width="1.5"/>`;
      const ang = Math.atan2(t[1] - c[1], t[0] - c[0]);
      if (Math.hypot(t[0] - c[0], t[1] - c[1]) > 10) out += `<polygon points="${t[0]},${t[1]} ${t[0] - 10 * Math.cos(ang - 0.45)},${t[1] - 10 * Math.sin(ang - 0.45)} ${t[0] - 10 * Math.cos(ang + 0.45)},${t[1] - 10 * Math.sin(ang + 0.45)}" fill="${GAZE}"/>`;
      svg.innerHTML = out;
    } catch { svg.innerHTML = ''; }
  });
}
let gazeOn = false;
function drawGaze() {
  if (!currentVolumeId || pano?.isActive()) return;
  if (gazeOn) drawGazeRect(); else MPR_IDS.forEach((id) => { const s = gazeSvg(id); if (s.innerHTML) s.innerHTML = ''; });
  drawMarker();
}

// ---------------------------------------------------------------- punto de trabajo y mediciones dibujados sobre la 3D
const MARK = '#39ff88';
function marker3dSvg(): SVGSVGElement {
  const host = document.getElementById('vp-3d')!;
  let s = host.querySelector('svg.gaze') as SVGSVGElement | null;
  if (!s) { s = document.createElementNS('http://www.w3.org/2000/svg', 'svg') as SVGSVGElement; s.setAttribute('class', 'gaze'); host.appendChild(s); }
  return s;
}
/** Punto donde se cruzan los tres cortes (es el mismo del cursor en axial, coronal y sagital). */
function crossPoint(): number[] | null {
  const rows: number[][] = [], rhs: number[] = [];
  for (const id of MPR_IDS) {
    const vp: any = engine.getViewport(id);
    if (!vp) return null;
    const cam = vp.getCamera();
    const n = cam.viewPlaneNormal as number[], f = cam.focalPoint as number[];
    rows.push(n); rhs.push(n[0] * f[0] + n[1] * f[1] + n[2] * f[2]);
  }
  const det = (m: number[][]) => m[0][0] * (m[1][1] * m[2][2] - m[1][2] * m[2][1]) - m[0][1] * (m[1][0] * m[2][2] - m[1][2] * m[2][0]) + m[0][2] * (m[1][0] * m[2][1] - m[1][1] * m[2][0]);
  const D = det(rows);
  if (Math.abs(D) < 1e-6) return null;
  return [0, 1, 2].map((c) => det(rows.map((r, i) => r.map((v, j) => (j === c ? rhs[i] : v)))) / D);
}
function drawMarker() {
  const svg = marker3dSvg();
  const v3: any = engine?.getViewport('3d');
  if (!v3) { svg.innerHTML = ''; return; }
  try {
    const P = (w: number[]) => v3.worldToCanvas(w as any) as [number, number];
    let out = '';
    const cp = crossPoint();
    if (cp) {
      const [x, y] = P(cp);
      out += `<g stroke="#000" stroke-width="4" opacity="0.7"><line x1="${x - 16}" y1="${y}" x2="${x + 16}" y2="${y}"/><line x1="${x}" y1="${y - 16}" x2="${x}" y2="${y + 16}"/></g>`;
      out += `<g stroke="${MARK}" stroke-width="2"><line x1="${x - 16}" y1="${y}" x2="${x + 16}" y2="${y}"/><line x1="${x}" y1="${y - 16}" x2="${x}" y2="${y + 16}"/></g>`;
      out += `<circle cx="${x}" cy="${y}" r="6" fill="none" stroke="#000" stroke-width="4" opacity="0.7"/><circle cx="${x}" cy="${y}" r="6" fill="none" stroke="${MARK}" stroke-width="2"/>`;
    }
    // mediciones hechas en los cortes (distancia, ángulo, densidad)
    const all: any = (csTools as any).annotation?.state?.getAllAnnotations?.() ?? [];
    const list: any[] = Array.isArray(all) ? all : Object.values(all).flat();
    list.forEach((a) => {
      const pts: number[][] | undefined = a?.data?.handles?.points;
      if (!pts || !pts.length) return;
      const c = pts.map((q) => P(q));
      const pl = c.map((q) => q.join(',')).join(' ');
      if (c.length > 1) out += `<polyline points="${pl}" fill="none" stroke="#000" stroke-width="4" opacity="0.6"/><polyline points="${pl}" fill="none" stroke="#7CFC00" stroke-width="2"/>`;
      c.forEach((q) => { out += `<circle cx="${q[0]}" cy="${q[1]}" r="4" fill="#7CFC00" stroke="#000" stroke-width="1.5"/>`; });
      const st: any = a?.data?.cachedStats && Object.values(a.data.cachedStats)[0];
      const txt = st?.length != null ? `${Number(st.length).toFixed(1)} mm` : st?.angle != null ? `${Number(st.angle).toFixed(1)}°` : '';
      if (txt) {
        const mx = c.reduce((s2, q) => s2 + q[0], 0) / c.length + 6, my = c.reduce((s2, q) => s2 + q[1], 0) / c.length - 6;
        out += `<text x="${mx}" y="${my}" fill="#7CFC00" stroke="#000" stroke-width="3" paint-order="stroke" font-size="13" font-weight="bold">${txt}</text>`;
      }
    });
    svg.innerHTML = out;
  } catch { svg.innerHTML = ''; }
}
let gazeRaf = 0;
function scheduleGaze() { if (!gazeRaf) gazeRaf = requestAnimationFrame(() => { gazeRaf = 0; drawGaze(); }); }
function gazeGo() {
  const v3: any = engine.getViewport('3d');
  if (!v3) return;
  const fp = v3.getCamera().focalPoint as number[];
  MPR_IDS.forEach((id) => {
    const vp: any = engine.getViewport(id);
    const cam = vp.getCamera();
    const n = cam.viewPlaneNormal as number[];
    const d = (fp[0] - cam.focalPoint[0]) * n[0] + (fp[1] - cam.focalPoint[1]) * n[1] + (fp[2] - cam.focalPoint[2]) * n[2];
    vp.setCamera({
      focalPoint: [0, 1, 2].map((i) => cam.focalPoint[i] + n[i] * d),
      position: [0, 1, 2].map((i) => cam.position[i] + n[i] * d),
    });
    vp.render();
  });
  scheduleGaze();
}

function wireUI() {
  const input = $('input-folder') as HTMLInputElement;
  const open = () => input.click();
  $('btn-open').onclick = open;
  $('btn-open-2').onclick = open;
  const zin = $('input-zip') as HTMLInputElement;
  $('btn-zip').onclick = () => zin.click();
  $('btn-zip-2').onclick = () => zin.click();
  $('btn-diag').onclick = async () => {
    let t = '';
    try { t = diag(); } catch (e: any) { t = 'ABA3D 0.7.0\n(error al reunir datos: ' + (e?.message || e) + ')'; }
    const path = await saveDiagnostic(t);
    const box = document.createElement('div');
    box.style.cssText = 'position:fixed;left:50%;top:80px;transform:translateX(-50%);z-index:99999;max-width:720px;background:#2a1a1f;border:1px solid #c0485c;border-radius:8px;padding:14px 16px;color:#ffd9de;font:13px/1.45 sans-serif;white-space:pre-wrap';
    box.textContent = 'DIAGNÓSTICO\n' + t + (path ? '\n\nGuardado en: ' + path : '') + '\n\n(clic para cerrar)';
    box.onclick = () => box.remove();
    document.body.appendChild(box);
  };
  zin.onchange = () => { if (zin.files?.length) openFiles(Array.from(zin.files)); zin.value = ''; };
  $('btn-quit').onclick = () => quitApp();
  $('btn-3d-rot').onclick = () => set3DMode('rotate');
  $('btn-3d-pan').onclick = () => set3DMode('pan');
  $('btn-3d-go').onclick = () => gazeGo();
  $('btn-look').onclick = () => {
    const i = ((look.color === 'gray' ? 0 : 2) + (look.invert ? 1 : 0) + 1) % 4;
    look.color = i < 2 ? 'gray' : 'density'; look.invert = i % 2 === 1; applyLook();
  };
  $('btn-gaze-view').onclick = () => { gazeOn = !gazeOn; $('btn-gaze-view').classList.toggle('active', gazeOn); scheduleGaze(); };
  [TEnums.Events.ANNOTATION_ADDED, TEnums.Events.ANNOTATION_MODIFIED, TEnums.Events.ANNOTATION_REMOVED, TEnums.Events.ANNOTATION_COMPLETED].forEach((ev) => eventTarget.addEventListener(ev as any, scheduleGaze as any));
  $('btn-seg').onclick = () => { segOn = !segOn; applySeg(); };
  $('btn-mar').onclick = () => toggleMar();
  ($('sl-seg') as HTMLInputElement).oninput = (e) => {
    const [lo, hi] = segRange();
    segThr = lo + (Number((e.target as HTMLInputElement).value) / 100) * (hi - lo);
    if (segOn) { setVOI(curVOI); apply3DPreset(($('preset-3d') as HTMLSelectElement).value); }
  };
  ['vp-3d', 'vp-axial', 'vp-coronal', 'vp-sagittal'].forEach((id) => {
    const el = $(id);
    el.addEventListener(Enums.Events.CAMERA_MODIFIED, scheduleGaze as any);
    el.addEventListener(Enums.Events.IMAGE_RENDERED, scheduleGaze as any);
  });
  window.addEventListener('resize', scheduleGaze);
  $('btn-safe').onclick = () => { if (!safe) return; if (safe.isActive()) { safe.hide(); $('btn-safe').classList.remove('active'); } else { safe.show(); $('btn-safe').classList.add('active'); } };
  $('err-close').onclick = () => $('errbox').classList.add('hidden');
  $('err-copy').onclick = () => { navigator.clipboard?.writeText($('errtxt').textContent || ''); toast('Diagnóstico copiado.'); };
  input.onchange = () => { if (input.files?.length) openFiles(Array.from(input.files)); input.value = ''; };
  $('btn-pano').onclick = () => (pano.isActive() ? pano.exit() : pano.enter());

  document.querySelectorAll<HTMLButtonElement>('#toolbar button').forEach((b) => { b.onclick = () => selectTool(b.dataset.tool!); });
  $('btn-reset').onclick = () => { applyPreset('auto'); ($('wl-preset') as HTMLSelectElement).value = 'auto'; resetViews(); };
  $('btn-clear').onclick = () => {
    finishPolyline();
    (csTools as any).annotation?.state?.removeAllAnnotations?.();
    engine.render();
  };
  ($('wl-preset') as HTMLSelectElement).onchange = (e) => applyPreset((e.target as HTMLSelectElement).value as PresetName);
  ($('sl-bright') as HTMLInputElement).oninput = () => {
    if (!stats) return;
    const c = voiToSliders(curVOI).c;
    setVOI(slidersToVOI(Number(($('sl-bright') as HTMLInputElement).value) / 1000, c));
  };
  ($('sl-contrast') as HTMLInputElement).oninput = () => {
    if (!stats) return;
    const t = voiToSliders(curVOI).t;
    setVOI(slidersToVOI(t, Number(($('sl-contrast') as HTMLInputElement).value) / 1000));
  };
  ($('sl-sharp') as HTMLInputElement).oninput = (e) => {
    sharpAmount = (Number((e.target as HTMLInputElement).value) / 100) * 0.8;
    applySharpen();
    pano?.refreshImages();
  };
  ($('preset-3d') as HTMLSelectElement).onchange = (e) => apply3DPreset((e.target as HTMLSelectElement).value);
  ($('shift-3d') as HTMLInputElement).oninput = (e) => shift3D(Number((e.target as HTMLInputElement).value));
  $('btn-shot').onclick = screenshot;

  // Doble clic: maximizar / restaurar una vista
  document.querySelectorAll<HTMLElement>('#grid > .vp').forEach((vp) => {
    vp.addEventListener('dblclick', (ev) => {
      if (pano?.isActive()) return;
      if ((ev.target as HTMLElement).closest('.vp-tools')) return;
      // con la distancia continua el doble clic termina la medida, no maximiza la vista
      if (activeTool === 'Polyline' && vp.id !== 'sec-3d') return;
      const grid = $('grid');
      const single = !grid.classList.contains('single');
      document.querySelectorAll('.vp').forEach((x) => x.classList.remove('max'));
      if (single) vp.classList.add('max');
      grid.classList.toggle('single', single);
      requestAnimationFrame(() => {
        engine.resize(true, false);
        ['axial', 'coronal', 'sagittal', '3d'].forEach((id) => (engine.getViewport(id) as any)?.resetCamera());
        engine.render();
      });
    });
    vp.addEventListener('pointerdown', () => {
      document.querySelectorAll('.vp').forEach((x) => x.classList.remove('active'));
      vp.classList.add('active');
    });
  });

  const keys: Record<string, string> = { w: 'WindowLevel', c: 'Crosshairs', m: 'Pan', z: 'Zoom', d: 'Length', l: 'Polyline', g: 'PlanarRotate', a: 'Angle', v: 'Probe' };
  window.addEventListener('keydown', (e) => {
    const tag = (e.target as HTMLElement).tagName;
    if (tag === 'INPUT' || tag === 'SELECT' || e.ctrlKey || e.metaKey || e.altKey) return;
    const k = e.key.toLowerCase();
    if (k === 'enter' || k === 'escape') { finishPolyline(); return; }
    if (keys[k]) selectTool(keys[k]);
    if (k === 'r') $('btn-reset').click();
  });

  // Arrastrar y soltar (navegador)
  const empty = $('empty');
  window.addEventListener('dragover', (e) => { e.preventDefault(); empty.classList.add('drag'); });
  window.addEventListener('dragleave', () => empty.classList.remove('drag'));
  window.addEventListener('drop', async (e) => {
    e.preventDefault(); empty.classList.remove('drag');
    if (isDesktop) return; // en escritorio lo maneja onNativeDrop
    const items = Array.from(e.dataTransfer?.items || []);
    const files: File[] = [];
    await Promise.all(items.map((it) => {
      const entry = (it as any).webkitGetAsEntry?.();
      return entry ? walkEntry(entry, files) : Promise.resolve();
    }));
    if (files.length) openFiles(files);
  });
}

function walkEntry(entry: any, out: File[]): Promise<void> {
  return new Promise((resolve) => {
    if (entry.isFile) entry.file((f: File) => { out.push(f); resolve(); }, () => resolve());
    else if (entry.isDirectory) {
      const reader = entry.createReader();
      const all: any[] = [];
      const read = () => reader.readEntries(async (batch: any[]) => {
        if (!batch.length) { await Promise.all(all.map((e) => walkEntry(e, out))); resolve(); }
        else { all.push(...batch); read(); }
      }, () => resolve());
      read();
    } else resolve();
  });
}

/** Abre un examen guardado en el archivo (C:\\DATA). Ahí sí se guardan las medidas. */
async function openExam(id: string) {
  try {
    await saveMeasurements();
    setLoading('Abriendo examen guardado…', 0);
    const files = await dataFiles(id, (f) => setLoading('Abriendo examen guardado…', f));
    await openFiles(files, { kind: 'data', id });
  } catch (e: any) {
    console.error(e);
    setLoading(null);
    showError('No se pudo abrir el examen guardado: ' + (e?.message || e));
  }
}

type Origin = { kind: 'external' } | { kind: 'data'; id: string };

async function openFiles(files: File[], origin: Origin = { kind: 'external' }) {
  try {
    if (origin.kind === 'external') await saveMeasurements();
    setLoading('Leyendo archivos DICOM…', 0);
    files = await expandZips(files, (t) => setLoading(t, 0));
    setLoading('Leyendo archivos DICOM…', 0);
    const study = await readStudy(files, (f) => setLoading('Leyendo archivos DICOM…', f));
    const usable = study.series.filter((s) => s.imageIds.length >= 3);
    if (!usable.length) {
      setLoading(null);
      toast('No encontré un volumen DICOM en esa carpeta.');
      return;
    }
    const series = usable.length === 1 ? usable[0] : await pickSeries(usable);
    if (origin.kind === 'data') {
      showPatient(study);
      setSession({ mode: 'none' });
      await loadSeries(series);
      const n = await restoreMeasurements(origin.id, currentRenderId);
      setSession({ mode: 'data', id: origin.id });
      engine.render();
      scheduleGaze();
      if (n) toast(`Examen guardado: ${n} medida${n === 1 ? '' : 's'} recuperada${n === 1 ? '' : 's'}.`, 4000);
      return;
    }
    if (dataEnabled() && study.studyUID) {
      const prev = await findExisting(study, series);
      if (prev) {
        setLoading(null);
        const c = await askChoice('Este examen ya está en el archivo',
          `${study.patientName || 'Paciente sin nombre'} · ${formatDate(study.studyDate)} ya fue guardado. ¿Abrir el examen guardado (con sus medidas) o ver este como examen temporal? En el temporal las medidas no se guardan.`,
          [{ value: 'saved', label: 'Abrir el guardado', primary: true }, { value: 'temp', label: 'Ver este (temporal)' }]);
        if (c === 'saved') { await openExam(prev.id); return; }
        showPatient(study);
        setSession({ mode: 'temp' });
        await loadSeries(series);
        return;
      }
      showPatient(study);
      setSession({ mode: 'temp' });
      await loadSeries(series);
      // copia en segundo plano; al terminar el examen pasa a ser el guardado
      const key = examKey(study, series);
      saveCopy(study, series, (f) => setHintSaving(f))
        .then((id) => {
          if (curKey !== key) return;
          setSession({ mode: 'data', id });
          saveMeasurements();
          toast(`Examen guardado en ${dataRoot()}. Las medidas quedan guardadas con él.`, 5000);
          setHint(HINTS[activeTool] || '');
        })
        .catch((e) => { console.error(e); toast('No se pudo guardar la copia del examen en ' + dataRoot() + ': ' + (e?.message || e), 9000); });
      curKey = key;
      return;
    }
    showPatient(study);
    setSession({ mode: 'temp' });
    await loadSeries(series);
  } catch (e: any) {
    console.error(e);
    setLoading(null);
    showError('No se pudo abrir el estudio: ' + (e?.message || e));
  }
}

function pickSeries(list: SeriesInfo[]): Promise<SeriesInfo> {
  setLoading(null);
  return new Promise((resolve) => {
    const ul = $('series-list');
    ul.innerHTML = '';
    list.forEach((s) => {
      const li = document.createElement('li');
      li.innerHTML = `<b></b><small></small>`;
      li.querySelector('b')!.textContent = s.description;
      li.querySelector('small')!.textContent = `${s.modality} · ${s.imageIds.length} imágenes · ${s.cols}×${s.rows}`;
      li.onclick = () => { $('series-picker').classList.add('hidden'); resolve(s); };
      ul.appendChild(li);
    });
    $('series-picker').classList.remove('hidden');
  });
}

function showPatient(s: StudyInfo) {
  const el = $('patient-info');
  el.innerHTML = '<b></b><br><span></span>';
  el.querySelector('b')!.textContent = s.patientName || 'Paciente sin nombre';
  el.querySelector('span')!.textContent = [s.patientId && `ID ${s.patientId}`, formatDate(s.studyDate), s.studyDescription]
    .filter(Boolean).join(' · ');
  document.title = `${s.patientName || 'Estudio'} — ABA3D Viewer`;
}

let curKey = '';
let currentRenderId = '';
let baseRenderId = '';
let marOn = false;
let marId: string | null = null;
let marBusy = false;

/** Cambia el volumen que muestran los cortes y la 3D, conservando cámaras, ventana y aspecto. */
async function swapRender(id: string) {
  const ids = [...MPR_IDS, '3d'];
  const cams = ids.map((v) => (engine.getViewport(v) as any)?.getCamera());
  await setVolumesForViewports(engine, [{ volumeId: id }], MPR_IDS);
  await setVolumesForViewports(engine, [{ volumeId: id }], ['3d']);
  ids.forEach((v, i) => { try { if (cams[i]) (engine.getViewport(v) as any).setCamera(cams[i]); } catch { /* ignore */ } });
  currentRenderId = id;
  setVOI(curVOI);
  apply3DPreset(($('preset-3d') as HTMLSelectElement).value);
  applyLook();
  engine.render();
  scheduleGaze();
}

/** Botón "Menos metal": atenúa estrías y halo alrededor de implantes, coronas, endodoncias y tornillos. */
async function toggleMar() {
  if (!baseRenderId || !stats || marBusy) return;
  const btn = $('btn-mar');
  if (marOn) {
    marOn = false; btn.classList.remove('active');
    await swapRender(baseRenderId);
    return;
  }
  if (!marId) {
    marBusy = true;
    try {
      const vol: any = cache.getVolume(baseRenderId);
      const data = vol.voxelManager?.getCompleteScalarDataArray?.() ?? vol.getScalarData?.();
      const thr = metalThreshold(stats.min, stats.max, stats.hu);
      setLoading('Reduciendo artefacto de metal…', 0);
      const r = await reduceMetal(data, vol.dimensions, vol.spacing, thr, (f) => setLoading('Reduciendo artefacto de metal…', f));
      setLoading(null);
      if (r.metalVoxels < 30) { toast('No se detectó metal en este estudio.', 4000); return; }
      const id = `aba3d-mar-${Date.now()}`;
      volumeLoader.createLocalVolume(id, {
        metadata: vol.metadata, dimensions: vol.dimensions, spacing: vol.spacing, origin: vol.origin,
        direction: vol.direction, scalarData: r.data,
      } as any);
      marId = id;
    } catch (e: any) {
      console.error(e); setLoading(null);
      toast('No se pudo reducir el artefacto de metal: ' + (e?.message || e), 8000);
      return;
    } finally { marBusy = false; }
  }
  marOn = true; btn.classList.add('active');
  await swapRender(marId);
  toast('Menos metal: se atenuó el ruido alrededor del metal. Es una ayuda de lectura; mide el hueso pegado al metal con el filtro apagado.', 7000);
}
function setHintSaving(f: number) { setHint(`Guardando copia del examen en ${dataRoot()}… ${Math.round(f * 100)}%`); }

async function loadSeries(series: SeriesInfo) {
  curKey = '';
  airway?.reset();
  marOn = false; $('btn-mar').classList.remove('active');
  if (marId) { try { cache.removeVolumeLoadObject(marId); } catch { /* ignore */ } marId = null; }
  (csTools as any).annotation?.state?.removeAllAnnotations?.();
  if (pano?.isActive()) pano.exit();
  setLoading('Preparando volumen…', 0);
  if (currentVolumeId) {
    try { cache.removeVolumeLoadObject(currentVolumeId); } catch { /* ignore */ }
  }
  // libera la memoria del estudio anterior (evita que la 2.ª apertura quede en negro)
  try { await (cache as any).purgeCache?.(); } catch { /* ignore */ }
  const volumeId = `cornerstoneStreamingImageVolume:aba3d-${Date.now()}`;
  currentVolumeId = volumeId;
  const volume: any = await volumeLoader.createAndCacheVolume(volumeId, { imageIds: series.imageIds });

  let loaded = 0;
  const total = series.imageIds.length;
  const onImg = () => { loaded++; setLoading('Cargando cortes…', loaded / total); };
  eventTarget.addEventListener(Enums.Events.IMAGE_LOADED, onImg);

  await new Promise<void>((resolve) => { volume.load(() => resolve()); });
  eventTarget.removeEventListener(Enums.Events.IMAGE_LOADED, onImg);

  // Estadística del volumen: base del contraste automático, del 3D y de la panorámica
  const data = volume.voxelManager?.getCompleteScalarDataArray?.() ?? volume.getScalarData?.();
  stats = computeStats(data);
  if (!data || stats.max === stats.min) {
    setLoading(null);
    showError('El volumen se cargó vacío: no se pudieron decodificar los cortes (posible falta de memoria o formato de compresión no soportado).\n' + diag(volume, series));
    return;
  }
  geom = geomFromVolume(volume, data, stats.min);
  thr3D = stats.hu ? Math.max(300, Math.min(700, stats.p(0.9))) : stats.p(0.88);
  segThr = segDefault();
  { const [lo, hi] = segRange(); ($('sl-seg') as HTMLInputElement).value = String(Math.round(((segThr - lo) / (hi - lo)) * 100)); }
  pano?.reset();
  if (safe?.isActive()) safe.reset();

  // Estudios muy grandes (p. ej. 640×640×768): la GPU de un notebook no los dibuja. Se muestran a menor
  // resolución; la panorámica y las mediciones de la panorámica siguen usando el volumen completo.
  const nvox = geom.dims[0] * geom.dims[1] * geom.dims[2];
  const forced = Number(new URLSearchParams(location.search).get('dec')) || 0;
  const f = forced || (nvox > 700e6 ? 3 : nvox > 150e6 ? 2 : 1);
  let renderId = volumeId;
  if (localVolumeId) { try { cache.removeVolumeLoadObject(localVolumeId); } catch { /* ignore */ } localVolumeId = null; }
  if (f > 1) {
    setLoading('Preparando vista de alta velocidad…', 0);
    await new Promise((r) => setTimeout(r, 30));
    const dec = decimateData(data, geom.dims, f);
    const half = geom.ax.map((a, i) => a.map((x) => x * 0.5 * geom!.spacing[i] * (f - 1)));
    const origin = [0, 1, 2].map((c) => geom!.origin[c] + half[0][c] + half[1][c] + half[2][c]) as any;
    renderId = `aba3d-render-${Date.now()}`;
    volumeLoader.createLocalVolume(renderId, {
      metadata: volume.metadata,
      dimensions: dec.dims,
      spacing: geom.spacing.map((s) => s * f) as any,
      origin,
      direction: volume.direction,
      scalarData: dec.data,
    } as any);
    localVolumeId = renderId;
    decimated = f;
  } else decimated = 1;
  currentRenderId = renderId;
  baseRenderId = renderId;
  await setVolumesForViewports(engine, [{ volumeId: renderId }], MPR_IDS);

  ($('wl-preset') as HTMLSelectElement).value = 'auto';
  setVOI(presetVOI('auto', stats));

  try {
    await setVolumesForViewports(engine, [{ volumeId: renderId }], ['3d']);
    apply3DPreset(($('preset-3d') as HTMLSelectElement).value);
  } catch (e: any) {
    console.error(e);
    showError('La vista 3D no pudo iniciarse (las vistas de cortes siguen disponibles): ' + (e?.message || e) + '\n' + diag(volume, series));
  }

  $('empty').classList.add('hidden');
  setLoading(null);
  resetViews();
  // Cornerstone termina de dibujar de forma asíncrona: se vuelve a fijar nuestra ventana
  setTimeout(() => { applyLook(); scheduleGaze(); }, 200);
  setTimeout(() => stats && setVOI(presetVOI(($('wl-preset') as HTMLSelectElement).value as PresetName, stats)), 250);
  setTimeout(() => { stats && setVOI(presetVOI(($('wl-preset') as HTMLSelectElement).value as PresetName, stats)); applyLook(); scheduleGaze(); }, 900);
  MPR_IDS.concat(['3d']).forEach((id) => setTimeout(() => probe(id), 1500));
  // Autocomprobación: si el corte axial sigue negro, se prueba con la ventana completa y se avisa
  setTimeout(() => { try { saveDiagnostic(diag()); } catch { /* ignore */ } }, 3000);
  setTimeout(() => {
    if (!stats || (lastBright['axial'] ?? 99) >= 2) return;
    setVOI({ lower: stats.min, upper: stats.max });
    setTimeout(() => {
      probe('axial');
      if ((lastBright['axial'] ?? 99) < 2) { safe?.show(); $('btn-safe').classList.add('active'); toast('La tarjeta gráfica no dibuja las vistas normales: se activó el MODO SEGURO.', 9000); }
      else toast('Se ajustó la ventana a todo el rango del estudio.', 5000);
    }, 800);
  }, 2200);
  if (decimated > 1) toast(`Estudio muy grande: las vistas se muestran a 1/${decimated} de resolución para que la tarjeta gráfica pueda dibujarlas. La panorámica usa la resolución completa.`, 9000);
  else toast(`${total} cortes cargados. Rueda: recorrer cortes · doble clic: ampliar una vista · botón "Panorámica": reconstrucción panorámica`, 6500);
}

const lastBright: Record<string, number> = {};
function probe(id: string) {
  try {
    const vp: any = engine.getViewport(id);
    const src: HTMLCanvasElement = vp.getCanvas();
    const t = document.createElement('canvas'); t.width = 24; t.height = 24;
    const x = t.getContext('2d', { willReadFrequently: true })!;
    x.drawImage(src, 0, 0, 24, 24);
    const d = x.getImageData(0, 0, 24, 24).data;
    let s = 0; for (let i = 0; i < d.length; i += 4) s += (d[i] + d[i + 1] + d[i + 2]) / 3;
    lastBright[id] = Math.round(s / 576);
  } catch { lastBright[id] = -1; }
}

function diag(volume?: any, series?: SeriesInfo): string {
  const L: string[] = ['ABA3D 0.7.0'];
  try {
    const c = document.createElement('canvas');
    const gl: any = c.getContext('webgl2');
    if (!gl) L.push('WebGL2: NO disponible');
    else {
      const ext = gl.getExtension('WEBGL_debug_renderer_info');
      L.push('GPU: ' + (ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER)));
      L.push('MAX_3D_TEXTURE_SIZE: ' + gl.getParameter(gl.MAX_3D_TEXTURE_SIZE));
    }
  } catch { /* ignore */ }
  if (volume?.dimensions) L.push('Volumen: ' + volume.dimensions.join('×') + ' · espaciado ' + (volume.spacing || []).map((x: number) => x.toFixed(3)).join('/'));
  if (series) L.push(`Serie: ${series.imageIds.length} cortes, ${series.cols}×${series.rows}`);
  if (stats) L.push(`Valores: min ${stats.min}, max ${stats.max}, p30 ${stats.p(0.3)}, p90 ${stats.p(0.9)}, p99.5 ${stats.p(0.995)}, HU ${stats.hu}`);
  L.push(`Reducción de resolución: 1/${decimated}`);
  L.push(`Ventana: ${Math.round(curVOI.lower)} a ${Math.round(curVOI.upper)} · nitidez ${sharpAmount.toFixed(2)}`);
  L.push('Brillo medio dibujado (0-255): ' + Object.entries(lastBright).map(([k, v]) => `${k} ${v}`).join(', '));
  try { L.push('Caché: ' + Math.round((cache as any).getCacheSize() / 1048576) + ' MB de ' + Math.round((cache as any).getMaxCacheSize() / 1048576)); } catch { /* ignore */ }
  return L.join('\n');
}

function showError(msg: string) {
  try { saveDiagnostic(msg + '\n' + diag()); } catch { /* ignore */ }
  $('errtxt').textContent = msg + (msg.includes('GPU:') ? '' : '\n' + diag());
  $('errbox').classList.remove('hidden');
}

window.addEventListener('webglcontextlost', (e) => {
  e.preventDefault();
  showError('La tarjeta gráfica interrumpió el dibujo (contexto WebGL perdido). Cierra y vuelve a abrir el programa; si se repite con este estudio, copia el diagnóstico y envíamelo.');
}, true);
window.addEventListener('unhandledrejection', (e) => { console.error(e.reason); showError('Error inesperado: ' + ((e.reason as any)?.message || e.reason)); });

let preset3D = 'Dental';
let thr3D = 400;

function dentalTF(vp: any, thr: number) {
  const actor = vp?.getDefaultActor?.()?.actor;
  if (!actor || !stats) return;
  const prop = actor.getProperty();
  const c = prop.getRGBTransferFunction(0);
  const o = prop.getScalarOpacity(0);
  const span = Math.max(500, stats.max - thr);
  const lo = stats.min, hi = stats.max;
  c.removeAllPoints();
  c.addRGBPoint(lo, 0, 0, 0);
  c.addRGBPoint(thr, 0.55, 0.27, 0.16);
  c.addRGBPoint(thr + span * 0.18, 0.86, 0.62, 0.36);
  c.addRGBPoint(thr + span * 0.45, 0.97, 0.92, 0.82);
  c.addRGBPoint(hi, 1, 1, 1);
  o.removeAllPoints();
  o.addPoint(lo, 0);
  o.addPoint(thr, 0);
  o.addPoint(thr + span * 0.12, 0.25);
  o.addPoint(thr + span * 0.35, 0.75);
  o.addPoint(hi, 0.9);
  prop.setShade(true);
  prop.setAmbient(0.25); prop.setDiffuse(0.8); prop.setSpecular(0.25); prop.setSpecularPower(12);
  vp.render();
}

function colorTF(vp: any, thr: number) {
  const actor = vp?.getDefaultActor?.()?.actor;
  if (!actor || !stats) return;
  const prop = actor.getProperty();
  const c = prop.getRGBTransferFunction(0), o = prop.getScalarOpacity(0);
  const lo = stats.min, hi = stats.max, span = Math.max(500, hi - thr);
  const pts: [number, number, number, number, number][] = [
    [lo, 0, 0, 0.2, 0],
    [thr - span * 0.35, 0.1, 0.3, 0.8, 0],
    [thr, 0.1, 0.7, 0.7, 0.05],
    [thr + span * 0.1, 0.4, 0.85, 0.3, 0.25],
    [thr + span * 0.3, 0.98, 0.85, 0.2, 0.6],
    [thr + span * 0.6, 0.98, 0.45, 0.15, 0.85],
    [hi, 1, 0.1, 0.1, 0.95],
  ];
  c.removeAllPoints(); o.removeAllPoints();
  pts.forEach(([x, r, g, b, a]) => { c.addRGBPoint(x, r, g, b); o.addPoint(x, a); });
  prop.setShade(true);
  prop.setAmbient(0.25); prop.setDiffuse(0.8); prop.setSpecular(0.2); prop.setSpecularPower(12);
  vp.render();
}

function segTF(vp: any, thr: number) {
  const actor = vp?.getDefaultActor?.()?.actor;
  if (!actor || !stats) return;
  const prop = actor.getProperty();
  const c = prop.getRGBTransferFunction(0), o = prop.getScalarOpacity(0);
  const lo = stats.min, hi = Math.max(stats.max, thr + 10), band = Math.max(20, (hi - thr) * 0.04);
  c.removeAllPoints(); o.removeAllPoints();
  c.addRGBPoint(lo, 0, 0, 0);
  c.addRGBPoint(thr, 0.93, 0.88, 0.75);
  c.addRGBPoint(thr + (hi - thr) * 0.6, 1, 0.97, 0.92);
  c.addRGBPoint(hi, 0.72, 0.8, 0.92);
  o.addPoint(lo, 0); o.addPoint(thr - 1, 0); o.addPoint(thr + band, 1); o.addPoint(hi, 1);
  prop.setShade(true);
  prop.setAmbient(0.3); prop.setDiffuse(0.8); prop.setSpecular(0.4); prop.setSpecularPower(20);
  vp.render();
}

function apply3DPreset(name: string) {
  preset3D = name;
  const vp: any = engine.getViewport('3d');
  if (!vp || !currentVolumeId) return;
  ($('shift-3d') as HTMLInputElement).value = '0';
  lastShift = 0;
  if (segOn) segTF(vp, segThr);
  else if (name === 'Dental') dentalTF(vp, thr3D);
  else if (name === 'Colores') colorTF(vp, thr3D);
  else { vp.setProperties({ preset: name }); vp.render(); }
}

let lastShift = 0;
function shift3D(value: number) {
  const vp: any = engine.getViewport('3d');
  if (segOn) return;
  if (preset3D === 'Dental') { dentalTF(vp, thr3D + value); return; }
  if (preset3D === 'Colores') { colorTF(vp, thr3D + value); return; }
  const actor = vp?.getDefaultActor?.()?.actor;
  if (!actor) return;
  const delta = value - lastShift;
  lastShift = value;
  const prop = actor.getProperty();
  const ofun = prop.getScalarOpacity(0);
  const cfun = prop.getRGBTransferFunction(0);
  const shiftFn = (fn: any, stride: number) => {
    const n = fn.getSize();
    const vals: number[][] = [];
    for (let i = 0; i < n; i++) { const v = new Array(stride).fill(0); fn.getNodeValue(i, v); vals.push(v); }
    fn.removeAllPoints();
    vals.forEach((v) => {
      v[0] += delta;
      if (stride === 4) fn.addPointLong(v[0], v[1], v[2], v[3]);
      else fn.addRGBPointLong(v[0], v[1], v[2], v[3], v[4], v[5]);
    });
  };
  try { shiftFn(ofun, 4); shiftFn(cfun, 6); } catch (e) { console.warn(e); }
  vp.render();
}

function resetViews() {
  if (!currentVolumeId) return;
  MPR_IDS.forEach((id) => {
    const vp: any = engine.getViewport(id);
    vp.resetCamera();
  });
  if (stats) setVOI(curVOI); // resetCamera puede devolver la ventana por defecto de Cornerstone
  const v3: any = engine.getViewport('3d');
  v3.resetCamera();
  const cam = v3.getCamera();
  // vista frontal del paciente
  const fp = cam.focalPoint;
  const d = Math.hypot(cam.position[0] - fp[0], cam.position[1] - fp[1], cam.position[2] - fp[2]);
  v3.setCamera({ position: [fp[0], fp[1] - d, fp[2]], viewUp: [0, 0, 1], focalPoint: fp });
  v3.resetCamera();
  engine.render();
}

function screenshot() {
  const active = document.querySelector('.vp.active .vp-el') || document.querySelector('#vp-axial');
  const canvas = active?.querySelector('canvas') as HTMLCanvasElement | null;
  if (!canvas) return;
  engine.render();
  requestAnimationFrame(async () => {
    const name = `ABA3D-captura-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.png`;
    const where = await saveCanvasPNG(canvas, name);
    toast(where ? `Captura guardada en: ${where}` : 'No se pudo guardar la captura.', 5000);
  });
}

(window as any).__aba3d = {
  csTools, getRenderingEngine, openFiles, selectTool, applyPreset,
  get preset3D() { return preset3D; },
  get stats() { return stats; }, get geom() { return geom; }, get voi() { return curVOI; },
  get pano() { return pano; },
};

boot().catch((e) => {
  console.error(e);
  toast('No se pudo iniciar el visor: ' + (e?.message || e), 10000);
});
