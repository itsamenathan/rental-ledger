import { describe, expect, it } from "vite-plus/test";
import { applyFilter, rgba, type Rgba } from "./image.ts";

/** A grey page with dark text-like bars and one faint, 2 px horizontal stroke (a soft thermal-print line). */
function receipt(): Rgba {
  const img = rgba(300, 400);
  const d = img.data;
  for (let y = 0; y < 400; y++)
    for (let x = 0; x < 300; x++) {
      let v = 215 + ((x * 7 + y * 13) % 5) - 2; // paper with a little grain
      if (y % 40 < 4 && x > 20 && x < 280 && y < 300) v = 70; // dark print
      if ((y === 350 || y === 351) && x > 40 && x < 260) v = 172; // faint 2 px stroke: 0.8 of the paper
      const j = (y * 300 + x) * 4;
      d[j] = d[j + 1] = d[j + 2] = v;
      d[j + 3] = 255;
    }
  return img;
}
const at = (im: Rgba, x: number, y: number) => im.data[(y * im.width + x) * 4]!;

describe("enhanced filter", () => {
  it("keeps a faint thin stroke dark and the paper white", () => {
    const out = applyFilter(receipt(), "enhanced");
    expect(at(out, 150, 350)).toBeLessThan(190); // the old smoothstep curve left it at ~240
    expect(at(out, 150, 370)).toBeGreaterThan(240);
    expect(at(out, 150, 21)).toBeGreaterThan(240);
    expect(at(out, 150, 41)).toBeLessThan(40);
  });

  it("B&W turns the faint stroke black too", () => {
    const out = applyFilter(receipt(), "bw");
    expect(at(out, 150, 350)).toBe(0);
    expect(at(out, 150, 370)).toBe(255);
  });

  it("is grayscale, not thresholded", () => {
    const out = applyFilter(receipt(), "enhanced");
    const values = new Set<number>();
    for (let i = 0; i < out.data.length; i += 4) values.add(out.data[i]!);
    expect(values.size).toBeGreaterThan(10);
  });

  it("evens out a hard-edged shadow but keeps a solid logo dark", () => {
    const img = rgba(400, 600);
    const d = img.data;
    for (let y = 0; y < 600; y++)
      for (let x = 0; x < 400; x++) {
        let v = 220;
        if (x > 200 && y > 300) v = 132; // a hand's shadow: 0.6 of the light, sharp edge
        if ((x - 100) ** 2 + (y - 150) ** 2 < 80 ** 2) v = 45; // a logo's dark disc (~0.2, as on a real receipt)
        if (y % 30 < 3 && x % 50 < 30) v *= 0.35; // print, in and out of the shadow
        const j = (y * 400 + x) * 4;
        d[j] = d[j + 1] = d[j + 2] = v;
        d[j + 3] = 255;
      }
    const out = applyFilter(img, "enhanced");
    expect(at(out, 300, 455)).toBeGreaterThan(230); // paper in the shadow
    expect(at(out, 210, 315)).toBeGreaterThan(230); // just inside the shadow's edge
    expect(at(out, 310, 451)).toBeLessThan(60); // print in the shadow
    expect(at(out, 100, 150)).toBeLessThan(60); // the logo
  });
});
