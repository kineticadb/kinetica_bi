/**
 * Phase 173 (MEXP-V26-03): a tiny PDF writer for the map export. One landscape page (Letter or
 * A4) holding one JPEG image (embedded verbatim as a DCTDecode XObject), fitted and centred
 * inside a margin. No dependency.
 *
 * Objects: 1 Catalog, 2 Pages, 3 Page, 4 content stream, 5 image. Offsets in the xref table
 * are byte offsets, so the file is built as bytes (the JPEG is binary).
 */
import type { MapExportPage } from "./mapExport";

/** Landscape page sizes in points (1/72 in). */
export const PDF_PAGE_SIZES: Record<MapExportPage, [number, number]> = {
  letter: [792, 612],
  a4: [841.89, 595.28],
};

export const PDF_MARGIN_PT = 24;

const round2 = (n: number) => Math.round(n * 100) / 100;

/** Where the image goes on the page (points, PDF origin bottom-left): aspect kept, centred. */
export function fitImageOnPage(imgW: number, imgH: number, pageW: number, pageH: number, margin = PDF_MARGIN_PT) {
  const s = Math.min((pageW - 2 * margin) / imgW, (pageH - 2 * margin) / imgH);
  const w = imgW * s;
  const h = imgH * s;
  return { x: round2((pageW - w) / 2), y: round2((pageH - h) / 2), w: round2(w), h: round2(h) };
}

/** Bytes of a base64 data URL (e.g. canvas.toDataURL("image/jpeg")). */
export function dataUrlToBytes(dataUrl: string): Uint8Array {
  const b64 = dataUrl.slice(dataUrl.indexOf(",") + 1);
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** ASCII text to bytes (everything this writer emits besides the JPEG is ASCII). */
const ascii = (s: string) => {
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i) & 0xff;
  return out;
};

/** A one-page PDF with the JPEG fitted on a landscape Letter / A4 page. */
export function buildImagePdf(jpeg: Uint8Array, imgW: number, imgH: number, page: MapExportPage): Uint8Array<ArrayBuffer> {
  const [pw, ph] = PDF_PAGE_SIZES[page];
  const fit = fitImageOnPage(imgW, imgH, pw, ph);
  const content = `q ${fit.w} 0 0 ${fit.h} ${fit.x} ${fit.y} cm /Im0 Do Q`;

  const chunks: Uint8Array[] = [];
  let length = 0;
  const push = (b: Uint8Array) => {
    chunks.push(b);
    length += b.length;
  };
  const offsets: number[] = [];
  const obj = (n: number, body: string) => {
    offsets[n] = length;
    push(ascii(`${n} 0 obj\n${body}\nendobj\n`));
  };

  // The second line's high bytes mark the file as binary for transfer tools.
  push(ascii("%PDF-1.4\n%âãÏÓ\n"));
  obj(1, "<< /Type /Catalog /Pages 2 0 R >>");
  obj(2, "<< /Type /Pages /Kids [3 0 R] /Count 1 >>");
  obj(
    3,
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pw} ${ph}] /Resources << /XObject << /Im0 5 0 R >> >> /Contents 4 0 R >>`,
  );
  obj(4, `<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
  offsets[5] = length;
  push(
    ascii(
      `5 0 obj\n<< /Type /XObject /Subtype /Image /Width ${imgW} /Height ${imgH} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpeg.length} >>\nstream\n`,
    ),
  );
  push(jpeg);
  push(ascii("\nendstream\nendobj\n"));

  const xrefAt = length;
  const rows = ["0000000000 65535 f \n"];
  for (let n = 1; n <= 5; n++) rows.push(`${String(offsets[n]).padStart(10, "0")} 00000 n \n`);
  push(ascii(`xref\n0 6\n${rows.join("")}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xrefAt}\n%%EOF\n`));

  const out = new Uint8Array(length);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}
