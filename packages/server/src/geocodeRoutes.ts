// v2.4 Phase 162 (ADDR-V24-02/04/05/07): address search settings + geocode routes.
// Never log or echo search text, the upstream URL or the upstream body. Errors on the geocode
// path are answered here and never passed to next() (errorMiddleware logs the error object).
import type { Express, NextFunction, Request, RequestHandler, Response } from "express";
import { z } from "zod/v4";
import { GEOCODE_ERROR_CODES } from "@kinetica-bi/shared";
import type { AuthedRequest } from "./auth";
import { requirePermission } from "./rbac";
import { PERMISSIONS } from "./lib/permissions";
import { getGeocoderConfig, parseGeocoderSettingsInput, saveGeocoderConfig } from "./lib/geocoderConfigDb";
import { GeocodeError, getGeocodeService } from "./lib/geocode/geocodeService";

export type GeocodeRouteDeps = {
  wrap: (fn: (req: Request, res: Response, next: NextFunction) => Promise<unknown>) => RequestHandler;
};

const usernameOf = (req: Request): string => (req as AuthedRequest).user!.creds.username;

const finite = z.number().finite();
const SearchSchema = z
  .object({
    q: z.string().trim().min(1).max(200),
    mode: z.enum(["suggest", "search"]),
    view: z
      .object({
        lon: finite.min(-180).max(180),
        lat: finite.min(-90).max(90),
        zoom: finite.min(0).max(30),
        bbox: z.tuple([finite, finite, finite, finite]),
      })
      .strict(),
  })
  .strict();

const UNAVAILABLE = "Address search is unavailable right now.";

function sendGeocodeError(res: Response, e: unknown): void {
  const kind = e instanceof GeocodeError ? e.kind : "provider";
  switch (kind) {
    case "off":
      res.status(409).json({ error: "Address search is not set up.", code: GEOCODE_ERROR_CODES.off });
      return;
    case "suggestNotAllowed":
      res.status(400).json({
        error: "Suggestions while typing are off for address search. Press Enter to search.",
        code: GEOCODE_ERROR_CODES.suggestNotAllowed,
      });
      return;
    case "busy":
      res.setHeader("Retry-After", "2");
      res.status(429).json({ error: "Search is busy, try again in a moment.", code: GEOCODE_ERROR_CODES.busy });
      return;
    case "timeout":
      res.status(504).json({ error: UNAVAILABLE, code: GEOCODE_ERROR_CODES.timeout });
      return;
    default:
      res.status(502).json({ error: UNAVAILABLE, code: GEOCODE_ERROR_CODES.provider });
  }
}

export function registerGeocodeRoutes(app: Express, deps: GeocodeRouteDeps): void {
  app.get("/api/settings/geocoder", ...requirePermission(PERMISSIONS.SETTINGS_MANAGE), (_req, res) => {
    res.json(getGeocoderConfig());
  });

  app.put("/api/settings/geocoder", ...requirePermission(PERMISSIONS.SETTINGS_MANAGE), (req, res) => {
    const parsed = parseGeocoderSettingsInput(req.body);
    if (!parsed.ok) return res.status(400).json({ error: parsed.error, code: "GEOCODER_SETTINGS_INVALID" });
    return res.json(saveGeocoderConfig(parsed.value, usernameOf(req)));
  });

  // Tests the UNSAVED form values; never writes the stored setting.
  app.post("/api/settings/geocoder/test", ...requirePermission(PERMISSIONS.SETTINGS_MANAGE), deps.wrap(async (req, res) => {
    const parsed = parseGeocoderSettingsInput(req.body);
    if (!parsed.ok) return res.status(400).json({ error: parsed.error, code: "GEOCODER_SETTINGS_INVALID" });
    const result = await getGeocodeService().test(parsed.value);
    return res.json(result);
  }));

  // Any signed-in user (requireAuth covers /api). Never returns the URL.
  app.get("/api/geocode/status", (_req, res) => {
    res.json(getGeocodeService().status());
  });

  // Any signed-in user. The search text travels in the body and is never logged.
  app.post("/api/geocode/search", deps.wrap(async (req, res) => {
    const parsed = SearchSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "Invalid search.", code: GEOCODE_ERROR_CODES.invalid });
    try {
      return res.json(await getGeocodeService().search(parsed.data));
    } catch (e) {
      return sendGeocodeError(res, e);
    }
  }));
}
