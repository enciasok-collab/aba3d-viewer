// Archivo de exámenes en C:\DATA: copia de los DICOM vistos, listado de inicio y medidas guardadas.
import * as csTools from '@cornerstonejs/tools';
import { eventTarget } from '@cornerstonejs/core';
import { dataInfo, dataList, dataWrite, dataReadText, dataDelete, type ExamMeta } from './native';
import { formatDate, type StudyInfo, type SeriesInfo } from './loader';

const T: any = csTools;
const $ = (id: string) => document.getElementById(id) as HTMLElement;

export type Session = { mode: 'none' } | { mode: 'data'; id: string } | { mode: 'temp' };
let session: Session = { mode: 'none' };
let enabled = false;
let root = '';
let suspendSave = false;

export function getSession() { return session; }
export function setSession(s: Session) { session = s; renderBadge(); }
export function dataEnabled() { return enabled; }
export function dataRoot() { return root; }

export async function initExams(onOpen: (id: string) => void) {
  const info = await dataInfo();
  enabled = info.enabled;
  root = info.root;
  openHandler = onOpen;
  if (!enabled) return;
  $('btn-exams').classList.remove('hidden');
  $('btn-exams').onclick = () => showStart();
  // guardar medidas cuando cambian (solo en exámenes del archivo)
  const ev = T.Enums.Events;
  [ev.ANNOTATION_COMPLETED, ev.ANNOTATION_MODIFIED, ev.ANNOTATION_REMOVED].forEach((e: string) =>
    eventTarget.addEventListener(e, () => scheduleSave()));
  await renderList();
}

let openHandler: (id: string) => void = () => {};

// ------------------------------------------------------------------ claves e identificadores
export function examKey(study: StudyInfo, series: SeriesInfo) { return `${study.studyUID}|${series.uid}`; }
function hash(s: string) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return h.toString(16).padStart(8, '0');
}
function clean(s: string) { return s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^A-Za-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40); }
function examId(study: StudyInfo, series: SeriesInfo) {
  return [study.studyDate || 'sinfecha', clean(study.patientName) || 'paciente', hash(examKey(study, series))].join('_');
}

export async function findExisting(study: StudyInfo, series: SeriesInfo): Promise<ExamMeta | null> {
  if (!enabled || !study.studyUID) return null;
  const key = examKey(study, series);
  return (await dataList()).find((e) => e.key === key && e.complete) || null;
}

// ------------------------------------------------------------------ copia de los DICOM
/** Guarda la serie en DATA. Devuelve el id del examen. Avanza en segundo plano. */
export async function saveCopy(study: StudyInfo, series: SeriesInfo, onProgress: (f: number) => void): Promise<string> {
  const id = examId(study, series);
  const meta = (complete: boolean): Omit<ExamMeta, 'id'> => ({
    key: examKey(study, series), patientName: study.patientName, patientId: study.patientId, studyDate: study.studyDate,
    studyDescription: study.studyDescription, series: series.description, files: series.files.length,
    savedAt: new Date().toISOString(), complete,
  });
  await dataWrite(id, 'aba3d.json', JSON.stringify(meta(false), null, 1));
  let i = 0, done = 0;
  const files = series.files;
  await Promise.all(Array.from({ length: 4 }, async () => {
    while (i < files.length) {
      const k = i++;
      const buf = await files[k].arrayBuffer();
      await dataWrite(id, `dicom/${String(k + 1).padStart(6, '0')}.dcm`, buf);
      onProgress(++done / files.length);
    }
  }));
  await dataWrite(id, 'aba3d.json', JSON.stringify(meta(true), null, 1));
  renderList();
  return id;
}

// ------------------------------------------------------------------ medidas
let saveTimer: any = 0;
function scheduleSave() {
  if (session.mode !== 'data' || suspendSave) return;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveMeasurements, 700);
}
function allAnnotations(): any[] {
  const all: any = T.annotation?.state?.getAllAnnotations?.() ?? [];
  return Array.isArray(all) ? all : Object.values(all).flat();
}
const KEEP_META = ['toolName', 'viewPlaneNormal', 'viewUp', 'FrameOfReferenceUID', 'cameraPosition', 'cameraFocalPoint', 'sliceIndex'];
export async function saveMeasurements() {
  if (session.mode !== 'data') return;
  const list = allAnnotations().filter((a) => a?.data?.handles?.points?.length && !a.isPreview).map((a) => ({
    uid: a.annotationUID,
    metadata: Object.fromEntries(KEEP_META.filter((k) => a.metadata?.[k] !== undefined).map((k) => [k, a.metadata[k]])),
    handles: { points: a.data.handles.points, textBox: a.data.handles.textBox },
    label: a.data.label,
  }));
  try { await dataWrite(session.id, 'medidas.json', JSON.stringify({ version: 1, annotations: list })); }
  catch (e) { console.warn('medidas', e); }
}
/** Restaura las medidas guardadas de un examen. volumeId: volumen que muestran los cortes. */
export async function restoreMeasurements(id: string, volumeId: string) {
  const txt = await dataReadText(id, 'medidas.json');
  if (!txt) return 0;
  let saved: any;
  try { saved = JSON.parse(txt); } catch { return 0; }
  suspendSave = true;
  let n = 0;
  try {
    for (const s of saved?.annotations || []) {
      if (!s?.metadata?.toolName || !s?.handles?.points?.length) continue;
      const annotation = {
        annotationUID: s.uid,
        highlighted: false, invalidated: true, isLocked: false, isVisible: true, autoGenerated: false,
        metadata: { ...s.metadata, volumeId, referencedImageId: undefined },
        data: {
          handles: { points: s.handles.points, textBox: s.handles.textBox || { hasMoved: false, worldPosition: [0, 0, 0], worldBoundingBox: undefined }, activeHandleIndex: null },
          cachedStats: {}, label: s.label || '',
        },
      };
      T.annotation.state.addAnnotation(annotation, s.metadata.FrameOfReferenceUID);
      n++;
    }
  } finally { setTimeout(() => { suspendSave = false; }, 500); }
  return n;
}

// ------------------------------------------------------------------ pantalla de inicio y diálogos
export function showStart() {
  $('empty').classList.remove('hidden');
  renderList();
}

export async function renderList() {
  const box = $('exam-box');
  if (!enabled) { box.classList.add('hidden'); return; }
  box.classList.remove('hidden');
  $('exam-root').textContent = root;
  const items = (await dataList()).filter((e) => e.complete)
    .sort((a, b) => (b.savedAt || '').localeCompare(a.savedAt || ''));
  const q = (($('exam-search') as HTMLInputElement).value || '').toLowerCase().trim();
  const ul = $('exam-list');
  ul.innerHTML = '';
  const shown = items.filter((e) => !q || `${e.patientName} ${e.patientId} ${e.studyDescription}`.toLowerCase().includes(q));
  if (!shown.length) {
    const li = document.createElement('li');
    li.className = 'none';
    li.textContent = items.length ? 'Ningún examen coincide con la búsqueda.' : 'Todavía no hay exámenes guardados. Se guardan solos al abrir uno.';
    ul.appendChild(li);
  }
  shown.forEach((e) => {
    const li = document.createElement('li');
    li.innerHTML = '<div class="ex-main"><b></b><small></small></div><button class="ex-del" title="Borrar este examen del archivo">Borrar</button>';
    li.querySelector('b')!.textContent = e.patientName || 'Paciente sin nombre';
    li.querySelector('small')!.textContent = [e.patientId && `ID ${e.patientId}`, formatDate(e.studyDate), e.studyDescription || e.series, `${e.files} cortes`].filter(Boolean).join(' · ');
    (li.querySelector('.ex-main') as HTMLElement).onclick = () => openHandler(e.id);
    (li.querySelector('.ex-del') as HTMLElement).onclick = async (ev) => {
      ev.stopPropagation();
      const ok = await askChoice('Borrar examen', `¿Borrar del archivo el examen de ${e.patientName || 'este paciente'} (${formatDate(e.studyDate)}), con sus medidas? Esta acción no se puede deshacer.`,
        [{ value: 'no', label: 'Cancelar' }, { value: 'si', label: 'Borrar', danger: true }]);
      if (ok !== 'si') return;
      if (session.mode === 'data' && session.id === e.id) setSession({ mode: 'temp' });
      try { await dataDelete(e.id); } catch (err) { console.warn(err); }
      renderList();
    };
    ul.appendChild(li);
  });
}

export function askChoice(title: string, text: string, options: { value: string; label: string; primary?: boolean; danger?: boolean }[]): Promise<string> {
  return new Promise((resolve) => {
    const o = document.createElement('div');
    o.className = 'overlay dialog';
    o.innerHTML = '<div class="card"><h2></h2><p></p><div class="choices"></div></div>';
    o.querySelector('h2')!.textContent = title;
    o.querySelector('p')!.textContent = text;
    const ch = o.querySelector('.choices')!;
    options.forEach((op) => {
      const b = document.createElement('button');
      b.textContent = op.label;
      if (op.primary) b.className = 'primary';
      if (op.danger) b.className = 'danger';
      b.onclick = () => { o.remove(); resolve(op.value); };
      ch.appendChild(b);
    });
    document.getElementById('app')?.appendChild(o) ?? document.body.appendChild(o);
  });
}

function renderBadge() {
  const b = $('exam-badge');
  if (!b) return;
  b.className = '';
  if (session.mode === 'data') { b.textContent = 'Guardado en el archivo · las medidas se guardan'; b.classList.add('saved'); }
  else if (session.mode === 'temp') { b.textContent = enabled ? 'TEMPORAL · las medidas no se guardan' : ''; b.classList.add('temp'); }
  else b.textContent = '';
}
