// Reconstrucción panorámica y cortes transversales (cálculo puro, sin interfaz).
// Coordenadas de mundo = DICOM paciente (LPS): +x izquierda del paciente, +y posterior, +z superior.

export type V3 = [number, number, number];

export interface Geom {
  dims: V3;
  spacing: V3;
  origin: V3;
  ax: number[][]; // 3 ejes del volumen (i, j, k) en mundo
  data: ArrayLike<number>;
  minVal: number;
}

export function geomFromVolume(volume: any, data: ArrayLike<number>, minVal: number): Geom {
  const d: number[] = Array.from(volume.direction ?? [1, 0, 0, 0, 1, 0, 0, 0, 1]);
  return {
    dims: Array.from(volume.dimensions) as V3,
    spacing: Array.from(volume.spacing) as V3,
    origin: Array.from(volume.origin) as V3,
    ax: [d.slice(0, 3), d.slice(3, 6), d.slice(6, 9)],
    data,
    minVal,
  };
}

/** Extensión en z (mundo) del volumen. */
export function zExtent(g: Geom): [number, number] {
  let lo = Infinity, hi = -Infinity;
  for (const i of [0, g.dims[0] - 1]) for (const j of [0, g.dims[1] - 1]) for (const k of [0, g.dims[2] - 1]) {
    const z = g.origin[2] + i * g.spacing[0] * g.ax[0][2] + j * g.spacing[1] * g.ax[1][2] + k * g.spacing[2] * g.ax[2][2];
    if (z < lo) lo = z; if (z > hi) hi = z;
  }
  return [lo, hi];
}

function tri(g: Geom, fi: number, fj: number, fk: number): number {
  const [nx, ny, nz] = g.dims;
  if (fi < 0 || fj < 0 || fk < 0 || fi > nx - 1 || fj > ny - 1 || fk > nz - 1) return g.minVal;
  const i0 = fi | 0, j0 = fj | 0, k0 = fk | 0;
  const i1 = i0 + 1 < nx ? i0 + 1 : i0, j1 = j0 + 1 < ny ? j0 + 1 : j0, k1 = k0 + 1 < nz ? k0 + 1 : k0;
  const di = fi - i0, dj = fj - j0, dk = fk - k0;
  const d = g.data, sy = nx, sz = nx * ny;
  const a = j0 * sy, b = j1 * sy, c = k0 * sz, e = k1 * sz;
  const c00 = d[i0 + a + c] * (1 - di) + d[i1 + a + c] * di;
  const c10 = d[i0 + b + c] * (1 - di) + d[i1 + b + c] * di;
  const c01 = d[i0 + a + e] * (1 - di) + d[i1 + a + e] * di;
  const c11 = d[i0 + b + e] * (1 - di) + d[i1 + b + e] * di;
  const c0 = c00 * (1 - dj) + c10 * dj;
  const c1 = c01 * (1 - dj) + c11 * dj;
  return c0 * (1 - dk) + c1 * dk;
}

/** Índice continuo (i,j,k) de un punto de mundo. */
function idx(g: Geom, x: number, y: number, z: number): V3 {
  const rx = x - g.origin[0], ry = y - g.origin[1], rz = z - g.origin[2];
  return [
    (rx * g.ax[0][0] + ry * g.ax[0][1] + rz * g.ax[0][2]) / g.spacing[0],
    (rx * g.ax[1][0] + ry * g.ax[1][1] + rz * g.ax[1][2]) / g.spacing[1],
    (rx * g.ax[2][0] + ry * g.ax[2][1] + rz * g.ax[2][2]) / g.spacing[2],
  ];
}

// ---------------------------------------------------------------- curva

export interface Curve {
  x: Float64Array; y: Float64Array;      // puntos remuestreados (mm, mundo)
  nx: Float64Array; ny: Float64Array;    // normal hacia vestibular (afuera del arco)
  tx: Float64Array; ty: Float64Array;    // tangente
  step: number;                          // mm entre puntos
  usedEllipse?: boolean;                 // true si la curva es una elipse ajustada
  length: number;                        // mm
  n: number;
}


// ---------------------------------------------------------------- ajuste de elipse al arco dentario
type V2 = [number, number];

function solve3(A: number[][], b: number[]): number[] | null {
  const M = A.map((r, i) => [...r, b[i]]);
  for (let c = 0; c < 3; c++) {
    let p = c;
    for (let r = c + 1; r < 3; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
    if (Math.abs(M[p][c]) < 1e-14) return null;
    [M[c], M[p]] = [M[p], M[c]];
    for (let r = 0; r < 3; r++) if (r !== c) { const f = M[r][c] / M[c][c]; for (let k = c; k < 4; k++) M[r][k] -= f * M[c][k]; }
  }
  return [M[0][3] / M[0][0], M[1][3] / M[1][1], M[2][3] / M[2][2]];
}

function realRoots3(c2: number, c1: number, c0: number): number[] { // λ³ + c2 λ² + c1 λ + c0
  const p = c1 - (c2 * c2) / 3, q = (2 * c2 ** 3) / 27 - (c2 * c1) / 3 + c0, sh = c2 / 3;
  const disc = (q * q) / 4 + (p ** 3) / 27;
  if (disc > 1e-14) {
    const s = Math.sqrt(disc);
    return [Math.cbrt(-q / 2 + s) + Math.cbrt(-q / 2 - s) - sh];
  }
  const r = Math.sqrt(Math.max(1e-30, -(p ** 3) / 27)), phi = Math.acos(Math.max(-1, Math.min(1, -q / (2 * r))));
  const m = 2 * Math.cbrt(r);
  return [0, 1, 2].map((k) => m * Math.cos((phi + 2 * Math.PI * k) / 3) - sh);
}

/** Cónica elíptica por mínimos cuadrados (Halíř–Flusser) o círculo si hay menos de 5 puntos. */
export function fitEllipseArc(pts: V2[]): V2[] | null {
  const n = pts.length;
  if (n < 3) return null;
  const mx = pts.reduce((a, q) => a + q[0], 0) / n, my = pts.reduce((a, q) => a + q[1], 0) / n;
  let sc = 0; pts.forEach((q) => { sc = Math.max(sc, Math.hypot(q[0] - mx, q[1] - my)); });
  if (sc < 1e-6) return null;
  const P = pts.map((q) => [(q[0] - mx) / sc, (q[1] - my) / sc] as V2);

  let cx = 0, cy = 0, l1 = 0, l2 = 0, u1: V2 = [1, 0], u2: V2 = [0, 1]; // en coordenadas normalizadas
  if (n < 5) {
    // círculo (Kåsa): x²+y² + Dx + Ey + F = 0
    const A = [[0, 0, 0], [0, 0, 0], [0, 0, 0]], B = [0, 0, 0];
    for (const [x, y] of P) { const r = [x, y, 1], t = -(x * x + y * y); for (let i = 0; i < 3; i++) { for (let j = 0; j < 3; j++) A[i][j] += r[i] * r[j]; B[i] += r[i] * t; } }
    const s = solve3(A, B); if (!s) return null;
    cx = -s[0] / 2; cy = -s[1] / 2;
    const R2 = cx * cx + cy * cy - s[2]; if (R2 <= 1e-9) return null;
    l1 = l2 = 1 / R2;
  } else {
    const S1 = [[0, 0, 0], [0, 0, 0], [0, 0, 0]], S2 = [[0, 0, 0], [0, 0, 0], [0, 0, 0]], S3 = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
    for (const [x, y] of P) {
      const d1 = [x * x, x * y, y * y], d2 = [x, y, 1];
      for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) { S1[i][j] += d1[i] * d1[j]; S2[i][j] += d1[i] * d2[j]; S3[i][j] += d2[i] * d2[j]; }
    }
    // T = -S3^-1 S2^T
    const T: number[][] = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
    for (let j = 0; j < 3; j++) {
      const col = solve3(S3, [S2[j][0], S2[j][1], S2[j][2]]); if (!col) return null;
      for (let i = 0; i < 3; i++) T[i][j] = -col[i];
    }
    const Mx = S1.map((r, i) => r.map((v, j) => v + S2[i][0] * T[0][j] + S2[i][1] * T[1][j] + S2[i][2] * T[2][j]));
    // C1^-1 * M
    const Mm = [Mx[2].map((v) => v / 2), Mx[1].map((v) => -v), Mx[0].map((v) => v / 2)];
    const tr = Mm[0][0] + Mm[1][1] + Mm[2][2];
    const minors = (Mm[0][0] * Mm[1][1] - Mm[0][1] * Mm[1][0]) + (Mm[0][0] * Mm[2][2] - Mm[0][2] * Mm[2][0]) + (Mm[1][1] * Mm[2][2] - Mm[1][2] * Mm[2][1]);
    const det = Mm[0][0] * (Mm[1][1] * Mm[2][2] - Mm[1][2] * Mm[2][1]) - Mm[0][1] * (Mm[1][0] * Mm[2][2] - Mm[1][2] * Mm[2][0]) + Mm[0][2] * (Mm[1][0] * Mm[2][1] - Mm[1][1] * Mm[2][0]);
    let best: number[] | null = null;
    for (const lam of realRoots3(-tr, minors, -det)) {
      const R = Mm.map((r, i) => r.map((v, j) => v - (i === j ? lam : 0)));
      const cr = (a: number[], b: number[]) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
      const cands = [cr(R[0], R[1]), cr(R[0], R[2]), cr(R[1], R[2])];
      cands.sort((a, b) => Math.hypot(...b) - Math.hypot(...a));
      const v = cands[0]; const nv = Math.hypot(v[0], v[1], v[2]); if (nv < 1e-12) continue;
      if (4 * v[0] * v[2] - v[1] * v[1] > 0) { best = v; break; }
    }
    if (!best) return null;
    const a2 = [0, 1, 2].map((i) => T[i][0] * best![0] + T[i][1] * best![1] + T[i][2] * best![2]);
    const [a, b, c] = best, [d, e, f] = a2;
    const det2 = a * c - (b * b) / 4; if (Math.abs(det2) < 1e-12) return null;
    cx = (b * e / 2 - c * d) / (2 * det2) ; cy = (b * d / 2 - a * e) / (2 * det2);
    cx = (-(c * d) + (b * e) / 2) / (2 * det2); cy = (-(a * e) + (b * d) / 2) / (2 * det2);
    const R = -(f + (d * cx + e * cy) / 2 + 0); // a x'^2+b x'y'+c y'^2 = R'
    const Rr = a * cx * cx + b * cx * cy + c * cy * cy + d * cx + e * cy + f; // valor de la cónica en el centro
    void R;
    const k = -Rr; if (Math.abs(k) < 1e-12) return null;
    let qa = a / k, qb = b / k, qc = c / k; // forma cuadrática normalizada: q(x,y)=1
    const tr2 = qa + qc, dd = Math.sqrt(Math.max(0, ((qa - qc) / 2) ** 2 + (qb / 2) ** 2));
    l1 = tr2 / 2 + dd; l2 = tr2 / 2 - dd;
    if (!(l1 > 1e-9 && l2 > 1e-9)) return null;
    const ang = 0.5 * Math.atan2(qb, qa - qc);
    u1 = [Math.cos(ang), Math.sin(ang)]; u2 = [-Math.sin(ang), Math.cos(ang)];
    // ordena para que l1 sea el eje con mayor autovalor en u1: ya es consistente con ang
    const chk = qa * u1[0] * u1[0] + qb * u1[0] * u1[1] + qc * u1[1] * u1[1];
    if (Math.abs(chk - l1) > Math.abs(chk - l2)) { const t = l1; l1 = l2; l2 = t; }
  }
  const ax = 1 / Math.sqrt(l1), ay = 1 / Math.sqrt(l2);
  if (Math.max(ax, ay) / Math.min(ax, ay) > 6) return null;
  const th = P.map(([x, y]) => Math.atan2(((x - cx) * u2[0] + (y - cy) * u2[1]) / ay, ((x - cx) * u1[0] + (y - cy) * u1[1]) / ax));
  let sweep = 0;
  for (let i = 1; i < th.length; i++) {
    let d = th[i] - th[i - 1];
    while (d > Math.PI) d -= 2 * Math.PI;
    while (d < -Math.PI) d += 2 * Math.PI;
    sweep += d;
  }
  if (Math.abs(sweep) < 0.4 || Math.abs(sweep) > 2 * Math.PI * 0.92) return null;
  const out: V2[] = [];
  const steps = 400;
  for (let i = 0; i <= steps; i++) {
    const t = th[0] + (sweep * i) / steps, ca = Math.cos(t) * ax, sa = Math.sin(t) * ay;
    out.push([(cx + ca * u1[0] + sa * u2[0]) * sc + mx, (cy + ca * u1[1] + sa * u2[1]) * sc + my]);
  }
  return out;
}

export type CurveFit = 'ellipse' | 'spline';

/** Curva por los puntos de control (elipse ajustada o spline Catmull-Rom), remuestreada cada `step` mm. */
export function buildCurve(ctrl: [number, number][], step = 0.1, fit: CurveFit = 'spline'): Curve | null {
  if (ctrl.length < 2) return null;
  let pts = ctrl.map((p) => [p[0], p[1]] as [number, number]);
  // Convención radiológica: de derecha a izquierda del paciente (x creciente)
  if (pts[pts.length - 1][0] < pts[0][0]) pts = pts.reverse();

  let dense: [number, number][] = [];
  const m = pts.length;
  const arc = fit === 'ellipse' && m >= 3 ? fitEllipseArc(pts) : null;
  if (arc) dense = arc;
  else for (let i = 0; i < m - 1; i++) {
    const p1 = pts[i], p2 = pts[i + 1];
    const p0 = i > 0 ? pts[i - 1] : ([2 * p1[0] - p2[0], 2 * p1[1] - p2[1]] as [number, number]);
    const p3 = i + 2 < m ? pts[i + 2] : ([2 * p2[0] - p1[0], 2 * p2[1] - p1[1]] as [number, number]);
    const segs = 80;
    for (let s = 0; s < segs; s++) {
      const t = s / segs, t2 = t * t, t3 = t2 * t;
      const f = (a: number, b: number, c: number, d: number) =>
        0.5 * (2 * b + (-a + c) * t + (2 * a - 5 * b + 4 * c - d) * t2 + (-a + 3 * b - 3 * c + d) * t3);
      dense.push([f(p0[0], p1[0], p2[0], p3[0]), f(p0[1], p1[1], p2[1], p3[1])]);
    }
  }
  if (!arc) dense.push(pts[m - 1]);

  const cum = new Float64Array(dense.length);
  for (let i = 1; i < dense.length; i++) cum[i] = cum[i - 1] + Math.hypot(dense[i][0] - dense[i - 1][0], dense[i][1] - dense[i - 1][1]);
  const length = cum[cum.length - 1];
  if (length < 1) return null;
  const n = Math.floor(length / step) + 1;
  const x = new Float64Array(n), y = new Float64Array(n);
  let k = 0;
  for (let i = 0; i < n; i++) {
    const s = Math.min(i * step, length);
    while (k < dense.length - 2 && cum[k + 1] < s) k++;
    const span = cum[k + 1] - cum[k] || 1;
    const u = (s - cum[k]) / span;
    x[i] = dense[k][0] + (dense[k + 1][0] - dense[k][0]) * u;
    y[i] = dense[k][1] + (dense[k + 1][1] - dense[k][1]) * u;
  }

  const cx = pts.reduce((a, p) => a + p[0], 0) / m, cy = pts.reduce((a, p) => a + p[1], 0) / m;
  const tx = new Float64Array(n), ty = new Float64Array(n), nx = new Float64Array(n), ny = new Float64Array(n);
  const w = Math.max(1, Math.round(1.5 / step)); // suaviza la tangente (~1,5 mm a cada lado)
  for (let i = 0; i < n; i++) {
    const a = Math.max(0, i - w), b = Math.min(n - 1, i + w);
    let dx = x[b] - x[a], dy = y[b] - y[a];
    const l = Math.hypot(dx, dy) || 1; dx /= l; dy /= l;
    tx[i] = dx; ty[i] = dy;
    let ax = dy, ay = -dx; // vestibular = hacia afuera del centro del arco
    if (ax * (x[i] - cx) + ay * (y[i] - cy) < 0) { ax = -ax; ay = -ay; }
    nx[i] = ax; ny[i] = ay;
  }
  return { x, y, nx, ny, tx, ty, step, length, n, usedEllipse: !!arc };
}

export function curveAt(c: Curve, s: number) {
  const f = Math.max(0, Math.min(c.n - 1, s / c.step));
  const i = Math.floor(f), j = Math.min(c.n - 1, i + 1), u = f - i;
  const L = (a: Float64Array) => a[i] + (a[j] - a[i]) * u;
  return { x: L(c.x), y: L(c.y), nx: L(c.nx), ny: L(c.ny), tx: L(c.tx), ty: L(c.ty) };
}

// ---------------------------------------------------------------- panorámica

export interface PanoOpts {
  zMin: number; zMax: number;
  thickness: number;       // mm (perpendicular a la curva)
  mode: 'avg' | 'max';
  pixelMM: number;
}
export interface Plane { w: number; h: number; data: Float32Array; pixelMM: number }

export function buildPano(g: Geom, c: Curve, o: PanoOpts): Plane {
  const px = o.pixelMM;
  const w = Math.max(2, Math.min(5000, Math.floor(c.length / px) + 1));
  const h = Math.max(2, Math.min(3000, Math.floor((o.zMax - o.zMin) / px) + 1));
  const data = new Float32Array(w * h);
  const nOff = Math.max(1, Math.min(24, Math.round(o.thickness / px)));
  const offStep = nOff > 1 ? o.thickness / (nOff - 1) : 0;
  // movimiento por fila (z decrece hacia abajo)
  const dzI = [-px * g.ax[0][2] / g.spacing[0], -px * g.ax[1][2] / g.spacing[1], -px * g.ax[2][2] / g.spacing[2]];
  const acc = new Float32Array(h);
  for (let col = 0; col < w; col++) {
    const p = curveAt(c, col * px);
    if (o.mode === 'max') acc.fill(-Infinity); else acc.fill(0);
    for (let m = 0; m < nOff; m++) {
      const off = nOff > 1 ? -o.thickness / 2 + m * offStep : 0;
      let [fi, fj, fk] = idx(g, p.x + p.nx * off, p.y + p.ny * off, o.zMax);
      for (let r = 0; r < h; r++) {
        const v = tri(g, fi, fj, fk);
        if (o.mode === 'max') { if (v > acc[r]) acc[r] = v; } else acc[r] += v;
        fi += dzI[0]; fj += dzI[1]; fk += dzI[2];
      }
    }
    for (let r = 0; r < h; r++) data[r * w + col] = o.mode === 'max' ? acc[r] : acc[r] / nOff;
  }
  return { w, h, data, pixelMM: px };
}

// ---------------------------------------------------------------- corte transversal

export interface CrossOpts { zMin: number; zMax: number; halfWidth: number; pixelMM: number; thickness: number }

/** Corte perpendicular a la curva en `s` mm. Vestibular a la izquierda. */
export function buildCross(g: Geom, c: Curve, s: number, o: CrossOpts): Plane {
  const px = o.pixelMM;
  const w = Math.max(2, Math.floor((2 * o.halfWidth) / px) + 1);
  const h = Math.max(2, Math.floor((o.zMax - o.zMin) / px) + 1);
  const data = new Float32Array(w * h);
  const p = curveAt(c, s);
  const nT = o.thickness > px ? 3 : 1;
  const dzI = [-px * g.ax[0][2] / g.spacing[0], -px * g.ax[1][2] / g.spacing[1], -px * g.ax[2][2] / g.spacing[2]];
  for (let col = 0; col < w; col++) {
    const u = o.halfWidth - col * px;
    for (let q = 0; q < nT; q++) {
      const tau = nT > 1 ? (q - 1) * (o.thickness / 2) : 0;
      let [fi, fj, fk] = idx(g, p.x + p.nx * u + p.tx * tau, p.y + p.ny * u + p.ty * tau, o.zMax);
      for (let r = 0; r < h; r++) {
        data[r * w + col] += tri(g, fi, fj, fk) / nT;
        fi += dzI[0]; fj += dzI[1]; fk += dzI[2];
      }
    }
  }
  return { w, h, data, pixelMM: px };
}

// ---------------------------------------------------------------- dibujo

/** Escala de grises según la ventana, con nitidez opcional (matriz 3×3). */
import { lut } from './look';
export function planeToImage(pl: Plane, lower: number, upper: number, sharpen: number): ImageData {
  const { w, h, data } = pl;
  const span = Math.max(1e-6, upper - lower);
  const g8 = new Uint8ClampedArray(w * h);
  for (let i = 0; i < data.length; i++) g8[i] = ((data[i] - lower) / span) * 255;
  const img = new ImageData(w, h);
  const out = img.data;
  const L = lut();
  const a = sharpen;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      let v = g8[i];
      if (a > 0 && x > 0 && y > 0 && x < w - 1 && y < h - 1) {
        v = g8[i] * (1 + 4 * a) - a * (g8[i - 1] + g8[i + 1] + g8[i - w] + g8[i + w]);
      }
      const o = i * 4;
      const q = (v < 0 ? 0 : v > 255 ? 255 : v | 0) * 3;
      out[o] = L[q]; out[o + 1] = L[q + 1]; out[o + 2] = L[q + 2]; out[o + 3] = 255;
    }
  }
  return img;
}
