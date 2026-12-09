// Phase 162 (ADDR-V24-05 / ADDR-V24-07): "Address search" section of the Settings page.
// Test sends the UNSAVED provider + URL and never saves; Save stores them via PUT.
// The privacy note is shown only for public Nominatim (typed addresses leave the network).
import { useEffect, useState } from "react";
import type { GeocoderProviderId, GeocoderSettings, GeocoderSettingsInput } from "@kinetica-bi/shared";
import { fetchGeocoderSettings, saveGeocoderSettings, testGeocoderSettings } from "../../api/client";
import { useToastStore } from "../../store/toast";

const PROVIDER_OPTIONS: { value: GeocoderProviderId; label: string }[] = [
  { value: "off", label: "Off" },
  { value: "photon", label: "Self-hosted (Photon)" },
  { value: "nominatim_public", label: "Public Nominatim (testing and demos only)" },
];

type Draft = { provider: GeocoderProviderId; url: string };
type Result = { ok: boolean; message: string };

const toDraft = (s: GeocoderSettings): Draft => ({ provider: s.provider, url: s.url ?? "" });

/** What Save/Test send: the URL only matters for self-hosted (the server ignores it otherwise). */
const toInput = (d: Draft): GeocoderSettingsInput =>
  d.provider === "photon" ? { provider: d.provider, url: d.url.trim() } : { provider: d.provider };

const errorMessage = (err: unknown, fallback: string) =>
  err instanceof Error && err.message ? err.message : fallback;

export function AddressSearchSettings() {
  const [loadState, setLoadState] = useState<"loading" | "error" | "ready">("loading");
  const [saved, setSaved] = useState<Draft | null>(null);
  const [draft, setDraft] = useState<Draft>({ provider: "off", url: "" });
  const [testing, setTesting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [result, setResult] = useState<Result | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetchGeocoderSettings()
      .then((s) => {
        if (cancelled) return;
        const d = toDraft(s);
        setSaved(d);
        setDraft(d);
        setLoadState("ready");
      })
      .catch(() => {
        if (!cancelled) setLoadState("error");
      });
    return () => {
      cancelled = true;
    };
  }, []);

  if (loadState === "loading") {
    return (
      <section className="app-settings-section" aria-labelledby="addr-settings-title">
        <h3 id="addr-settings-title">Address search</h3>
        <p className="muted">Loading...</p>
      </section>
    );
  }
  if (loadState === "error" || !saved) {
    return (
      <section className="app-settings-section" aria-labelledby="addr-settings-title">
        <h3 id="addr-settings-title">Address search</h3>
        <p className="app-settings-result" role="status" data-ok="false">
          Couldn't load the address search settings.
        </p>
      </section>
    );
  }

  const dirty = draft.provider !== saved.provider || (draft.provider === "photon" && draft.url !== saved.url);

  const update = (patch: Partial<Draft>) => {
    setDraft((d) => ({ ...d, ...patch }));
    setResult(null);
  };

  const handleTest = async () => {
    if (draft.provider === "off") {
      setResult({ ok: false, message: "Choose a provider to test." });
      return;
    }
    setTesting(true);
    setResult(null);
    try {
      const r = await testGeocoderSettings(toInput(draft));
      setResult({ ok: r.ok, message: r.message });
    } catch (err) {
      setResult({ ok: false, message: errorMessage(err, "Couldn't test the address search settings.") });
    } finally {
      setTesting(false);
    }
  };

  const handleSave = async () => {
    setSaving(true);
    setResult(null);
    try {
      const s = await saveGeocoderSettings(toInput(draft));
      const d = toDraft(s);
      setSaved(d);
      // Keep a URL typed for self-hosted even when the stored provider is another one.
      setDraft((cur) => ({ provider: d.provider, url: d.url || cur.url }));
      useToastStore.getState().showToast("Address search settings saved.", "info");
    } catch (err) {
      setResult({ ok: false, message: errorMessage(err, "Couldn't save the address search settings.") });
    } finally {
      setSaving(false);
    }
  };

  return (
    <section className="app-settings-section" aria-labelledby="addr-settings-title">
      <h3 id="addr-settings-title">Address search</h3>
      <p className="config-hint">
        Lets map users search for an address or place. Turn it on per map with "Show address search" in the
        map's settings.
      </p>

      <div className="ds-field">
        <span className="ds-field-label">Provider</span>
        <select
          className="ds-select"
          aria-label="Provider"
          value={draft.provider}
          onChange={(e) => update({ provider: e.target.value as GeocoderProviderId })}
        >
          {PROVIDER_OPTIONS.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
      </div>

      {draft.provider === "photon" && (
        <div className="ds-field">
          <span className="ds-field-label">Geocoder URL</span>
          <input
            className="ds-input"
            type="text"
            aria-label="Geocoder URL"
            placeholder="http://localhost:2322"
            value={draft.url}
            onChange={(e) => update({ url: e.target.value })}
          />
        </div>
      )}

      {draft.provider === "nominatim_public" && (
        <p className="app-settings-note" role="note">
          Typed addresses are sent to a third-party service (the public OpenStreetMap Nominatim server). Use it for
          testing and demos only: it allows about one search per second for the whole app, and searches run only
          when you press Enter.
        </p>
      )}

      <div className="ds-actions">
        <button
          type="button"
          className="ghost-sm"
          onClick={handleTest}
          disabled={testing || draft.provider === "off"}
        >
          {testing ? "Testing..." : "Test"}
        </button>
        <button type="button" className="btn-primary btn-sm" onClick={handleSave} disabled={!dirty || saving}>
          Save
        </button>
      </div>

      {result && (
        <p className="app-settings-result" role="status" data-ok={result.ok ? "true" : "false"}>
          {result.message}
        </p>
      )}
    </section>
  );
}
