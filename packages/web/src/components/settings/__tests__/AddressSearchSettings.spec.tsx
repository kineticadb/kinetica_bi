/**
 * Phase 162-03 (ADDR-V24-05 / ADDR-V24-07): Settings page "Address search" section.
 * Provider select, self-hosted URL, Test (unsaved values, never saves), Save, privacy note
 * for public Nominatim, and a guard against invented classNames (CLAUDE.md UI conventions).
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor, cleanup } from "@testing-library/react";
import fs from "node:fs";
import path from "node:path";
import { useToastStore } from "../../../store/toast";

const mockFetchGeocoderSettings = vi.fn();
const mockSaveGeocoderSettings = vi.fn();
const mockTestGeocoderSettings = vi.fn();

vi.mock("../../../api/client", async (importActual) => {
  const actual = await importActual<typeof import("../../../api/client")>();
  return {
    ...actual,
    fetchGeocoderSettings: (...args: unknown[]) => mockFetchGeocoderSettings(...args),
    saveGeocoderSettings: (...args: unknown[]) => mockSaveGeocoderSettings(...args),
    testGeocoderSettings: (...args: unknown[]) => mockTestGeocoderSettings(...args),
  };
});

import { AddressSearchSettings } from "../AddressSearchSettings";

const OFF = { provider: "off", url: null, suggestions: true, updatedAt: null, updatedBy: null };
const PHOTON = { provider: "photon", url: "http://localhost:2322", suggestions: true, updatedAt: null, updatedBy: null };

const ALLOWED_CLASSES = new Set([
  "app-settings-section",
  "app-settings-note",
  "app-settings-result",
  "ds-field",
  "ds-field-label",
  "ds-select",
  "ds-input",
  "ds-actions",
  "btn-primary",
  "btn-sm",
  "ghost-sm",
  "config-hint",
  "config-toggle",
  "app-settings-form",
  "muted",
]);

function collectClasses(root: HTMLElement): string[] {
  const out = new Set<string>();
  root.querySelectorAll("[class]").forEach((el) => {
    (el.getAttribute("class") ?? "").split(/\s+/).filter(Boolean).forEach((c) => out.add(c));
  });
  return [...out];
}

async function renderLoaded(initial: unknown = OFF) {
  mockFetchGeocoderSettings.mockResolvedValue(initial);
  const utils = render(<AddressSearchSettings />);
  await screen.findByRole("combobox", { name: "Provider" });
  return utils;
}

const providerSelect = () => screen.getByRole("combobox", { name: "Provider" }) as HTMLSelectElement;
const testButton = () => screen.getByRole("button", { name: /^Test/ });
const saveButton = () => screen.getByRole("button", { name: "Save" });

beforeEach(() => {
  cleanup();
  mockFetchGeocoderSettings.mockReset();
  mockSaveGeocoderSettings.mockReset();
  mockTestGeocoderSettings.mockReset();
  useToastStore.setState({ toasts: [], _lastShown: new Map() });
});

describe("AddressSearchSettings (162-03)", () => {
  it("SETUI-1: loads Off: heading, Provider off, no URL field, no privacy note, Save and Test disabled", async () => {
    await renderLoaded();
    expect(screen.getByRole("heading", { name: "Address search" })).toBeInTheDocument();
    expect(providerSelect().value).toBe("off");
    expect(screen.queryByRole("textbox", { name: "Geocoder URL" })).toBeNull();
    expect(screen.queryByRole("note")).toBeNull();
    expect(saveButton()).toBeDisabled();
    expect(testButton()).toBeDisabled();
    const labels = Array.from(providerSelect().options).map((o) => [o.value, o.textContent]);
    expect(labels).toEqual([
      ["off", "Off"],
      ["photon", "Self-hosted (Photon)"],
      ["nominatim_public", "Public Nominatim (testing and demos only)"],
    ]);
  });

  it("SETUI-2: Test sends the unsaved provider + URL, never saves, and shows ok / failure results", async () => {
    await renderLoaded();
    fireEvent.change(providerSelect(), { target: { value: "photon" } });
    const url = screen.getByRole("textbox", { name: "Geocoder URL" }) as HTMLInputElement;
    expect(url.getAttribute("placeholder")).toBe("http://localhost:2322");
    fireEvent.change(url, { target: { value: "http://localhost:2322" } });

    mockTestGeocoderSettings.mockResolvedValueOnce({
      ok: true,
      message: "Connected. First result: Times Square, Manhattan",
    });
    fireEvent.click(testButton());
    const ok = await screen.findByText("Connected. First result: Times Square, Manhattan");
    expect(mockTestGeocoderSettings).toHaveBeenCalledTimes(1);
    expect(mockTestGeocoderSettings).toHaveBeenCalledWith({ provider: "photon", url: "http://localhost:2322", suggestions: true });
    expect(mockSaveGeocoderSettings).not.toHaveBeenCalled();
    expect(ok.getAttribute("role")).toBe("status");
    expect(ok.getAttribute("data-ok")).toBe("true");

    mockTestGeocoderSettings.mockResolvedValueOnce({ ok: false, message: "Couldn't reach the geocoder (HTTP 503)." });
    fireEvent.click(testButton());
    const fail = await screen.findByText("Couldn't reach the geocoder (HTTP 503).");
    expect(fail.getAttribute("role")).toBe("status");
    expect(fail.getAttribute("data-ok")).toBe("false");
    expect(mockSaveGeocoderSettings).not.toHaveBeenCalled();
  });

  it("SETUI-3: Save sends the draft once, disables again, toasts; a rejected save shows the server message", async () => {
    await renderLoaded();
    fireEvent.change(providerSelect(), { target: { value: "photon" } });
    fireEvent.change(screen.getByRole("textbox", { name: "Geocoder URL" }), {
      target: { value: "http://localhost:2322" },
    });
    expect(saveButton()).not.toBeDisabled();

    mockSaveGeocoderSettings.mockResolvedValueOnce({
      provider: "photon",
      url: "http://localhost:2322",
      suggestions: true,
      updatedAt: "2026-12-08 10:00:00",
      updatedBy: "admin",
    });
    fireEvent.click(saveButton());
    await waitFor(() => expect(saveButton()).toBeDisabled());
    expect(mockSaveGeocoderSettings).toHaveBeenCalledTimes(1);
    expect(mockSaveGeocoderSettings).toHaveBeenCalledWith({ provider: "photon", url: "http://localhost:2322", suggestions: true });
    expect(useToastStore.getState().toasts.map((t) => t.message)).toContain("Address search settings saved.");

    fireEvent.change(screen.getByRole("textbox", { name: "Geocoder URL" }), { target: { value: "ftp://x" } });
    mockSaveGeocoderSettings.mockRejectedValueOnce(new Error("The URL must start with http:// or https://."));
    fireEvent.click(saveButton());
    const msg = await screen.findByText("The URL must start with http:// or https://.");
    expect(msg.getAttribute("role")).toBe("status");
    expect(msg.getAttribute("data-ok")).toBe("false");
  });

  it("SETUI-4: public Nominatim shows the privacy note and hides the URL; switching back keeps the typed URL", async () => {
    await renderLoaded();
    fireEvent.change(providerSelect(), { target: { value: "photon" } });
    fireEvent.change(screen.getByRole("textbox", { name: "Geocoder URL" }), {
      target: { value: "http://geo.internal:2322" },
    });
    fireEvent.change(providerSelect(), { target: { value: "nominatim_public" } });
    const note = screen.getByRole("note");
    expect(note.textContent).toContain("Typed addresses are sent to a third-party service");
    expect(note.textContent).toContain("press Enter");
    expect(screen.queryByRole("textbox", { name: "Geocoder URL" })).toBeNull();

    fireEvent.change(providerSelect(), { target: { value: "photon" } });
    expect(screen.queryByRole("note")).toBeNull();
    expect((screen.getByRole("textbox", { name: "Geocoder URL" }) as HTMLInputElement).value).toBe(
      "http://geo.internal:2322",
    );
  });

  it("SETUI-5: a load failure shows the error and no form", async () => {
    mockFetchGeocoderSettings.mockRejectedValue(new Error("boom"));
    render(<AddressSearchSettings />);
    expect(await screen.findByText("Couldn't load the address search settings.")).toBeInTheDocument();
    expect(screen.queryByRole("combobox", { name: "Provider" })).toBeNull();
  });

  it("SETUI-6: every rendered className is an existing/allowed class (no invented classes)", async () => {
    const { container } = await renderLoaded();
    fireEvent.change(providerSelect(), { target: { value: "photon" } });
    fireEvent.change(screen.getByRole("textbox", { name: "Geocoder URL" }), {
      target: { value: "http://localhost:2322" },
    });
    mockTestGeocoderSettings.mockResolvedValueOnce({ ok: true, message: "Connected. First result: X" });
    fireEvent.click(testButton());
    await screen.findByText("Connected. First result: X");
    const photonClasses = collectClasses(container);
    fireEvent.change(providerSelect(), { target: { value: "nominatim_public" } });
    const nominatimClasses = collectClasses(container);
    const all = [...new Set([...photonClasses, ...nominatimClasses])];
    expect(all.filter((c) => !ALLOWED_CLASSES.has(c))).toEqual([]);
    // the section actually uses the shared classes (not an empty render)
    expect(all).toEqual(expect.arrayContaining(["app-settings-section", "ds-field", "ds-select", "ds-actions", "ghost-sm", "btn-primary", "btn-sm"]));
  });

  it("SETUI-7: the form (provider, URL, checkbox, notes, Test/Save, result) sits in a ~480 px wide column", async () => {
    const { container } = await renderLoaded(PHOTON);
    const form = container.querySelector(".app-settings-form") as HTMLElement | null;
    expect(form).not.toBeNull();
    for (const el of [
      providerSelect(),
      screen.getByRole("textbox", { name: "Geocoder URL" }),
      screen.getByRole("checkbox", { name: "Suggestions while typing" }),
      testButton(),
      saveButton(),
    ]) {
      expect(form!.contains(el)).toBe(true);
    }
    // The heading and intro stay outside (full width is fine for them).
    expect(form!.contains(screen.getByRole("heading", { name: "Address search" }))).toBe(false);
    const css = fs.readFileSync(path.resolve(__dirname, "../AppSettingsPage.css"), "utf8");
    const rule = css.match(/\n\.app-settings-form\s*\{([^}]*)\}/);
    expect(rule).not.toBeNull();
    expect(rule![1]).toMatch(/max-width:\s*480px/);
  });

  it("SETUI-11: the 'Suggestions while typing' label reads at form text size (--text-sm), not the large .config-toggle default", async () => {
    await renderLoaded(PHOTON);
    const label = screen.getByRole("checkbox", { name: "Suggestions while typing" }).closest("label");
    expect(label!.classList.contains("config-toggle")).toBe(true);
    expect(label!.closest(".app-settings-form")).not.toBeNull();
    const css = fs.readFileSync(path.resolve(__dirname, "../AppSettingsPage.css"), "utf8");
    const rule = css.match(/\n\.app-settings-form \.config-toggle\s*\{([^}]*)\}/);
    expect(rule).not.toBeNull();
    expect(rule![1]).toMatch(/font-size:\s*var\(--text-sm\)/);
  });

  it("SETUI-8: Self-hosted shows 'Suggestions while typing' (on by default) with its hint; turning it off is saved", async () => {
    await renderLoaded(PHOTON);
    const box = screen.getByRole("checkbox", { name: "Suggestions while typing" }) as HTMLInputElement;
    expect(box.checked).toBe(true);
    expect(box.disabled).toBe(false);
    expect(screen.getByText("When off, search runs when you press Enter.")).toBeInTheDocument();
    expect(saveButton()).toBeDisabled();
    fireEvent.click(box);
    expect(box.checked).toBe(false);
    expect(saveButton()).not.toBeDisabled();
    mockSaveGeocoderSettings.mockResolvedValueOnce({ ...PHOTON, suggestions: false });
    fireEvent.click(saveButton());
    await waitFor(() => expect(saveButton()).toBeDisabled());
    expect(mockSaveGeocoderSettings).toHaveBeenCalledWith({ provider: "photon", url: "http://localhost:2322", suggestions: false });
    expect((screen.getByRole("checkbox", { name: "Suggestions while typing" }) as HTMLInputElement).checked).toBe(false);
    cleanup();

    await renderLoaded({ ...PHOTON, suggestions: false });
    expect((screen.getByRole("checkbox", { name: "Suggestions while typing" }) as HTMLInputElement).checked).toBe(false);
  });

  it("SETUI-9: Public Nominatim shows the checkbox off and disabled (always Enter-only); Off hides it", async () => {
    await renderLoaded(PHOTON);
    fireEvent.change(providerSelect(), { target: { value: "nominatim_public" } });
    const box = screen.getByRole("checkbox", { name: "Suggestions while typing" }) as HTMLInputElement;
    expect(box.checked).toBe(false);
    expect(box.disabled).toBe(true);
    expect(screen.getByText("Public Nominatim always searches when you press Enter.")).toBeInTheDocument();
    mockSaveGeocoderSettings.mockResolvedValueOnce({ ...PHOTON, provider: "nominatim_public" });
    fireEvent.click(saveButton());
    await waitFor(() => expect(mockSaveGeocoderSettings).toHaveBeenCalledTimes(1));
    // The stored Photon setting is not touched by a Nominatim save.
    expect(mockSaveGeocoderSettings).toHaveBeenCalledWith({ provider: "nominatim_public" });
    fireEvent.change(providerSelect(), { target: { value: "off" } });
    expect(screen.queryByRole("checkbox", { name: "Suggestions while typing" })).toBeNull();
  });
});
