// v2.4 Phase 162 (ADDR-V24-05/07): address search settings routes (162-02 adds the geocode + test routes here).
// Never log or echo search text, the upstream URL or the upstream body.
import type { Express, NextFunction, Request, RequestHandler, Response } from "express";
import type { AuthedRequest } from "./auth";
import { requirePermission } from "./rbac";
import { PERMISSIONS } from "./lib/permissions";
import { getGeocoderConfig, parseGeocoderSettingsInput, saveGeocoderConfig } from "./lib/geocoderConfigDb";

export type GeocodeRouteDeps = {
  wrap: (fn: (req: Request, res: Response, next: NextFunction) => Promise<unknown>) => RequestHandler;
};

const usernameOf = (req: Request): string => (req as AuthedRequest).user!.creds.username;

export function registerGeocodeRoutes(app: Express, _deps: GeocodeRouteDeps): void {
  app.get("/api/settings/geocoder", ...requirePermission(PERMISSIONS.SETTINGS_MANAGE), (_req, res) => {
    res.json(getGeocoderConfig());
  });

  app.put("/api/settings/geocoder", ...requirePermission(PERMISSIONS.SETTINGS_MANAGE), (req, res) => {
    const parsed = parseGeocoderSettingsInput(req.body);
    if (!parsed.ok) return res.status(400).json({ error: parsed.error, code: "GEOCODER_SETTINGS_INVALID" });
    return res.json(saveGeocoderConfig(parsed.value, usernameOf(req)));
  });
}
