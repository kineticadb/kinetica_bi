/** Phase 173 (MEXP-V26-03): the built-in one-page PDF writer (JPEG image, landscape Letter / A4). */
import { describe, it, expect } from "vitest";
import { buildImagePdf, fitImageOnPage, PDF_PAGE_SIZES, dataUrlToBytes } from "./pdfWriter";

// A stand-in "JPEG": the writer embeds the bytes verbatim (DCTDecode), so any bytes do,
// including ones that are not valid Latin-1 text.
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x80, 0x0a, 0x0d, 0xff, 0xd9]);

const latin1 = (b: Uint8Array) => Array.from(b, (c) => String.fromCharCode(c)).join("");

function parse(bytes: Uint8Array) {
  const s = latin1(bytes);
  const startxref = Number(/startxref\s+(\d+)\s+%%EOF\s*$/.exec(s)![1]);
  const xrefBody = s.slice(startxref);
  const m = /^xref\s+0 (\d+)\s+([\s\S]*?)trailer/.exec(xrefBody)!;
  const size = Number(m[1]);
  const entries = m[2].trim().split(/\r?\n/).map((l) => l.trim());
  return { s, startxref, size, entries };
}

describe("MEXP pdf writer", () => {
  it("MEXP-P1 page sizes are landscape points", () => {
    expect(PDF_PAGE_SIZES.letter).toEqual([792, 612]);
    expect(PDF_PAGE_SIZES.a4).toEqual([841.89, 595.28]);
  });

  it("MEXP-P2 header, binary marker, objects at the xref offsets, trailer and startxref", () => {
    const pdf = buildImagePdf(JPEG, 2000, 1000, "letter");
    const { s, startxref, size, entries } = parse(pdf);
    expect(s.startsWith("%PDF-1.4\n%")).toBe(true);
    expect(s.slice(startxref, startxref + 4)).toBe("xref");
    expect(size).toBe(6);
    expect(entries[0]).toBe("0000000000 65535 f");
    for (let n = 1; n < size; n++) {
      const [off, gen, kind] = entries[n].split(" ");
      expect(off).toHaveLength(10);
      expect(gen).toBe("00000");
      expect(kind).toBe("n");
      expect(s.slice(Number(off), Number(off) + `${n} 0 obj`.length)).toBe(`${n} 0 obj`);
    }
    expect(s).toMatch(/trailer\s*<<\s*\/Size 6\s*\/Root 1 0 R\s*>>/);
    expect(s.trimEnd().endsWith("%%EOF")).toBe(true);
  });

  it("MEXP-P3 Letter landscape MediaBox; the image XObject is DCTDecode with the JPEG bytes verbatim", () => {
    const pdf = buildImagePdf(JPEG, 2000, 1000, "letter");
    const s = latin1(pdf);
    expect(s).toContain("/MediaBox [0 0 792 612]");
    expect(s).toMatch(/\/Type \/XObject\s*\/Subtype \/Image\s*\/Width 2000\s*\/Height 1000\s*\/ColorSpace \/DeviceRGB\s*\/BitsPerComponent 8\s*\/Filter \/DCTDecode\s*\/Length 11/);
    const at = s.indexOf("stream\n", s.indexOf("/Filter /DCTDecode")) + "stream\n".length;
    expect(Array.from(pdf.slice(at, at + JPEG.length))).toEqual(Array.from(JPEG));
    expect(s.slice(at + JPEG.length, at + JPEG.length + "\nendstream".length)).toBe("\nendstream");
  });

  it("MEXP-P4 A4 landscape MediaBox", () => {
    expect(latin1(buildImagePdf(JPEG, 100, 100, "a4"))).toContain("/MediaBox [0 0 841.89 595.28]");
  });

  it("MEXP-P5 the content stream draws the image fitted and centred; its /Length is exact", () => {
    const pdf = buildImagePdf(JPEG, 2000, 1000, "letter");
    const s = latin1(pdf);
    const fit = fitImageOnPage(2000, 1000, 792, 612);
    const ops = `q ${fit.w} 0 0 ${fit.h} ${fit.x} ${fit.y} cm /Im0 Do Q`;
    const m = /<<\s*\/Length (\d+)\s*>>\nstream\n([\s\S]*?)\nendstream/.exec(s)!;
    expect(m[2]).toBe(ops);
    expect(Number(m[1])).toBe(ops.length);
  });

  it("MEXP-P6 fitImageOnPage keeps the aspect ratio inside a 24 pt margin and centres", () => {
    // wide image: width-limited
    expect(fitImageOnPage(2000, 1000, 792, 612)).toEqual({ x: 24, y: 120, w: 744, h: 372 });
    // tall image: height-limited
    const t = fitImageOnPage(500, 1000, 792, 612);
    expect(t.h).toBe(564);
    expect(t.w).toBe(282);
    expect(t.x).toBe(255);
    expect(t.y).toBe(24);
  });

  it("MEXP-P7 dataUrlToBytes decodes a base64 data URL", () => {
    expect(Array.from(dataUrlToBytes("data:image/jpeg;base64,/9j/"))).toEqual([0xff, 0xd8, 0xff]);
  });
});
