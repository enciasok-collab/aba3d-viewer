import './style.css';
import {
  init as csInit, RenderingEngine, Enums, volumeLoader, setVolumesForViewports, cache, getRenderingEngine, eventTarget,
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

const HINTS: Record<string, string> = {
  WindowLevel: 'Contraste: arrastra con el botón izquierdo (arriba/abajo = brillo · izquierda/derecha = contraste).',
  Crosshairs: 'Cruz: haz clic en cualquier plano y los otros dos se mueven a ese punto.',
  Pan: 'Mover: arrastra la imagen con el botón izquierdo.',
  Zoom: 'Zoom: arrastra hacia arriba/abajo con el botón izquierdo (o rueda presionada = mover, botón derecho = zoom).',
  Length: 'Distancia: clic en el punto inicial y clic en el punto final (o arrastra). Úsala en Axial, Coronal o Sagital.',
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
  applyTool('WindowLevel');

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

  // Aviso con el resultado de cada medición
  eventTarget.addEventListener(TEnums.Events.ANNOTATION_COMPLETED, ((e: any) => {
    const st = e.detail?.annotation?.data?.cachedStats;
    const first: any = st && Object.values(st)[0];
    if (!first) return;
    if (first.length != null) toast(`Distancia: ${Number(first.length).toFixed(1)} mm`, 3000);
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
    voi: () => curVOI,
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

  safe = initSafe($('stage'), () => geom, () => curVOI);
  wireUI();
  new ResizeObserver(() => engine.resize(true, false)).observe($('grid'));
  setHint(HINTS.WindowLevel);
  applySharpen();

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

/** Deja activa solo la herramienta pedida en el botón izquierdo ('none' = ninguna). */
function applyTool(name: string) {
  const mpr = ToolGroupManager.getToolGroup(MPR_GROUP);
  if (!mpr) return;
  mpr.setToolDisabled('Crosshairs');
  ['WindowLevel', 'Length', 'Angle', 'Probe'].forEach((n) => mpr.setToolPassive(n));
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
  if (['Length', 'Angle', 'Probe'].includes(name)) toast(HINTS[name], 4500);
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
function setVOI(v: VOI, exceptId?: string) {
  if (!(Number.isFinite(v.lower) && Number.isFinite(v.upper) && v.upper > v.lower) && stats) v = { lower: stats.min, upper: stats.max > stats.min ? stats.max : stats.min + 1 };
  curVOI = v;
  settingVOI = true;
  try {
    MPR_IDS.filter((id) => id !== exceptId).forEach((id) => (engine.getViewport(id) as any)?.setProperties({ voiRange: v }));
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
    try { t = diag(); } catch (e: any) { t = 'ABA3D 0.2.2\n(error al reunir datos: ' + (e?.message || e) + ')'; }
    const path = await saveDiagnostic(t);
    const box = document.createElement('div');
    box.style.cssText = 'position:fixed;left:50%;top:80px;transform:translateX(-50%);z-index:99999;max-width:720px;background:#2a1a1f;border:1px solid #c0485c;border-radius:8px;padding:14px 16px;color:#ffd9de;font:13px/1.45 sans-serif;white-space:pre-wrap';
    box.textContent = 'DIAGNÓSTICO\n' + t + (path ? '\n\nGuardado en: ' + path : '') + '\n\n(clic para cerrar)';
    box.onclick = () => box.remove();
    document.body.appendChild(box);
  };
  zin.onchange = () => { if (zin.files?.length) openFiles(Array.from(zin.files)); zin.value = ''; };
  $('btn-quit').onclick = () => quitApp();
  $('btn-safe').onclick = () => { if (!safe) return; if (safe.isActive()) { safe.hide(); $('btn-safe').classList.remove('active'); } else { safe.show(); $('btn-safe').classList.add('active'); } };
  $('err-close').onclick = () => $('errbox').classList.add('hidden');
  $('err-copy').onclick = () => { navigator.clipboard?.writeText($('errtxt').textContent || ''); toast('Diagnóstico copiado.'); };
  input.onchange = () => { if (input.files?.length) openFiles(Array.from(input.files)); input.value = ''; };
  $('btn-pano').onclick = () => (pano.isActive() ? pano.exit() : pano.enter());

  document.querySelectorAll<HTMLButtonElement>('#toolbar button').forEach((b) => { b.onclick = () => selectTool(b.dataset.tool!); });
  $('btn-reset').onclick = () => { applyPreset('auto'); ($('wl-preset') as HTMLSelectElement).value = 'auto'; resetViews(); };
  $('btn-clear').onclick = () => {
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

  const keys: Record<string, string> = { w: 'WindowLevel', c: 'Crosshairs', m: 'Pan', z: 'Zoom', d: 'Length', a: 'Angle', v: 'Probe' };
  window.addEventListener('keydown', (e) => {
    const tag = (e.target as HTMLElement).tagName;
    if (tag === 'INPUT' || tag === 'SELECT' || e.ctrlKey || e.metaKey || e.altKey) return;
    const k = e.key.toLowerCase();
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

async function openFiles(files: File[]) {
  try {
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
    showPatient(study);
    const series = usable.length === 1 ? usable[0] : await pickSeries(usable);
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

async function loadSeries(series: SeriesInfo) {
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
  setTimeout(() => stats && setVOI(presetVOI(($('wl-preset') as HTMLSelectElement).value as PresetName, stats)), 250);
  setTimeout(() => stats && setVOI(presetVOI(($('wl-preset') as HTMLSelectElement).value as PresetName, stats)), 900);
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
  const L: string[] = ['ABA3D 0.2.5'];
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
