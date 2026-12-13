/**
 * Segmentación automática de la vía aérea y senos paranasales en CBCT.
 *
 * Método (heurístico, sin aprendizaje automático):
 *  1. Volumen reducido a ~0,7 mm por vóxel (promedio) para que el cálculo sea rápido.
 *  2. Umbral de aire por Otsu (o el que elija el usuario).
 *  3. Aire exterior: en cada corte axial se inunda desde el borde y desde fuera del campo (FOV) a través
 *     del aire "erosionado" ~2 mm, para que pasos estrechos (narinas, labios entreabiertos) no lleven el
 *     exterior hacia dentro. El resto del aire es aire interior.
 *  4. Se separan las cavidades unidas por conductos finos (ostium, receso) erosionando el aire interior,
 *     etiquetando núcleos y haciéndolos crecer de nuevo dentro del aire.
 *  5. Cada cavidad se clasifica por su posición respecto a la línea media, al plano palatino y a la ENP
 *     (espina nasal posterior), que se estiman del propio examen.
 * Los valores son aproximados; el resultado debe revisarse con los colores sobre los cortes.
 */
import type { Geom } from './pano';

export const REGIONS = [
  { label: 1, key: 'nasal', name: 'Fosas nasales', color: [46, 196, 182] },
  { label: 2, key: 'naso', name: 'Nasofaringe', color: [233, 196, 106] },
  { label: 3, key: 'oro', name: 'Orofaringe', color: [244, 162, 97] },
  { label: 4, key: 'maxD', name: 'Seno maxilar derecho', color: [86, 156, 255] },
  { label: 5, key: 'maxI', name: 'Seno maxilar izquierdo', color: [170, 120, 255] },
  { label: 6, key: 'etm', name: 'Celdillas etmoidales', color: [124, 252, 0] },
  { label: 7, key: 'fro', name: 'Senos frontales', color: [255, 105, 180] },
  { label: 8, key: 'esf', name: 'Seno esfenoidal', color: [231, 111, 81] },
] as const;

export interface RegionResult { label: number; key: string; name: string; ml: number; partial: boolean; present: boolean }
export interface AirwayResult {
  regions: RegionResult[];
  labels: Uint8Array;          // etiquetas en la grilla reducida
  dims: [number, number, number];
  factor: number;              // vóxeles originales por vóxel reducido (por eje)
  threshold: number;
  autoThreshold: number;
  notes: string[];
  debug?: any;
}

const tick = () => new Promise((r) => setTimeout(r, 0));

function otsu(vals: Float32Array, lo: number, hi: number): number {
  const B = 256, h = new Float64Array(B);
  const sc = (B - 1) / Math.max(1e-6, hi - lo);
  let n = 0;
  for (let i = 0; i < vals.length; i++) { const v = vals[i]; if (v < lo || v > hi) continue; h[Math.round((v - lo) * sc)]++; n++; }
  let sum = 0; for (let i = 0; i < B; i++) sum += i * h[i];
  let sB = 0, wB = 0, best = 0, bt = B / 2;
  for (let t = 0; t < B; t++) {
    wB += h[t]; if (!wB) continue;
    const wF = n - wB; if (!wF) break;
    sB += t * h[t];
    const mB = sB / wB, mF = (sum - sB) / wF;
    const v = wB * wF * (mB - mF) * (mB - mF);
    if (v > best) { best = v; bt = t; }
  }
  return lo + (bt + 0.5) / sc;
}

/** Distancia chamfer 3-4 en 2D (unidades ×3) desde los píxeles donde src es 0. */
function chamfer2D(src: Uint8Array, w: number, h: number, out: Float32Array) {
  const INF = 1e9;
  for (let i = 0; i < w * h; i++) out[i] = src[i] ? INF : 0;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x; let d = out[i]; if (!d) continue;
    if (x > 0) d = Math.min(d, out[i - 1] + 3);
    if (y > 0) { d = Math.min(d, out[i - w] + 3); if (x > 0) d = Math.min(d, out[i - w - 1] + 4); if (x < w - 1) d = Math.min(d, out[i - w + 1] + 4); }
    out[i] = d;
  }
  for (let y = h - 1; y >= 0; y--) for (let x = w - 1; x >= 0; x--) {
    const i = y * w + x; let d = out[i]; if (!d) continue;
    if (x < w - 1) d = Math.min(d, out[i + 1] + 3);
    if (y < h - 1) { d = Math.min(d, out[i + w] + 3); if (x < w - 1) d = Math.min(d, out[i + w + 1] + 4); if (x > 0) d = Math.min(d, out[i + w - 1] + 4); }
    out[i] = d;
  }
}

export async function segmentAirway(
  g: Geom, stats: { min: number; hu: boolean }, userThreshold: number | null,
  onProgress: (t: string, f: number) => void,
): Promise<AirwayResult> {
  const notes: string[] = [];
  const [ox, oy, oz] = g.dims;
  const minSp = Math.min(...g.spacing);
  const f = Math.max(1, Math.round(0.7 / minSp));
  const nx = Math.floor(ox / f), ny = Math.floor(oy / f), nz = Math.floor(oz / f);
  const N = nx * ny * nz, nxy = nx * ny;
  const sp = g.spacing.map((s) => s * f);
  const voxMl = (sp[0] * sp[1] * sp[2]) / 1000;

  // 1. reducción por promedio + vóxeles fuera del campo
  onProgress('Preparando volumen…', 0);
  const D = new Float32Array(N);
  const pad = new Uint8Array(N);
  const src = g.data;
  const f3 = f * f * f;
  for (let k = 0; k < nz; k++) {
    for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
      let s = 0, allMin = true;
      for (let c = 0; c < f; c++) for (let b = 0; b < f; b++) {
        const base = (k * f + c) * ox * oy + (j * f + b) * ox + i * f;
        for (let a = 0; a < f; a++) { const v = src[base + a]; s += v; if (v > stats.min) allMin = false; }
      }
      const q = k * nxy + j * nx + i;
      D[q] = s / f3;
      pad[q] = allMin ? 1 : 0;
    }
    if (k % 8 === 0) { onProgress('Preparando volumen…', k / nz); await tick(); }
  }
  let padCount = 0; for (let q = 0; q < N; q++) padCount += pad[q];
  if (padCount < N * 0.005) pad.fill(0); // sin relleno fuera del campo: valores mínimos reales

  // 2. umbral de aire
  const sample = new Float32Array(Math.min(N, 400_000));
  { const st = Math.max(1, Math.floor(N / sample.length)); let m = 0; for (let q = 0; q < N && m < sample.length; q += st) if (!pad[q]) sample[m++] = D[q]; }
  const sorted = sample.slice().sort();
  const pct = (p: number) => sorted[Math.floor(p * (sorted.length - 1))];
  let auto = otsu(sample, pct(0.005), pct(0.85));
  if (stats.hu) auto = Math.max(-700, Math.min(-250, auto));
  const T = userThreshold ?? auto;
  const air = new Uint8Array(N);
  for (let q = 0; q < N; q++) air[q] = !pad[q] && D[q] < T ? 1 : 0;

  // ejes del mundo: posiciones de los vóxeles reducidos (LPS: x+ izquierda, y+ posterior, z+ superior)
  const ax = g.ax;
  const o = [0, 1, 2].map((c) => g.origin[c] + ((f - 1) / 2) * (g.spacing[0] * ax[0][c] + g.spacing[1] * ax[1][c] + g.spacing[2] * ax[2][c]));
  const W = (i: number, j: number, k: number, c: number) => o[c] + i * sp[0] * ax[0][c] + j * sp[1] * ax[1][c] + k * sp[2] * ax[2][c];

  // eje de los cortes axiales (el que más se alinea con superior-inferior)
  const sa = [0, 1, 2].reduce((b, a) => (Math.abs(ax[a][2]) > Math.abs(ax[b][2]) ? a : b), 0);
  const dimsArr = [nx, ny, nz], strides = [1, nx, nxy];
  const [ua, va] = [0, 1, 2].filter((a) => a !== sa);
  const W2 = dimsArr[ua], H2 = dimsArr[va], P = dimsArr[sa];
  const spPlane = Math.sqrt(sp[ua] * sp[va]);

  // 3. aire exterior, corte a corte
  const exterior = new Uint8Array(N);
  const er = Math.max(1, Math.round(2.0 / spPlane)) * 3;
  const m2 = new Uint8Array(W2 * H2), d2 = new Float32Array(W2 * H2), fl = new Uint8Array(W2 * H2), st2 = new Int32Array(W2 * H2);
  for (let p = 0; p < P; p++) {
    const idx = (u: number, v: number) => p * strides[sa] + u * strides[ua] + v * strides[va];
    for (let v = 0; v < H2; v++) for (let u = 0; u < W2; u++) { const q = idx(u, v); m2[v * W2 + u] = air[q] || pad[q] ? 1 : 0; }
    chamfer2D(m2, W2, H2, d2); // distancia al tejido
    fl.fill(0);
    let top = 0;
    const push = (i: number) => { if (!fl[i] && m2[i] && d2[i] > er) { fl[i] = 1; st2[top++] = i; } };
    for (let u = 0; u < W2; u++) { push(u); push((H2 - 1) * W2 + u); }
    for (let v = 0; v < H2; v++) { push(v * W2); push(v * W2 + W2 - 1); }
    for (let v = 0; v < H2; v++) for (let u = 0; u < W2; u++) { if (pad[idx(u, v)]) push(v * W2 + u); }
    while (top) {
      const i = st2[--top], u = i % W2, v = (i / W2) | 0;
      if (u > 0) push(i - 1); if (u < W2 - 1) push(i + 1); if (v > 0) push(i - W2); if (v < H2 - 1) push(i + W2);
    }
    // se devuelve el borde erosionado: dilatación del exterior inundado
    for (let i = 0; i < fl.length; i++) m2[i] = fl[i] ? 0 : 1;
    chamfer2D(m2, W2, H2, d2); // distancia al exterior inundado
    for (let v = 0; v < H2; v++) for (let u = 0; u < W2; u++) {
      const q = idx(u, v);
      if ((air[q] || pad[q]) && d2[v * W2 + u] <= er + 3) exterior[q] = 1;
    }
    if (p % 6 === 0) { onProgress('Separando el aire exterior…', p / P); await tick(); }
  }

  // aire interior
  const inner = new Uint8Array(N);
  for (let q = 0; q < N; q++) inner[q] = air[q] && !exterior[q] ? 1 : 0;

  // 4. componentes, núcleos y crecimiento
  const queue = new Int32Array(N);
  const comp = new Int32Array(N);
  const nb = (q: number, cb: (r: number) => void) => {
    const i = q % nx, j = ((q / nx) | 0) % ny, k = (q / nxy) | 0;
    if (i > 0) cb(q - 1); if (i < nx - 1) cb(q + 1);
    if (j > 0) cb(q - nx); if (j < ny - 1) cb(q + nx);
    if (k > 0) cb(q - nxy); if (k < nz - 1) cb(q + nxy);
  };
  // quita restos pequeños (< 0,02 ml)
  {
    let lab = 0;
    for (let s = 0; s < N; s++) {
      if (!inner[s] || comp[s]) continue;
      lab++; let h = 0, t = 0; queue[t++] = s; comp[s] = lab;
      while (h < t) { const q = queue[h++]; nb(q, (r) => { if (inner[r] && !comp[r]) { comp[r] = lab; queue[t++] = r; } }); }
      if (t * voxMl < 0.02) for (let a = 0; a < t; a++) inner[queue[a]] = 0;
    }
  }
  onProgress('Separando cavidades…', 0.3); await tick();
  // distancia 3D (chamfer 6-vecinos, en vóxeles) al borde del aire interior
  const dist = new Float32Array(N);
  for (let q = 0; q < N; q++) dist[q] = inner[q] ? 1e9 : 0;
  for (let q = 0; q < N; q++) { if (!dist[q]) continue; let d = dist[q]; const i = q % nx, j = ((q / nx) | 0) % ny, k = (q / nxy) | 0;
    d = Math.min(d, i > 0 ? dist[q - 1] + 1 : 1, j > 0 ? dist[q - nx] + 1 : 1, k > 0 ? dist[q - nxy] + 1 : 1); dist[q] = d; }
  for (let q = N - 1; q >= 0; q--) { if (!dist[q]) continue; let d = dist[q]; const i = q % nx, j = ((q / nx) | 0) % ny, k = (q / nxy) | 0;
    d = Math.min(d, i < nx - 1 ? dist[q + 1] + 1 : 1, j < ny - 1 ? dist[q + nx] + 1 : 1, k < nz - 1 ? dist[q + nxy] + 1 : 1); dist[q] = d; }
  const rs = Math.max(2, Math.round(3.0 / Math.min(...sp))); // núcleos: aire a más de 3 mm de la pared
  comp.fill(0);
  let nlab = 0;
  for (let s = 0; s < N; s++) {
    if (dist[s] <= rs || comp[s]) continue;
    nlab++; let h = 0, t = 0; queue[t++] = s; comp[s] = nlab;
    while (h < t) { const q = queue[h++]; nb(q, (r) => { if (dist[r] > rs && !comp[r]) { comp[r] = nlab; queue[t++] = r; } }); }
  }
  // crecimiento simultáneo de todos los núcleos dentro del aire interior
  {
    let h = 0, t = 0;
    for (let q = 0; q < N; q++) if (comp[q]) queue[t++] = q;
    while (h < t) { const q = queue[h++]; const L = comp[q]; nb(q, (r) => { if (inner[r] && !comp[r]) { comp[r] = L; queue[t++] = r; } }); }
  }
  // aire interior sin núcleo (celdillas pequeñas): componente propia
  for (let s = 0; s < N; s++) {
    if (!inner[s] || comp[s]) continue;
    nlab++; let h = 0, t = 0; queue[t++] = s; comp[s] = nlab;
    while (h < t) { const q = queue[h++]; nb(q, (r) => { if (inner[r] && !comp[r]) { comp[r] = nlab; queue[t++] = r; } }); }
  }
  onProgress('Clasificando cavidades…', 0.6); await tick();

  // 5. referencias anatómicas
  // línea media: centro del campo de visión en x
  let sx = 0, cnt = 0;
  for (let k = 0; k < nz; k += 2) for (let j = 0; j < ny; j += 2) for (let i = 0; i < nx; i += 2) { const q = k * nxy + j * nx + i; if (!pad[q]) { sx += W(i, j, k, 0); cnt++; } }
  const mx = cnt ? sx / cnt : W(nx / 2, ny / 2, nz / 2, 0);
  const coord = (q: number, c: number) => { const i = q % nx, j = ((q / nx) | 0) % ny, k = (q / nxy) | 0; return W(i, j, k, c); };
  // extensión anteroposterior del aire interior central por nivel axial
  const zOf = (p: number) => W(sa === 0 ? p : nx / 2, sa === 1 ? p : ny / 2, sa === 2 ? p : nz / 2, 2);
  const minY = new Float64Array(P).fill(Infinity), maxY = new Float64Array(P).fill(-Infinity);
  const zLevel = new Float64Array(P);
  for (let p = 0; p < P; p++) zLevel[p] = zOf(p);
  for (let q = 0; q < N; q++) {
    if (!inner[q]) continue;
    if (Math.abs(coord(q, 0) - mx) > 18) continue;
    const i = q % nx, j = ((q / nx) | 0) % ny, k = (q / nxy) | 0;
    const p = sa === 0 ? i : sa === 1 ? j : k;
    const y = coord(q, 1);
    if (y < minY[p]) minY[p] = y; if (y > maxY[p]) maxY[p] = y;
  }
  const order = Array.from({ length: P }, (_, p) => p).sort((a, b) => zLevel[b] - zLevel[a]); // de superior a inferior
  const ext = (p: number) => (maxY[p] > minY[p] ? maxY[p] - minY[p] : 0);
  let zPal: number | null = null;
  {
    let seenLarge = 0, runStart = -1, runLen = 0;
    const need = Math.max(2, Math.round(3 / sp[sa]));
    for (const p of order) {
      const e = ext(p);
      if (e > 32) { seenLarge++; runLen = 0; continue; }
      if (seenLarge >= need) {
        if (runLen === 0) runStart = p;
        runLen++;
        if (runLen >= need) { zPal = zLevel[runStart]; break; }
      }
    }
  }
  let yPns: number | null = null;
  if (zPal !== null) {
    // ENP: extremo posterior del hueso del paladar duro, justo bajo el piso nasal
    const pAbove = order.find((p) => zLevel[p] > zPal! + 4 && zLevel[p] < zPal! + 9 && isFinite(maxY[p]));
    const yBack = pAbove !== undefined ? maxY[pAbove] : NaN;
    const yFront = pAbove !== undefined ? minY[pAbove] : NaN;
    const boneT = pct(0.97);
    let best = -Infinity;
    for (let q = 0; q < N; q++) {
      if (D[q] < boneT) continue;
      const z = coord(q, 2); if (z > zPal - 1 || z < zPal - 9) continue;
      if (Math.abs(coord(q, 0) - mx) > 4) continue;
      const y = coord(q, 1);
      if (isFinite(yBack) && (y > yBack - 5 || y < yFront)) continue;
      if (y > best) best = y;
    }
    yPns = isFinite(best) ? best : isFinite(yBack) ? yBack - 15 : null;
  }
  if (zPal === null) notes.push('No se pudo ubicar el plano palatino (el examen quizá no incluye la cavidad nasal completa): fosas nasales y faringe se informan juntas como "Fosas nasales" y "Orofaringe" por su posición.');

  // estadística por componente
  const C = nlab + 1;
  const cN = new Float64Array(C), cX = new Float64Array(C), cY = new Float64Array(C), cZ = new Float64Array(C);
  for (let q = 0; q < N; q++) { const L = comp[q]; if (!L) continue; cN[L]++; cX[L] += coord(q, 0); cY[L] += coord(q, 1); cZ[L] += coord(q, 2); }
  const kind = new Uint8Array(C); // 0 = sin informar, 100 = vía aérea principal, otro = etiqueta
  const zRef = zPal ?? (W(0, 0, 0, 2) + W(nx - 1, ny - 1, nz - 1, 2)) / 2;
  const yRef = yPns ?? 0;
  for (let L = 1; L < C; L++) {
    if (!cN[L]) continue;
    const cx = cX[L] / cN[L], cy = cY[L] / cN[L], cz = cZ[L] / cN[L];
    const dx = cx - mx, h = cz - zRef, ml = cN[L] * voxMl;
    if (zPal === null) { kind[L] = Math.abs(dx) > 14 && ml > 0.3 ? (dx < 0 ? 4 : 5) : Math.abs(dx) <= 18 ? 100 : 0; continue; }
    if (Math.abs(dx) > 12 && h > -12 && h < 50 && ml > 0.3) kind[L] = dx < 0 ? 4 : 5;            // LPS: x negativo = derecha
    else if (yPns !== null && ((h > 50 && cy < yRef - 30) || (h > 40 && cy < yRef - 45))) kind[L] = 7; // frontal
    else if (Math.abs(dx) < 22 && yPns !== null && cy > yRef - 12 && h > 12) kind[L] = 8;          // esfenoidal
    else if (Math.abs(dx) < 24 && h > 24) kind[L] = 6;                                            // etmoidales
    else if (Math.abs(dx) < 22) kind[L] = 100;                                                    // vía aérea principal
  }

  // etiquetas por vóxel
  const labels = new Uint8Array(N);
  for (let q = 0; q < N; q++) {
    const L = comp[q]; if (!L) continue;
    const k = kind[L]; if (!k) continue;
    if (k !== 100) { labels[q] = k; continue; }
    const y = coord(q, 1), z = coord(q, 2);
    if (zPal === null) { labels[q] = 1; continue; }
    if (z < zPal) { if (yPns === null || y >= yRef - 5) labels[q] = 3; } // bajo el plano palatino: orofaringe (sin cavidad oral)
    else labels[q] = yPns !== null && y >= yRef ? 2 : 1;
  }

  // 6. volúmenes y valores parciales (cavidad que toca el borde del examen o la zona fuera del campo)
  const count = new Float64Array(9), partial = new Uint8Array(9);
  for (let q = 0; q < N; q++) {
    const L = labels[q]; if (!L) continue;
    count[L]++;
    if (partial[L]) continue;
    const i = q % nx, j = ((q / nx) | 0) % ny, k = (q / nxy) | 0;
    if (i === 0 || j === 0 || k === 0 || i === nx - 1 || j === ny - 1 || k === nz - 1) { partial[L] = 1; continue; }
    if (pad[q - 1] || pad[q + 1] || pad[q - nx] || pad[q + nx] || pad[q - nxy] || pad[q + nxy]) partial[L] = 1;
  }
  const regions = REGIONS.map((r) => ({
    label: r.label, key: r.key, name: r.name,
    ml: count[r.label] * voxMl, partial: !!partial[r.label], present: count[r.label] * voxMl >= 0.05,
  }));
  onProgress('Listo', 1);
  const debug = { zPal, yPns, mx, T, comps: [] as any[] };
  for (let L = 1; L < C; L++) if (cN[L] * voxMl > 0.1) debug.comps.push({ L, ml: +(cN[L] * voxMl).toFixed(2), c: [cX[L] / cN[L], cY[L] / cN[L], cZ[L] / cN[L]].map((v) => +v.toFixed(1)), kind: kind[L] });
  return { regions, labels, dims: [nx, ny, nz], factor: f, threshold: T, autoThreshold: auto, notes, debug };
}
