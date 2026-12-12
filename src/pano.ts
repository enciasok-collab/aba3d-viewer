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
  length: number;                        // mm
  n: number;
}

/** Spline Catmull-Rom por los puntos de control, remuestreada cada `step` mm. */
export function buildCurve(ctrl: [number, number][], step = 0.1): Curve | null {
  if (ctrl.length < 2) return null;
  let pts = ctrl.map((p) => [p[0], p[1]] as [number, number]);
  // Convención radiológica: de derecha a izquierda del paciente (x creciente)
  if (pts[pts.length - 1][0] < pts[0][0]) pts = pts.reverse();

  const dense: [number, number][] = [];
  const m = pts.length;
  for (let i = 0; i < m - 1; i++) {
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
  dense.push(pts[m - 1]);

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
  return { x, y, nx, ny, tx, ty, step, length, n };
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
export function planeToImage(pl: Plane, lower: number, upper: number, sharpen: number): ImageData {
  const { w, h, data } = pl;
  const span = Math.max(1e-6, upper - lower);
  const g8 = new Uint8ClampedArray(w * h);
  for (let i = 0; i < data.length; i++) g8[i] = ((data[i] - lower) / span) * 255;
  const img = new ImageData(w, h);
  const out = img.data;
  const a = sharpen;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      let v = g8[i];
      if (a > 0 && x > 0 && y > 0 && x < w - 1 && y < h - 1) {
        v = g8[i] * (1 + 4 * a) - a * (g8[i - 1] + g8[i + 1] + g8[i - w] + g8[i + w]);
      }
      const o = i * 4;
      out[o] = out[o + 1] = out[o + 2] = v; out[o + 3] = 255;
    }
  }
  return img;
}
