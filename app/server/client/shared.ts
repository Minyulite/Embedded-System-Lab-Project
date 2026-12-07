// Helpers shared by the live dashboard (main.ts) and the measurement page (measure.ts).

export type Quality = 'none' | 'poor' | 'fair' | 'good';

export const el = (id: string): HTMLElement => {
  const element = document.getElementById(id);
  if (!element) throw new Error(`Missing element: ${id}`);
  return element;
};
export const canvas = (id: string): HTMLCanvasElement => {
  const element = el(id);
  if (!(element instanceof HTMLCanvasElement)) throw new Error(`Not a canvas: ${id}`);
  return element;
};

// Lab-monitor palette: IR always teal (the accent), red LED always coral.
export const INK = {
  ir: '#42ddc0', red: '#e5736b',
  grid: 'rgba(237,237,237,0.06)', axis: 'rgba(237,237,237,0.14)', label: '#85858b',
};
export const LABEL_FONT = '11px "IBM Plex Mono", ui-monospace, monospace';

/* Oscilloscope graticule: major divisions, plus minor ticks on the center line. */
export function drawGraticule(ctx: CanvasRenderingContext2D, left: number, top: number, plotW: number, plotH: number,
                       cols: number, rows: number, minorPerCol: number): void {
  ctx.lineWidth = 1;
  ctx.strokeStyle = INK.grid;
  ctx.beginPath();
  for (let c = 0; c <= cols; c++) {
    const xx = Math.round(left + c * plotW / cols) + 0.5;
    ctx.moveTo(xx, top); ctx.lineTo(xx, top + plotH);
  }
  for (let r = 0; r <= rows; r++) {
    const yy = Math.round(top + r * plotH / rows) + 0.5;
    ctx.moveTo(left, yy); ctx.lineTo(left + plotW, yy);
  }
  ctx.stroke();
  if (minorPerCol > 0) {
    const mid = Math.round(top + plotH / 2) + 0.5;
    const steps = cols * minorPerCol;
    ctx.strokeStyle = INK.axis;
    ctx.beginPath();
    for (let i = 0; i <= steps; i++) {
      const xx = Math.round(left + i * plotW / steps) + 0.5;
      const len = i % minorPerCol === 0 ? 4 : 2;
      ctx.moveTo(xx, mid - len); ctx.lineTo(xx, mid + len);
    }
    ctx.stroke();
  }
}

export function ageText(iso: string): string {
  const elapsed = Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 1000));
  if (elapsed < 2) return 'Just now';
  if (elapsed < 60) return `${elapsed}s ago`;
  if (elapsed < 3600) return `${Math.floor(elapsed / 60)}m ago`;
  return `${Math.floor(elapsed / 3600)}h ago`;
}
export function format(value: number | null | undefined, digits = 1): string {
  return value == null || !Number.isFinite(value) ? '—' : value.toFixed(digits);
}
export function setText(id: string, text: string): void {
  const target = el(id);
  if (target.textContent !== text) target.textContent = text;
}

export const signed = (v: number, digits = 1) => `${v > 0 ? '+' : v < 0 ? '−' : '±'}${Math.abs(v).toFixed(digits)}`;

export function duration(seconds: number | null): string {
  if (seconds == null || !Number.isFinite(seconds)) return '—';
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`;
  return `${Math.floor(s / 3600)}h ${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}m`;
}

export function prepareCanvas(id: string): { ctx: CanvasRenderingContext2D; w: number; h: number } | null {
  const target = canvas(id);
  const ctx = target.getContext('2d');
  if (!ctx) return null;
  const rect = target.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return null;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  target.width = Math.round(rect.width * dpr);
  target.height = Math.round(rect.height * dpr);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, rect.width, rect.height);
  return { ctx, w: rect.width, h: rect.height };
}

