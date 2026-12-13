// Panel de vía aérea: lanza la segmentación, muestra volúmenes por zona y pinta los colores sobre los cortes.
import { Enums } from '@cornerstonejs/core';
import { segmentAirway, REGIONS, type AirwayResult } from './airway';
import type { Geom } from './pano';

interface Deps {
  engine: () => any;
  geom: () => Geom | null;
  stats: () => { min: number; hu: boolean } | null;
  setLoading: (t: string | null, f?: number) => void;
  toast: (m: string, ms?: number) => void;
}
const MPR = [{ id: 'axial', el: 'vp-axial' }, { id: 'coronal', el: 'vp-coronal' }, { id: 'sagittal', el: 'vp-sagittal' }];
const $ = (id: string) => document.getElementById(id) as HTMLElement;

export function initAirway(d: Deps) {
  let res: AirwayResult | null = null;
  let resGeom: Geom | null = null;
  let show = true;
  let busy = false;
  const panel = $('airway-panel');
  const canv: Record<string, HTMLCanvasElement> = {};

  MPR.forEach(({ id, el }) => {
    const host = $(el).parentElement!;
    const c = document.createElement('canvas');
    c.className = 'airway-ov';
    host.appendChild(c);
    canv[id] = c;
    $(el).addEventListener(Enums.Events.IMAGE_RENDERED, () => schedule());
    $(el).addEventListener(Enums.Events.CAMERA_MODIFIED, () => schedule());
  });
  window.addEventListener('resize', () => schedule());

  let raf = 0;
  function schedule() { if (!raf) raf = requestAnimationFrame(() => { raf = 0; paint(); }); }

  function paint() {
    MPR.forEach(({ id }) => {
      const c = canv[id];
      const ctx = c.getContext('2d')!;
      if (!res || !resGeom || !show || panel.classList.contains('hidden')) { ctx.clearRect(0, 0, c.width, c.height); c.style.display = 'none'; return; }
      c.style.display = '';
      const vp: any = d.engine()?.getViewport(id);
      if (!vp) return;
      const el = vp.element as HTMLElement;
      const w = el.clientWidth, h = el.clientHeight;
      const step = 2;
      const gw = Math.max(1, Math.ceil(w / step)), gh = Math.max(1, Math.ceil(h / step));
      if (c.width !== gw || c.height !== gh) { c.width = gw; c.height = gh; }
      c.style.left = el.offsetLeft + 'px'; c.style.top = el.offsetTop + 'px';
      c.style.width = w + 'px'; c.style.height = h + 'px';
      let P0: number[], Px: number[], Py: number[];
      try { P0 = vp.canvasToWorld([0, 0]); Px = vp.canvasToWorld([w, 0]); Py = vp.canvasToWorld([0, h]); } catch { return; }
      const g = resGeom, f = res.factor, [nx, ny, nz] = res.dims;
      const sp = g.spacing.map((s) => s * f);
      const o = [0, 1, 2].map((cc) => g.origin[cc] + ((f - 1) / 2) * (g.spacing[0] * g.ax[0][cc] + g.spacing[1] * g.ax[1][cc] + g.spacing[2] * g.ax[2][cc]));
      // world = o + I*sp0*ax0 + ... → índice reducido (ejes ortonormales)
      const proj = (v: number[], a: number) => (v[0] * g.ax[a][0] + v[1] * g.ax[a][1] + v[2] * g.ax[a][2]) / sp[a];
      const base = [0, 1, 2].map((a) => proj([P0[0] - o[0], P0[1] - o[1], P0[2] - o[2]], a));
      const du = [0, 1, 2].map((a) => proj([(Px[0] - P0[0]) / gw, (Px[1] - P0[1]) / gw, (Px[2] - P0[2]) / gw], a));
      const dv = [0, 1, 2].map((a) => proj([(Py[0] - P0[0]) / gh, (Py[1] - P0[1]) / gh, (Py[2] - P0[2]) / gh], a));
      const img = ctx.createImageData(gw, gh);
      const px = img.data, L = res.labels;
      const col = REGIONS.reduce((m, r) => { m[r.label] = r.color; return m; }, {} as Record<number, readonly number[]>);
      for (let y = 0; y < gh; y++) {
        for (let x = 0; x < gw; x++) {
          const I = Math.round(base[0] + (x + 0.5) * du[0] + (y + 0.5) * dv[0]);
          const J = Math.round(base[1] + (x + 0.5) * du[1] + (y + 0.5) * dv[1]);
          const K = Math.round(base[2] + (x + 0.5) * du[2] + (y + 0.5) * dv[2]);
          if (I < 0 || J < 0 || K < 0 || I >= nx || J >= ny || K >= nz) continue;
          const lab = L[K * nx * ny + J * nx + I];
          if (!lab) continue;
          const cc = col[lab]; const p = (y * gw + x) * 4;
          px[p] = cc[0]; px[p + 1] = cc[1]; px[p + 2] = cc[2]; px[p + 3] = 105;
        }
      }
      ctx.putImageData(img, 0, 0);
    });
  }

  function render() {
    if (!res) return;
    const tb = $('airway-table');
    tb.innerHTML = '';
    let total = 0, anyPartial = false;
    res.regions.forEach((r) => {
      const tr = document.createElement('tr');
      const c = REGIONS.find((x) => x.label === r.label)!.color;
      tr.innerHTML = `<td><span class="sw" style="background:rgb(${c.join(',')})"></span></td><td></td><td class="num"></td>`;
      (tr.children[1] as HTMLElement).textContent = r.name;
      (tr.children[2] as HTMLElement).textContent = r.present ? `${r.ml.toFixed(1).replace('.', ',')} cm³${r.partial ? ' *' : ''}` : 'no se observa';
      if (!r.present) tr.classList.add('absent');
      if (r.present) { total += r.ml; if (r.partial) anyPartial = true; }
      tb.appendChild(tr);
    });
    const tr = document.createElement('tr');
    tr.className = 'total';
    tr.innerHTML = '<td></td><td>Total</td><td class="num"></td>';
    (tr.children[2] as HTMLElement).textContent = `${total.toFixed(1).replace('.', ',')} cm³${anyPartial ? ' *' : ''}`;
    tb.appendChild(tr);
    $('airway-notes').textContent = res.notes.join(' ');
    const sl = $('airway-thr') as HTMLInputElement;
    sl.dataset.auto = String(res.autoThreshold);
    $('airway-thr-val').textContent = Math.round(res.threshold).toString();
  }

  async function run(thr: number | null) {
    const g = d.geom(), st = d.stats();
    if (!g || !st || busy) { if (!g) d.toast('Primero abre un examen.'); return; }
    busy = true;
    try {
      d.setLoading('Segmentando vía aérea…', 0);
      res = await segmentAirway(g, st, thr, (t, f) => d.setLoading(t, f));
      resGeom = g;
      d.setLoading(null);
      panel.classList.remove('hidden');
      $('btn-airway').classList.add('active');
      render();
      schedule();
    } catch (e: any) {
      console.error(e);
      d.setLoading(null);
      d.toast('No se pudo segmentar la vía aérea: ' + (e?.message || e), 8000);
    } finally { busy = false; }
  }

  // controles
  const sl = $('airway-thr') as HTMLInputElement;
  $('btn-airway').onclick = () => {
    if (!panel.classList.contains('hidden')) { panel.classList.add('hidden'); $('btn-airway').classList.remove('active'); schedule(); return; }
    if (res && resGeom === d.geom()) { panel.classList.remove('hidden'); $('btn-airway').classList.add('active'); schedule(); return; }
    sl.value = '0';
    run(null);
  };
  $('airway-close').onclick = () => { panel.classList.add('hidden'); $('btn-airway').classList.remove('active'); schedule(); };
  $('airway-show').onclick = () => { show = !show; $('airway-show').classList.toggle('active', show); schedule(); };
  sl.oninput = () => {
    const st = d.stats(); if (!res || !st) return;
    const span = st.hu ? 300 : Math.abs(res.autoThreshold - st.min) * 0.5 || 100;
    $('airway-thr-val').textContent = Math.round(res.autoThreshold + (Number(sl.value) / 100) * span).toString();
  };
  sl.onchange = () => {
    const st = d.stats(); if (!res || !st) return;
    const span = st.hu ? 300 : Math.abs(res.autoThreshold - st.min) * 0.5 || 100;
    run(Number(sl.value) === 0 ? null : res.autoThreshold + (Number(sl.value) / 100) * span);
  };
  $('airway-redo').onclick = () => { sl.value = '0'; run(null); };

  return {
    reset() { res = null; resGeom = null; panel.classList.add('hidden'); $('btn-airway').classList.remove('active'); schedule(); },
  };
}
