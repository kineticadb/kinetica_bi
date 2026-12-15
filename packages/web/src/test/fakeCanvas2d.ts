/**
 * Phase 171 fix: a tiny software CanvasRenderingContext2D for jsdom (which has no canvas), good
 * enough for OpenLayers' vector HIT DETECTION: OL draws each feature's hit instructions into a
 * small (2 × hitTolerance + 1)² canvas and reads the alpha back with getImageData. Paths are
 * recorded in device pixels (current transform applied at moveTo/lineTo/arc time); fill() marks
 * pixels whose centre is inside the path (non-zero winding), stroke() marks pixels within half
 * the line width of a segment. Large canvases (real rendering) record nothing, so map renders
 * stay cheap. Everything else is a no-op.
 *
 * Usage: installFakeCanvas2d() in a spec (returns an uninstall function).
 */
type M = [number, number, number, number, number, number];
type Pt = [number, number];

const HIT_MAX_PIXELS = 64 * 64;

class FakeCtx2d {
  canvas: HTMLCanvasElement;
  private m: M = [1, 0, 0, 1, 0, 0];
  private stack: M[] = [];
  private subpaths: Pt[][] = [];
  private alpha: Uint8Array = new Uint8Array(0);
  private aw = 0;
  private ah = 0;
  lineWidth = 1;
  fillStyle: unknown = "#000";
  strokeStyle: unknown = "#000";
  globalAlpha = 1;
  [k: string]: unknown;

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
  }

  private buf(): Uint8Array {
    const w = this.canvas.width | 0;
    const h = this.canvas.height | 0;
    if (w !== this.aw || h !== this.ah) {
      this.aw = w;
      this.ah = h;
      this.alpha = new Uint8Array(w * h <= HIT_MAX_PIXELS ? w * h : 0);
    }
    return this.alpha;
  }
  private tx(x: number, y: number): Pt {
    const [a, b, c, d, e, f] = this.m;
    return [a * x + c * y + e, b * x + d * y + f];
  }
  private mul(n: M) {
    const [a, b, c, d, e, f] = this.m;
    this.m = [a * n[0] + c * n[1], b * n[0] + d * n[1], a * n[2] + c * n[3], b * n[2] + d * n[3], a * n[4] + c * n[5] + e, b * n[4] + d * n[5] + f];
  }

  save() { this.stack.push([...this.m] as M); }
  restore() { this.m = this.stack.pop() ?? [1, 0, 0, 1, 0, 0]; }
  setTransform(a: number | DOMMatrix2DInit = 1, b = 0, c = 0, d = 1, e = 0, f = 0) {
    if (typeof a === "object") {
      const o = a as { a?: number; b?: number; c?: number; d?: number; e?: number; f?: number };
      this.m = [o.a ?? 1, o.b ?? 0, o.c ?? 0, o.d ?? 1, o.e ?? 0, o.f ?? 0];
    } else this.m = [a, b, c, d, e, f];
  }
  resetTransform() { this.m = [1, 0, 0, 1, 0, 0]; }
  getTransform() { const [a, b, c, d, e, f] = this.m; return { a, b, c, d, e, f }; }
  transform(a: number, b: number, c: number, d: number, e: number, f: number) { this.mul([a, b, c, d, e, f]); }
  translate(x: number, y: number) { this.mul([1, 0, 0, 1, x, y]); }
  scale(x: number, y: number) { this.mul([x, 0, 0, y, 0, 0]); }
  rotate(r: number) { const c = Math.cos(r), s = Math.sin(r); this.mul([c, s, -s, c, 0, 0]); }

  beginPath() { this.subpaths = []; }
  moveTo(x: number, y: number) { this.subpaths.push([this.tx(x, y)]); }
  lineTo(x: number, y: number) {
    if (this.subpaths.length === 0) this.subpaths.push([]);
    this.subpaths[this.subpaths.length - 1].push(this.tx(x, y));
  }
  closePath() {
    const sp = this.subpaths[this.subpaths.length - 1];
    if (sp && sp.length) sp.push([sp[0][0], sp[0][1]]);
  }
  arc(x: number, y: number, r: number, a0: number, a1: number, ccw = false) {
    let sweep = a1 - a0;
    if (!ccw && sweep < 0) sweep += 2 * Math.PI;
    if (ccw && sweep > 0) sweep -= 2 * Math.PI;
    const n = 32;
    for (let i = 0; i <= n; i++) {
      const a = a0 + (sweep * i) / n;
      this.lineTo(x + r * Math.cos(a), y + r * Math.sin(a));
    }
  }
  rect(x: number, y: number, w: number, h: number) {
    this.moveTo(x, y); this.lineTo(x + w, y); this.lineTo(x + w, y + h); this.lineTo(x, y + h); this.closePath();
  }

  private eachPixel(test: (p: Pt) => boolean) {
    const a = this.buf();
    if (a.length === 0) return;
    for (let y = 0; y < this.ah; y++) {
      for (let x = 0; x < this.aw; x++) if (test([x + 0.5, y + 0.5])) a[y * this.aw + x] = 255;
    }
  }
  fill() {
    const subs = this.subpaths.map((s) => s.slice());
    this.eachPixel((p) => {
      let wn = 0;
      for (const s of subs) {
        for (let i = 0; i < s.length; i++) {
          const a = s[i];
          const b = s[(i + 1) % s.length];
          if (a[1] <= p[1]) {
            if (b[1] > p[1] && (b[0] - a[0]) * (p[1] - a[1]) - (p[0] - a[0]) * (b[1] - a[1]) > 0) wn++;
          } else if (b[1] <= p[1] && (b[0] - a[0]) * (p[1] - a[1]) - (p[0] - a[0]) * (b[1] - a[1]) < 0) wn--;
        }
      }
      return wn !== 0;
    });
  }
  stroke() {
    const subs = this.subpaths.map((s) => s.slice());
    const hw = Math.max(0.5, this.lineWidth / 2);
    this.eachPixel((p) => {
      for (const s of subs) {
        for (let i = 0; i + 1 < s.length; i++) {
          const a = s[i];
          const b = s[i + 1];
          const dx = b[0] - a[0];
          const dy = b[1] - a[1];
          const l2 = dx * dx + dy * dy;
          const t = l2 === 0 ? 0 : Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l2));
          if (Math.hypot(p[0] - (a[0] + t * dx), p[1] - (a[1] + t * dy)) <= hw) return true;
        }
      }
      return false;
    });
  }
  clearRect() { this.buf().fill(0); }
  fillRect() {}
  strokeRect() {}
  getImageData(_x: number, _y: number, w: number, h: number) {
    const a = this.buf();
    const data = new Uint8ClampedArray(w * h * 4);
    for (let i = 0; i < w * h && i < a.length; i++) data[i * 4 + 3] = a[i];
    return { data, width: w, height: h };
  }
  putImageData() {}
  createImageData(w: number, h: number) { return { data: new Uint8ClampedArray(w * h * 4), width: w, height: h }; }
  drawImage() {}
  setLineDash() {}
  getLineDash() { return []; }
  measureText() { return { width: 0 }; }
  fillText() {}
  strokeText() {}
  clip() {}
  createPattern() { return null; }
  createLinearGradient() { return { addColorStop() {} }; }
  createRadialGradient() { return { addColorStop() {} }; }
  isPointInPath() { return false; }
}

export function installFakeCanvas2d(): () => void {
  const proto = HTMLCanvasElement.prototype as unknown as { getContext: unknown };
  const original = proto.getContext;
  const contexts = new WeakMap<HTMLCanvasElement, FakeCtx2d>();
  proto.getContext = function (this: HTMLCanvasElement, kind: string) {
    if (kind !== "2d") return null;
    let ctx = contexts.get(this);
    if (!ctx) {
      ctx = new FakeCtx2d(this);
      contexts.set(this, ctx);
    }
    return ctx;
  };
  return () => {
    proto.getContext = original;
  };
}
