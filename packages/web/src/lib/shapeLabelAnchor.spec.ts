/**
 * 167-04 (live UAT): a boundary pick can be a MULTIPOLYGON (New York has islands). OL's MultiPolygon has
 * no getInteriorPoint(), so placing the shape's label crashed the whole map widget.
 */
import { describe, it, expect } from "vitest";
import Polygon from "ol/geom/Polygon";
import MultiPolygon from "ol/geom/MultiPolygon";
import { shapeLabelAnchor } from "./shapeLabelAnchor";

const square = (x: number, y: number, s: number) => [[[x, y], [x + s, y], [x + s, y + s], [x, y + s], [x, y]]];

describe("shapeLabelAnchor", () => {
  it("polygon → its interior point", () => {
    const [x, y] = shapeLabelAnchor(new Polygon(square(0, 0, 10)));
    expect(x).toBeCloseTo(5);
    expect(y).toBeCloseTo(5);
  });
  it("multipolygon → interior point of the LARGEST part (not the first)", () => {
    const g = new MultiPolygon([square(100, 100, 1), square(0, 0, 10)]);
    const [x, y] = shapeLabelAnchor(g);
    expect(x).toBeCloseTo(5);
    expect(y).toBeCloseTo(5);
  });
});
