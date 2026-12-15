/**
 * Phase 162 (ADDR-V24-01/02/07): the map's address search box, tested on its own
 * (no map). The `search` prop stands in for POST /api/geocode/search.
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, fireEvent, act, waitFor } from "@testing-library/react";
import AddressSearchBox, { type AddressSearchBoxProps } from "./AddressSearchBox";
import { GeocodeRequestError } from "../../api/client";
import type { GeocodeResult, GeocodeView, GeocodeResponse } from "@kinetica-bi/shared";
import fs from "node:fs";
import path from "node:path";

const ATTR = "Search data © OpenStreetMap contributors";
const VIEW: GeocodeView = { lon: -73.98, lat: 40.75, zoom: 14, bbox: [-74.0, 40.74, -73.96, 40.76] };

const r = (label: string, lon = -73.98, lat = 40.75): GeocodeResult => ({ label, lon, lat });
const RESULTS = [r("Times Square"), r("Time Warner Center", -73.982, 40.768), r("Timbuktu Cafe")];

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const flush = () =>
  act(async () => {
    for (let i = 0; i < 6; i++) await Promise.resolve();
  });

function setup(over: Partial<AddressSearchBoxProps> = {}) {
  const props: AddressSearchBoxProps = {
    typeahead: true,
    attribution: ATTR,
    narrow: false,
    getView: () => VIEW,
    onPick: vi.fn(),
    onClear: vi.fn(),
    pinned: false,
    search: vi.fn(),
    ...over,
  };
  const utils = render(<AddressSearchBox {...props} />);
  return { ...utils, props, search: props.search as ReturnType<typeof vi.fn> };
}

const input = () => screen.getByRole("combobox", { name: "Search address" }) as HTMLInputElement;
const type = (text: string) => fireEvent.change(input(), { target: { value: text } });
const key = (k: string) => fireEvent.keyDown(input(), { key: k });
const optionLabels = () => screen.queryAllByRole("option").map((o) => o.textContent);

afterEach(() => {
  vi.useRealTimers();
});

describe("AddressSearchBox (ADDR-V24-01/02/07)", () => {
  it("ADDRBOX-1: type-ahead asks after 3 chars and a 250 ms pause, sending the current view", async () => {
    vi.useFakeTimers();
    const { search } = setup();
    search.mockResolvedValue({ results: RESULTS, attribution: ATTR } satisfies GeocodeResponse);

    type("Ti");
    act(() => void vi.advanceTimersByTime(300));
    expect(search).not.toHaveBeenCalled();

    type("Tim");
    act(() => void vi.advanceTimersByTime(200));
    expect(search).not.toHaveBeenCalled();
    act(() => void vi.advanceTimersByTime(50));
    expect(search).toHaveBeenCalledTimes(1);
    expect(search).toHaveBeenCalledWith({ q: "Tim", mode: "suggest", view: VIEW }, expect.any(AbortSignal));

    await flush();
    expect(optionLabels()).toEqual(["Times Square", "Time Warner Center", "Timbuktu Cafe"]);
    expect(input().getAttribute("placeholder")).toBe("Search address or place");
  });

  it("ADDRBOX-2: a late response from an older request never replaces the newer list", async () => {
    vi.useFakeTimers();
    const { search } = setup();
    const a = deferred<GeocodeResponse>();
    const b = deferred<GeocodeResponse>();
    search.mockReturnValueOnce(a.promise).mockReturnValueOnce(b.promise);

    type("Tim");
    act(() => void vi.advanceTimersByTime(250));
    type("Time");
    act(() => void vi.advanceTimersByTime(250));
    expect(search).toHaveBeenCalledTimes(2);
    const signalA = search.mock.calls[0][1] as AbortSignal;
    expect(signalA.aborted).toBe(true);

    b.resolve({ results: [r("Times Square")], attribution: ATTR });
    await flush();
    a.resolve({ results: [r("Timmerman Hill")], attribution: ATTR });
    await flush();
    expect(optionLabels()).toEqual(["Times Square"]);
  });

  it("ADDRBOX-3: Enter-only provider never searches while typing; Enter sends one search and clears the pin", async () => {
    vi.useFakeTimers();
    const { search, props } = setup({ typeahead: false });
    const d = deferred<GeocodeResponse>();
    search.mockReturnValueOnce(d.promise);
    expect(input().getAttribute("placeholder")).toBe("Search address or place, press Enter");

    type("Times Square");
    act(() => void vi.advanceTimersByTime(1000));
    expect(search).not.toHaveBeenCalled();

    key("Enter");
    expect(search).toHaveBeenCalledTimes(1);
    expect(search).toHaveBeenCalledWith({ q: "Times Square", mode: "search", view: VIEW }, expect.any(AbortSignal));
    expect(props.onClear).toHaveBeenCalledTimes(1);
    const btn = screen.getByRole("button", { name: "Search" }) as HTMLButtonElement;
    expect(btn.disabled).toBe(true);

    d.resolve({ results: [r("Times Square")], attribution: ATTR });
    await flush();
    expect(btn.disabled).toBe(false);
    expect(optionLabels()).toEqual(["Times Square"]);
    act(() => void vi.advanceTimersByTime(1000));
    expect(search).toHaveBeenCalledTimes(1);
  });

  it("ADDRBOX-4: arrows + Enter pick the highlighted row; Enter without a highlight searches; Esc closes then clears", async () => {
    vi.useFakeTimers();
    const { search, props } = setup();
    search.mockResolvedValue({ results: RESULTS, attribution: ATTR });

    type("Tim");
    act(() => void vi.advanceTimersByTime(250));
    await flush();
    key("ArrowDown");
    key("ArrowDown");
    expect(input().getAttribute("aria-activedescendant")).toBe(screen.getAllByRole("option")[1].id);
    key("Enter");
    expect(props.onPick).toHaveBeenCalledTimes(1);
    expect(props.onPick).toHaveBeenCalledWith(RESULTS[1]);
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(input().value).toBe("Time Warner Center");

    type("Times");
    key("Enter");
    expect(search).toHaveBeenLastCalledWith({ q: "Times", mode: "search", view: VIEW }, expect.any(AbortSignal));
    await flush();
    expect(props.onPick).toHaveBeenCalledTimes(1);
    expect(optionLabels()).toHaveLength(3);
    // the pending debounce for "Times" was cancelled by Enter
    const calls = search.mock.calls.length;
    act(() => void vi.advanceTimersByTime(500));
    expect(search.mock.calls.length).toBe(calls);

    key("Escape");
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(input().value).toBe("Times");
    key("Escape");
    expect(input().value).toBe("");
  });

  it("ADDRBOX-5: the clear button clears text and results and calls onClear", async () => {
    const { search, props, unmount } = setup({ typeahead: false });
    search.mockResolvedValue({ results: RESULTS, attribution: ATTR });
    expect(screen.queryByRole("button", { name: "Clear search" })).toBeNull();
    type("Times");
    key("Enter");
    await flush();
    expect(optionLabels()).toHaveLength(3);
    (props.onClear as ReturnType<typeof vi.fn>).mockClear();

    fireEvent.click(screen.getByRole("button", { name: "Clear search" }));
    expect(input().value).toBe("");
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(props.onClear).toHaveBeenCalledTimes(1);
    unmount();

    // a pin on the map alone shows the clear button too
    setup({ pinned: true });
    expect(screen.getByRole("button", { name: "Clear search" })).toBeInTheDocument();
  });

  it("ADDRBOX-6: keys typed in the field never reach window keydown listeners (map hotkeys)", () => {
    setup();
    const spy = vi.fn();
    window.addEventListener("keydown", spy);
    try {
      type("abc");
      for (const k of ["Backspace", "Delete", "Escape", "a"]) key(k);
      expect(spy).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener("keydown", spy);
    }
  });

  it("ADDRBOX-7: messages for empty/busy/unavailable, none for aborts; OSM attribution link", async () => {
    const { search } = setup({ typeahead: false });
    search.mockResolvedValueOnce({ results: [], attribution: ATTR });
    type("Nowhere");
    key("Enter");
    await flush();
    expect(screen.getByRole("status").textContent).toBe("No places found.");
    const panel = document.querySelector(".address-search-panel") as HTMLElement;
    expect(panel.textContent).toContain("Search data ©");
    const link = screen.getByRole("link", { name: "OpenStreetMap contributors" }) as HTMLAnchorElement;
    expect(link.getAttribute("href")).toBe("https://www.openstreetmap.org/copyright");
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toBe("noopener noreferrer");

    search.mockRejectedValueOnce(new GeocodeRequestError("busy", 429, "GEOCODE_BUSY"));
    key("Enter");
    await flush();
    expect(screen.getByRole("status").textContent).toBe("Search is busy, try again in a moment.");

    search.mockRejectedValueOnce(new GeocodeRequestError("bad gateway", 502, "GEOCODE_PROVIDER_ERROR"));
    key("Enter");
    await flush();
    expect(screen.getByRole("status").textContent).toBe("Address search is unavailable right now.");

    search.mockRejectedValueOnce(new DOMException("aborted", "AbortError"));
    key("Enter");
    await flush();
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("ADDRBOX-8: narrow maps show only a magnifier that expands and focuses the field; Esc collapses it", async () => {
    setup({ narrow: true });
    expect(screen.queryByRole("combobox")).toBeNull();
    const root = screen.getByTestId("address-search");
    expect(root.classList.contains("address-search--collapsed")).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "Search address" }));
    expect(input()).toBeInTheDocument();
    expect(document.activeElement).toBe(input());
    expect(root.classList.contains("address-search--collapsed")).toBe(false);

    key("Escape");
    expect(screen.queryByRole("combobox")).toBeNull();
    expect(screen.getByRole("button", { name: "Search address" })).toBeInTheDocument();

    // blur with empty text collapses too
    fireEvent.click(screen.getByRole("button", { name: "Search address" }));
    fireEvent.blur(input());
    await waitFor(() => expect(screen.queryByRole("combobox")).toBeNull());
  });

  it("ADDRBOX-9: the action row shows only with a pin; it carries the radius action", () => {
    const onClick = vi.fn();
    const { unmount } = setup({
      pinned: true,
      radiusAction: { label: "Radius filter here (500 m)", disabled: false, title: "Add a radius filter here", onClick },
    });
    const btn = screen.getByRole("button", { name: "Radius filter here (500 m)" }) as HTMLButtonElement;
    expect(btn.classList.contains("ghost-sm")).toBe(true);
    fireEvent.click(btn);
    expect(onClick).toHaveBeenCalledTimes(1);
    unmount();

    const { unmount: u2 } = setup({
      pinned: true,
      radiusAction: { label: "Radius filter here (500 m)", disabled: true, title: "No layer to filter", onClick },
    });
    const off = screen.getByRole("button", { name: "Radius filter here (500 m)" }) as HTMLButtonElement;
    expect(off.disabled).toBe(true);
    expect(off.getAttribute("title")).toBe("No layer to filter");
    u2();

    setup({
      pinned: false,
      radiusAction: { label: "Radius filter here (500 m)", disabled: false, title: "", onClick },
    });
    expect(screen.queryByRole("button", { name: "Radius filter here (500 m)" })).toBeNull();
    expect(document.querySelector(".address-search-actions")).toBeNull();
  });

  it("ADDRBOX-10: every class the box renders is one of the known global.css classes", async () => {
    const ALLOWED = new Set([
      "address-search",
      "address-search--collapsed",
      "address-search-row",
      "address-search-panel",
      "address-search-results",
      "address-search-option",
      "is-active",
      "address-search-message",
      "address-search-attribution",
      "address-search-actions",
      "address-search-option-name",
      "address-search-option-detail",
      "ds-input",
      "map-draw-toolbar-btn",
      "ghost-sm",
    ]);
    const seen = new Set<string>();
    const collect = (root: Element) => {
      root.querySelectorAll("*").forEach((el) => {
        const cls = el.getAttribute("class") ?? "";
        cls.split(/\s+/).filter(Boolean).forEach((c) => seen.add(c));
      });
      (root.getAttribute("class") ?? "").split(/\s+/).filter(Boolean).forEach((c) => seen.add(c));
    };

    // expanded with results, a highlight, pin + action row (Enter-only so the Search button renders)
    const a = setup({
      typeahead: false,
      pinned: true,
      radiusAction: { label: "Radius filter here (500 m)", disabled: false, title: "", onClick: vi.fn() },
    });
    a.search.mockResolvedValueOnce({ results: RESULTS, attribution: ATTR });
    type("Tim");
    key("Enter");
    await flush();
    key("ArrowDown");
    collect(a.container);
    a.unmount();

    // a message
    const b = setup({ typeahead: false });
    b.search.mockResolvedValueOnce({ results: [], attribution: ATTR });
    type("Nowhere");
    key("Enter");
    await flush();
    collect(b.container);
    b.unmount();

    // collapsed
    const c = setup({ narrow: true });
    collect(c.container);

    for (const name of [
      "address-search",
      "address-search--collapsed",
      "address-search-row",
      "address-search-panel",
      "address-search-results",
      "address-search-option",
      "is-active",
      "address-search-message",
      "address-search-attribution",
      "address-search-actions",
      "ds-input",
      "map-draw-toolbar-btn",
      "ghost-sm",
    ]) {
      expect(seen.has(name), `expected class ${name} to be rendered`).toBe(true);
    }
    const unknown = [...seen].filter((c) => !ALLOWED.has(c) && !c.startsWith("fa-") && !c.startsWith("svg-inline"));
    expect(unknown).toEqual([]);
  });

  it("ADDRBOX-11: the list shows at most maxRows rows; arrows stop at the last shown row", async () => {
    const six = Array.from({ length: 6 }, (_, i) => r(`Place ${i + 1}`, -73.98 + i * 0.001));
    const a = setup({ typeahead: false, maxRows: 2 });
    a.search.mockResolvedValueOnce({ results: six, attribution: ATTR });
    type("Place");
    key("Enter");
    await flush();
    expect(screen.getAllByRole("option")).toHaveLength(2);
    key("ArrowDown");
    key("ArrowDown");
    key("ArrowDown");
    key("Enter");
    expect(a.props.onPick).toHaveBeenCalledWith(six[1]);
    a.unmount();

    const b = setup({ typeahead: false });
    b.search.mockResolvedValueOnce({ results: six, attribution: ATTR });
    type("Place");
    key("Enter");
    await flush();
    expect(screen.getAllByRole("option")).toHaveLength(6);
  });

  it("ADDRBOX-12: two-line rows: name, then muted 'Type · short address'; the full label is the hover title and the picked text", async () => {
    const rich: GeocodeResult[] = [
      { label: "Times Square, Manhattan, 10036", lon: -73.9859, lat: 40.7572, name: "Times Square", type: "Square", shortAddress: "Manhattan, 10036" },
      { label: "Times Square–42nd Street, 7th Avenue, Manhattan, 10018", lon: -73.987, lat: 40.755, name: "Times Square–42nd Street", type: "Station", shortAddress: "7th Avenue, Times Square, 10018" },
      { label: "Lincoln Tunnel, Manhattan", lon: -74.0, lat: 40.76, name: "EMPIRE", shortAddress: "Lincoln Tunnel, Manhattan, 10199" },
      { label: "Old result without parts", lon: -73.9, lat: 40.7 },
    ];
    const { search, props } = setup({ typeahead: false });
    search.mockResolvedValueOnce({ results: rich, attribution: ATTR });
    type("Times");
    key("Enter");
    await flush();
    const opts = screen.getAllByRole("option");
    const nameOf = (o: HTMLElement) => o.querySelector(".address-search-option-name")?.textContent;
    const detailOf = (o: HTMLElement) => o.querySelector(".address-search-option-detail")?.textContent ?? null;
    expect(opts.map(nameOf)).toEqual(["Times Square", "Times Square–42nd Street", "EMPIRE", "Old result without parts"]);
    expect(opts.map(detailOf)).toEqual([
      "Square · Manhattan, 10036",
      "Station · 7th Avenue, Times Square, 10018",
      "Lincoln Tunnel, Manhattan, 10199",
      null,
    ]);
    expect(opts.map((o) => o.getAttribute("title"))).toEqual(rich.map((x) => x.label));
    key("ArrowDown");
    key("Enter");
    expect(props.onPick).toHaveBeenCalledWith(rich[0]);
    expect(input().value).toBe(rich[0].label);

    // Both line classes resolve to real rules in global.css; line 2 is smaller and muted.
    const css = fs.readFileSync(path.resolve(__dirname, "../../styles/global.css"), "utf8");
    const rule = (sel: string) => {
      const m = css.match(new RegExp(`\\n${sel.replace(/[.-]/g, (c) => `\\${c}`)}\\s*\\{([^}]*)\\}`));
      return m ? m[1] : null;
    };
    // Line 1 keeps the field's size (--text-sm, inherited); line 2 is one step smaller (live check:
    // both lines rendered 11px when line 2 used --text-sm).
    const name = rule(".address-search-option-name");
    expect(name).not.toBeNull();
    expect(name).not.toMatch(/font-size/);
    const detail = rule(".address-search-option-detail");
    expect(detail).toMatch(/color:\s*var\(--muted\)/);
    expect(detail).toMatch(/font-size:\s*var\(--text-xs\)/);
  });
});

describe("AddressSearchBox placement (162-09)", () => {
  const root = () => screen.getByTestId("address-search");

  it("ADDRLAYOUT-8: a placement sets left/width and drops the centring transform", () => {
    setup({ placement: { left: 48, width: 346 } });
    expect(root().style.left).toBe("48px");
    expect(root().style.width).toBe("346px");
    expect(root().style.transform).toBe("none");
  });

  it("ADDRLAYOUT-9: collapsed -> only left; once opened -> centred over the map again", () => {
    setup({ narrow: true, placement: { left: 110 } });
    expect(root().style.left).toBe("110px");
    expect(root().style.width).toBe("");
    fireEvent.click(screen.getByRole("button", { name: "Search address" }));
    expect(root().style.left).toBe("");
    expect(root().style.transform).toBe("");
  });

  it("ADDRLAYOUT-10: no placement -> no inline position (CSS centres it)", () => {
    setup();
    expect(root().getAttribute("style")).toBeNull();
  });
});

describe("AddressSearchBox — Phase 170 coordinates (GOTO-V25-04)", () => {
  it("ADDRBOX-C1: typed coordinates offer one 'Go to …' row and never reach the geocoder", async () => {
    vi.useFakeTimers();
    const { props, search } = setup();
    type("40.7128, -74.0060");
    await act(async () => { vi.advanceTimersByTime(1000); });
    expect(search).not.toHaveBeenCalled();
    expect(optionLabels()).toEqual(["Go to 40.71280, -74.00600"]);
    key("ArrowDown");
    key("Enter");
    expect(props.onPick).toHaveBeenCalledWith(expect.objectContaining({ lat: 40.7128, lon: -74.006, label: "40.71280, -74.00600" }));
    expect(search).not.toHaveBeenCalled();
  });

  it("ADDRBOX-C2: Enter-only provider: Enter on coordinates goes there without a search", async () => {
    const { props, search } = setup({ typeahead: false });
    type(`40°42'46"N 74°0'22"W`);
    key("Enter");
    await flush();
    expect(search).not.toHaveBeenCalled();
    expect(props.onPick).toHaveBeenCalledWith(expect.objectContaining({ label: "40.71278, -74.00611" }));
  });

  it("ADDRBOX-C3: an address with numbers still goes to the geocoder", async () => {
    const { search } = setup({ typeahead: false, search: vi.fn().mockResolvedValue({ results: [], attribution: ATTR }) });
    type("350 5th Ave");
    key("Enter");
    await flush();
    expect(search).toHaveBeenCalledTimes(1);
  });
  it("ADDRBOX-11 (172): with a pin the action row also offers 'Nearest here' (after the radius action, or alone)", () => {
    const onNearest = vi.fn();
    const nearestAction = { label: "Nearest here", disabled: false, title: "List the nearest records to this point", onClick: onNearest };
    const { unmount } = setup({
      pinned: true,
      radiusAction: { label: "Radius filter here (500 m)", disabled: false, title: "", onClick: vi.fn() },
      nearestAction,
    });
    const row = document.querySelector(".address-search-actions")!;
    expect([...row.querySelectorAll("button")].map((b) => b.textContent)).toEqual(["Radius filter here (500 m)", "Nearest here"]);
    const b = screen.getByRole("button", { name: "Nearest here" });
    expect(b.className).toBe("ghost-sm");
    fireEvent.click(b);
    expect(onNearest).toHaveBeenCalledTimes(1);
    unmount();
    const { unmount: u2 } = setup({ pinned: true, nearestAction });
    expect(screen.getByRole("button", { name: "Nearest here" })).toBeInTheDocument();
    u2();
    setup({ pinned: false, nearestAction });
    expect(screen.queryByRole("button", { name: "Nearest here" })).toBeNull();
  });
});
