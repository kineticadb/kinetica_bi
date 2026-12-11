/**
 * 167-04: where a shape's measurement pill sits. Polygons use OL's interior point (works for
 * non-convex lassos). A boundary pick can be a MultiPolygon (states with islands), which has no
 * getInteriorPoint — use the interior point of its largest part. Duck-typed (type-only OL imports)
 * so specs that mock OL modules are unaffected.
 */
import type Polygon from "ol/geom/Polygon";
import type MultiPolygon from "ol/geom/MultiPolygon";

export function shapeLabelAnchor(geom: Polygon | MultiPolygon): [number, number] {
  if (typeof (geom as Polygon).getInteriorPoint === "function") {
    const c = (geom as Polygon).getInteriorPoint().getCoordinates();
    return [c[0], c[1]];
  }
  const parts = (geom as MultiPolygon).getPolygons();
  let best = parts[0];
  for (const p of parts) if (p.getArea() > best.getArea()) best = p;
  const c = best.getInteriorPoint().getCoordinates();
  return [c[0], c[1]];
}
