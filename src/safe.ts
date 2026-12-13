// Modo seguro: cortes axial, coronal y sagital dibujados en canvas 2D (sin WebGL).
import type { Geom } from './pano';
import { lut } from './look';

export interface Safe { show(): void; hide(): void; redraw(): void; reset(): void; isActive(): boolean; }

export function initSafe(host: HTMLElement, getGeom: () => Geom | null, getVOI: () => { lower: number; upper: number }): Safe {
  const root = document.createElement('div');
  root.id = 'safe';
  root.style.cssText = 'position:absolute;inset:0;z-index:20;display:none;background:#05090c;grid-template-columns:1fr 1fr 1fr;gap:2px;padding:2px';
  const names = ['Axial', 'Coronal', 'Sagital'];
  const cans: HTMLCanvasElement[] = [];
  const sls: HTMLInputElement[] = [];
  const labs: HTMLElement[] = [];
  const pos = [0, 0, 0];
  names.forEach((n, a) => {
    const cell = document.createElement('div');
    cell.style.cssText = 'display:flex;flex-direction:column;min-height:0;min-width:0;background:#000';
    const lab = document.createElement('div');
    lab.style.cssText = 'color:#2cc3b4;font:12px sans-serif;padding:4px 8px';
    const c = document.createElement('canvas');
    c.style.cssText = 'flex:1;min-height:0;width:100%;object-fit:contain;background:#000';
    const s = document.createElement('input');
    s.type = 'range'; s.style.cssText = 'width:100%;margin:4px 0';
    s.oninput = () => { pos[a] = Number(s.value); draw(a); };
    c.onwheel = (e) => { e.preventDefault(); const v = Math.max(Number(s.min), Math.min(Number(s.max), pos[a] + (e.deltaY > 0 ? 1 : -1))); pos[a] = v; s.value = String(v); draw(a); };
    cell.append(lab, c, s); root.appendChild(cell);
    cans.push(c); sls.push(s); labs.push(lab);
  });
  host.appendChild(root);
  let active = false;

  function draw(a: number) {
    const g = getGeom(); if (!g) return;
    const [nx, ny, nz] = g.dims, d = g.data;
    const { lower, upper } = getVOI();
    const sc = 255 / Math.max(1e-6, upper - lower);
    // a=0 axial (nx×ny, corte k); a=1 coronal (nx×nz, corte j); a=2 sagital (ny×nz, corte i)
    const w = a === 2 ? ny : nx, h = a === 0 ? ny : nz;
    const c = cans[a];
    if (c.width !== w || c.height !== h) { c.width = w; c.height = h; }
    const ctx = c.getContext('2d')!;
    const img = ctx.createImageData(w, h), o = img.data;
    const L = lut();
    const p = pos[a];
    for (let y = 0; y < h; y++) {
      const yy = a === 0 ? y : h - 1 - y; // en coronal/sagital el techo del volumen queda arriba
      for (let x = 0; x < w; x++) {
        const idx = a === 0 ? x + yy * nx + p * nx * ny : a === 1 ? x + p * nx + yy * nx * ny : p + x * nx + yy * nx * ny;
        let v = (d[idx] - lower) * sc; v = v < 0 ? 0 : v > 255 ? 255 : v | 0;
        const q = (y * w + x) * 4; o[q] = L[v * 3]; o[q + 1] = L[v * 3 + 1]; o[q + 2] = L[v * 3 + 2]; o[q + 3] = 255;
      }
    }
    ctx.putImageData(img, 0, 0);
    // proporción real según espaciado
    const sx = g.spacing[0], sy = a === 0 ? g.spacing[1] : g.spacing[2];
    c.style.aspectRatio = '';
    c.style.objectFit = 'contain';
    labs[a].textContent = `${names[a]} · corte ${p + 1}/${Number(sls[a].max) + 1} · modo seguro`;
    void sx; void sy;
  }

  function redraw() { if (active) [0, 1, 2].forEach(draw); }
  function reset() {
    const g = getGeom(); if (!g) return;
    const lim = [g.dims[2], g.dims[1], g.dims[0]];
    lim.forEach((n, a) => { sls[a].min = '0'; sls[a].max = String(n - 1); pos[a] = n >> 1; sls[a].value = String(pos[a]); });
    redraw();
  }
  return {
    show() { active = true; root.style.display = 'grid'; reset(); },
    hide() { active = false; root.style.display = 'none'; },
    redraw, reset, isActive: () => active,
  };
}
