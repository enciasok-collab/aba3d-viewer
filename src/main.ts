import './style.css';
import {
  init as csInit, RenderingEngine, Enums, volumeLoader, setVolumesForViewports, cache, getRenderingEngine, metaData, eventTarget,
} from '@cornerstonejs/core';
import * as csTools from '@cornerstonejs/tools';
import dicomImageLoader from '@cornerstonejs/dicom-image-loader';
import { readStudy, formatDate, type StudyInfo, type SeriesInfo } from './loader';
import { autoloadFiles, droppedPathsToFiles, onNativeDrop, isDesktop } from './native';

const {
  ToolGroupManager, WindowLevelTool, PanTool, ZoomTool, StackScrollTool, LengthTool, AngleTool, ProbeTool,
  CrosshairsTool, TrackballRotateTool, OrientationMarkerTool, Enums: TEnums,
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

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
let engine: RenderingEngine;
let currentVolumeId: string | null = null;
let activeTool = 'WindowLevel';
let baseVOI: { lower: number; upper: number } | null = null;
let dataRange: { min: number; max: number } | null = null;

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

async function boot() {
  await csInit();
  dicomImageLoader.init({ maxWebWorkers: Math.max(1, Math.min(6, (navigator.hardwareConcurrency || 2) - 1)) });
  csTools.init();

  [WindowLevelTool, PanTool, ZoomTool, StackScrollTool, LengthTool, AngleTool, ProbeTool, CrosshairsTool,
    TrackballRotateTool, OrientationMarkerTool].forEach((T) => T && csTools.addTool(T));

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

  // Grupo MPR
  const mpr = ToolGroupManager.createToolGroup(MPR_GROUP);
  MPR_IDS.forEach((id) => mpr.addViewport(id, RE_ID));
  ['WindowLevel', 'Pan', 'Zoom', 'StackScroll', 'Length', 'Angle', 'Probe'].forEach((n) => mpr.addTool(n));
  mpr.addTool('Crosshairs', {
    getReferenceLineColor: (vpId: string) => ({ axial: '#e9c46a', coronal: '#2ec4b6', sagittal: '#e76f51' } as any)[vpId] || '#fff',
    getReferenceLineControllable: () => true,
    getReferenceLineDraggableRotatable: () => true,
    getReferenceLineSlabThicknessControlsOn: () => false,
  });
  mpr.setToolActive('StackScroll', { bindings: [{ mouseButton: MouseBindings.Wheel }] });
  mpr.setToolActive('Pan', { bindings: [{ mouseButton: MouseBindings.Auxiliary }] });
  mpr.setToolActive('Zoom', { bindings: [{ mouseButton: MouseBindings.Secondary }] });
  ['Length', 'Angle', 'Probe'].forEach((n) => mpr.setToolPassive(n));
  mpr.setToolActive('WindowLevel', { bindings: [{ mouseButton: MouseBindings.Primary }] });

  // Grupo 3D
  const g3 = ToolGroupManager.createToolGroup(G3D);
  g3.addViewport('3d', RE_ID);
  ['TrackballRotate', 'Zoom', 'Pan'].forEach((n) => g3.addTool(n));
  g3.setToolActive('TrackballRotate', { bindings: [{ mouseButton: MouseBindings.Primary }] });
  g3.setToolActive('Zoom', { bindings: [{ mouseButton: MouseBindings.Secondary }, { mouseButton: MouseBindings.Wheel }] });
  g3.setToolActive('Pan', { bindings: [{ mouseButton: MouseBindings.Auxiliary }] });
  if (OrientationMarkerTool) {
    try { g3.addTool('OrientationMarker', { overlayMarkerType: 1 }); g3.setToolEnabled('OrientationMarker'); } catch { /* opcional */ }
  }

  wireUI();
  new ResizeObserver(() => engine.resize(true, false)).observe($('grid'));

  // Modo pendrive: si hay un estudio junto al ejecutable, se abre solo.
  if (isDesktop) {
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

function selectTool(name: string) {
  const mpr = ToolGroupManager.getToolGroup(MPR_GROUP);
  if (!mpr) return;
  if (activeTool === 'Crosshairs' && name !== 'Crosshairs') mpr.setToolDisabled('Crosshairs');
  else if (['Length', 'Angle', 'Probe'].includes(activeTool) || activeTool === 'WindowLevel') mpr.setToolPassive(activeTool);
  else if (activeTool === 'Pan') mpr.setToolActive('Pan', { bindings: [{ mouseButton: MouseBindings.Auxiliary }] });
  else if (activeTool === 'Zoom') mpr.setToolActive('Zoom', { bindings: [{ mouseButton: MouseBindings.Secondary }] });

  if (name === 'Pan') mpr.setToolActive('Pan', { bindings: [{ mouseButton: MouseBindings.Primary }, { mouseButton: MouseBindings.Auxiliary }] });
  else if (name === 'Zoom') mpr.setToolActive('Zoom', { bindings: [{ mouseButton: MouseBindings.Primary }, { mouseButton: MouseBindings.Secondary }] });
  else mpr.setToolActive(name, { bindings: [{ mouseButton: MouseBindings.Primary }] });
  activeTool = name;
  document.querySelectorAll('#toolbar button').forEach((b) => b.classList.toggle('active', (b as HTMLElement).dataset.tool === name));
}

function wireUI() {
  const input = $('input-folder') as HTMLInputElement;
  const open = () => input.click();
  $('btn-open').onclick = open;
  $('btn-open-2').onclick = open;
  input.onchange = () => { if (input.files?.length) openFiles(Array.from(input.files)); input.value = ''; };

  document.querySelectorAll<HTMLButtonElement>('#toolbar button').forEach((b) => { b.onclick = () => selectTool(b.dataset.tool!); });
  $('btn-reset').onclick = resetViews;
  $('btn-clear').onclick = () => {
    const ann = (csTools as any).annotation;
    ann?.state?.removeAllAnnotations?.();
    engine.render();
  };
  ($('wl-preset') as HTMLSelectElement).onchange = (e) => {
    const s = e.target as HTMLSelectElement;
    applyPreset(s.value); s.value = '';
  };
  ($('preset-3d') as HTMLSelectElement).onchange = (e) => apply3DPreset((e.target as HTMLSelectElement).value);
  ($('shift-3d') as HTMLInputElement).oninput = (e) => shift3D(Number((e.target as HTMLInputElement).value));
  $('btn-shot').onclick = screenshot;

  // Doble clic: maximizar / restaurar una vista
  document.querySelectorAll<HTMLElement>('.vp').forEach((vp) => {
    vp.addEventListener('dblclick', (ev) => {
      if ((ev.target as HTMLElement).closest('.vp-tools')) return;
      const grid = $('grid');
      const single = !grid.classList.contains('single');
      document.querySelectorAll('.vp').forEach((x) => x.classList.remove('max'));
      if (single) vp.classList.add('max');
      grid.classList.toggle('single', single);
      requestAnimationFrame(() => engine.resize(true, false));
    });
    vp.addEventListener('pointerdown', () => {
      document.querySelectorAll('.vp').forEach((x) => x.classList.remove('active'));
      vp.classList.add('active');
    });
  });

  const keys: Record<string, string> = { w: 'WindowLevel', c: 'Crosshairs', m: 'Pan', z: 'Zoom', d: 'Length', a: 'Angle', v: 'Probe' };
  window.addEventListener('keydown', (e) => {
    if ((e.target as HTMLElement).tagName === 'INPUT') return;
    const k = e.key.toLowerCase();
    if (keys[k]) selectTool(keys[k]);
    if (k === 'r') resetViews();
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

async function openFiles(files: File[]) {
  try {
    setLoading('Leyendo archivos DICOM…', 0);
    const study = await readStudy(files, (f) => setLoading('Leyendo archivos DICOM…', f));
    const usable = study.series.filter((s) => s.imageIds.length >= 3);
    if (!usable.length) {
      setLoading(null);
      toast('No encontré un volumen DICOM en esa carpeta.');
      return;
    }
    showPatient(study);
    const series = usable.length === 1 ? usable[0] : await pickSeries(usable);
    await loadSeries(series);
  } catch (e: any) {
    console.error(e);
    setLoading(null);
    toast('Error al abrir el estudio: ' + (e?.message || e), 7000);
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

async function loadSeries(series: SeriesInfo) {
  setLoading('Preparando volumen…', 0);
  if (currentVolumeId) {
    try { cache.removeVolumeLoadObject(currentVolumeId); } catch { /* ignore */ }
  }
  const volumeId = `cornerstoneStreamingImageVolume:aba3d-${Date.now()}`;
  currentVolumeId = volumeId;
  const volume: any = await volumeLoader.createAndCacheVolume(volumeId, { imageIds: series.imageIds });

  let loaded = 0;
  const total = series.imageIds.length;
  const onImg = () => { loaded++; setLoading('Cargando cortes…', loaded / total); };
  eventTarget.addEventListener(Enums.Events.IMAGE_LOADED, onImg);

  await new Promise<void>((resolve) => {
    volume.load(() => resolve());
    setVolumesForViewports(engine, [{ volumeId }], MPR_IDS);
  });
  eventTarget.removeEventListener(Enums.Events.IMAGE_LOADED, onImg);

  computeRange(volume);
  thr3D = estimateBoneThreshold(volume);
  baseVOI = initialVOI(volume, series.imageIds[0]);
  MPR_IDS.forEach((id) => (engine.getViewport(id) as any).setProperties({ voiRange: baseVOI }));

  await setVolumesForViewports(engine, [{ volumeId }], ['3d']);
  apply3DPreset(($('preset-3d') as HTMLSelectElement).value);

  $('empty').classList.add('hidden');
  setLoading(null);
  resetViews();
  toast(`${total} cortes cargados. Rueda: recorrer · botón derecho: zoom · rueda presionada: mover · doble clic: ampliar vista`, 6000);
}

function computeRange(volume: any) {
  try {
    const data = volume.voxelManager?.getCompleteScalarDataArray?.() ?? volume.getScalarData?.();
    if (!data) return;
    let min = Infinity, max = -Infinity;
    const step = Math.max(1, Math.floor(data.length / 2_000_000));
    for (let i = 0; i < data.length; i += step) { const x = data[i]; if (x < min) min = x; if (x > max) max = x; }
    dataRange = { min, max };
  } catch { dataRange = null; }
}

function initialVOI(_volume: any, firstId: string) {
  try {
    const m: any = metaData.get('voiLutModule', firstId);
    const wc = Array.isArray(m?.windowCenter) ? m.windowCenter[0] : m?.windowCenter;
    const ww = Array.isArray(m?.windowWidth) ? m.windowWidth[0] : m?.windowWidth;
    if (Number.isFinite(wc) && Number.isFinite(ww) && ww > 1) return { lower: wc - ww / 2, upper: wc + ww / 2 };
  } catch { /* sin ventana en el archivo */ }
  if (dataRange) {
    const span = dataRange.max - dataRange.min;
    return { lower: dataRange.min + span * 0.12, upper: dataRange.max - span * 0.08 };
  }
  return { lower: -500, upper: 2500 };
}

function applyPreset(p: string) {
  if (!currentVolumeId || !p) return;
  let r = baseVOI!;
  const hu = !dataRange || dataRange.min < -200; // datos en escala tipo HU
  if (p === 'dental') r = hu ? { lower: -600, upper: 3400 } : r;
  if (p === 'bone') r = hu ? { lower: -300, upper: 1900 } : r;
  if (p === 'soft') r = hu ? { lower: -160, upper: 240 } : r;
  if (p === 'auto') r = baseVOI!;
  MPR_IDS.forEach((id) => (engine.getViewport(id) as any).setProperties({ voiRange: r }));
  engine.render();
}

let preset3D = 'Dental';
let thr3D = 400;

/** Umbral inicial para hueso/dientes: percentil alto del volumen (sirve con y sin HU). */
function estimateBoneThreshold(volume: any) {
  try {
    const data = volume.voxelManager?.getCompleteScalarDataArray?.() ?? volume.getScalarData?.();
    const step = Math.max(1, Math.floor(data.length / 400_000));
    const sample: number[] = [];
    for (let i = 0; i < data.length; i += step) sample.push(data[i]);
    sample.sort((a, b) => a - b);
    const p = (q: number) => sample[Math.min(sample.length - 1, Math.floor(q * sample.length))];
    const hu = p(0.02) < -500;
    // en HU el hueso cortical parte ~400; si no hay HU se usa el percentil 88
    return hu ? Math.max(300, Math.min(700, p(0.9))) : p(0.88);
  } catch { return 400; }
}

function dentalTF(vp: any, thr: number) {
  const actor = vp?.getDefaultActor?.()?.actor;
  if (!actor) return;
  const prop = actor.getProperty();
  const c = prop.getRGBTransferFunction(0);
  const o = prop.getScalarOpacity(0);
  const span = dataRange ? Math.max(500, (dataRange.max - thr)) : 2500;
  const lo = dataRange?.min ?? -1000, hi = dataRange?.max ?? 4000;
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

function apply3DPreset(name: string) {
  preset3D = name;
  const vp: any = engine.getViewport('3d');
  if (!vp || !currentVolumeId) return;
  ($('shift-3d') as HTMLInputElement).value = '0';
  lastShift = 0;
  if (name === 'Dental') dentalTF(vp, thr3D);
  else { vp.setProperties({ preset: name }); vp.render(); }
}

let lastShift = 0;
function shift3D(value: number) {
  const vp: any = engine.getViewport('3d');
  if (preset3D === 'Dental') { dentalTF(vp, thr3D + value); return; }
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
    if (baseVOI) vp.setProperties({ voiRange: baseVOI });
  });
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
  requestAnimationFrame(() => {
    const a = document.createElement('a');
    a.href = canvas.toDataURL('image/png');
    a.download = `ABA3D-captura-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.png`;
    a.click();
  });
}

(window as any).__aba3d = { getRenderingEngine, openFiles, selectTool, applyPreset, get preset3D() { return preset3D; } };

boot().catch((e) => {
  console.error(e);
  toast('No se pudo iniciar el visor: ' + (e?.message || e), 10000);
});
