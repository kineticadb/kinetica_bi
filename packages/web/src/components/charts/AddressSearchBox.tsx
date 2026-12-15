/**
 * Phase 162 (ADDR-V24-01/02/07): the map's address search box.
 *
 * Self-contained: it knows nothing about OpenLayers. The map (162-05) passes the current view
 * through `getView` (read at request time), and handles `onPick` (zoom + pin) and `onClear`
 * (remove the pin). Every search goes through the app server (`geocodeSearch`).
 *
 * - Type-ahead providers (Photon): suggestions after GEOCODE_DEBOUNCE_MS once the text has
 *   GEOCODE_MIN_CHARS characters. Enter-only providers (public Nominatim): typing never sends.
 * - Enter with a highlighted row picks it; Enter without one searches now and never auto-picks.
 * - A newer request aborts the older one and responses from older requests are ignored.
 */
import { useEffect, useId, useRef, useState } from "react";
import type { CSSProperties, KeyboardEvent, SyntheticEvent } from "react";
import { FontAwesomeIcon } from "@fortawesome/react-fontawesome";
import { faMagnifyingGlass, faXmark } from "@fortawesome/free-solid-svg-icons";
import type {
  GeocodeMode,
  GeocodeResponse,
  GeocodeResult,
  GeocodeSearchRequest,
  GeocodeView,
} from "@kinetica-bi/shared";
import { geocodeSearch } from "../../api/client";
import { parseCoordinates, formatCoordLabel } from "../../lib/parseCoordinates";
import {
  GEOCODE_DEBOUNCE_MS,
  NO_RESULTS_MESSAGE,
  createLatestOnly,
  geocodeErrorMessage,
  normalizeQuery,
  shouldSuggest,
} from "../../lib/geocodeClient";

export type AddressSearchBoxProps = {
  typeahead: boolean;
  /** From GET /api/geocode/status, e.g. "Search data © OpenStreetMap contributors". */
  attribution: string;
  /** Narrow map: show only a magnifier button until clicked. */
  narrow: boolean;
  /** Read at request time (162-05 builds it from the OL view). */
  getView: () => GeocodeView | null;
  onPick: (r: GeocodeResult) => void;
  /** The × button, and every submitted new search (Enter / Search button). */
  onClear: () => void;
  /** A pin is on the map: show the action row and the × button. */
  pinned: boolean;
  radiusAction?: { label: string; disabled: boolean; title: string; onClick: () => void };
  /** Phase 172 (NEAR-V26-05): "Nearest here" — open the Nearest tool at the pin. */
  nearestAction?: { label: string; disabled: boolean; title: string; onClick: () => void };
  /** 162-07: show at most this many result rows (the map passes what fits in ~half its height). */
  maxRows?: number;
  /** 162-09: set when a top-corner Layers panel is shown (searchBoxLayout); no width = magnifier only. */
  placement?: { left: number; width?: number };
  search?: (req: GeocodeSearchRequest, signal: AbortSignal) => Promise<GeocodeResponse>;
};

const OSM_LINK_TEXT = "OpenStreetMap contributors";
const OSM_COPYRIGHT_URL = "https://www.openstreetmap.org/copyright";

const stop = (e: SyntheticEvent) => e.stopPropagation();

/** Without a maxRows prop: the provider's own limit. */
const GEOCODE_MAX_ROWS = 6;

/** 162-07 line 2: "Type · short address" (either part may be missing). */
const rowDetail = (r: GeocodeResult): string => [r.type, r.shortAddress].filter(Boolean).join(" · ");

function Attribution({ text }: { text: string }) {
  const at = text.indexOf(OSM_LINK_TEXT);
  if (at < 0) return <>{text}</>;
  return (
    <>
      {text.slice(0, at)}
      <a href={OSM_COPYRIGHT_URL} target="_blank" rel="noopener noreferrer">
        {OSM_LINK_TEXT}
      </a>
      {text.slice(at + OSM_LINK_TEXT.length)}
    </>
  );
}

/** Phase 170: a typed coordinate pair as a result row ("Go to 40.71280, -74.00600"), or null. */
function coordResult(q: string): GeocodeResult | null {
  const r = q ? parseCoordinates(q) : null;
  if (!r || !r.ok) return null;
  const label = formatCoordLabel(r.lat, r.lon);
  return { label, name: `Go to ${label}`, lon: r.lon, lat: r.lat };
}

export default function AddressSearchBox(p: AddressSearchBoxProps) {
  const { typeahead, attribution, narrow, getView, onPick, onClear, pinned, radiusAction, nearestAction } = p;
  const maxRows = Math.max(1, p.maxRows ?? GEOCODE_MAX_ROWS);
  const search = p.search ?? geocodeSearch;

  const listId = useId();
  const optionId = (i: number) => `${listId}-opt-${i}`;

  const [expanded, setExpanded] = useState(false);
  const [text, setText] = useState("");
  const [allResults, setResults] = useState<GeocodeResult[]>([]);
  // 162-07: only the rows that fit are shown (and reachable with the arrow keys).
  const results = allResults.slice(0, maxRows);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const [message, setMessage] = useState<string | null>(null);
  const [running, setRunning] = useState(false);

  const inputRef = useRef<HTMLInputElement | null>(null);
  const latestRef = useRef(createLatestOnly());
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const blurRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const focusOnExpandRef = useRef(false);
  const textRef = useRef(text);
  textRef.current = text;

  const collapsed = narrow && !expanded;
  // 162-09: beside a top-corner Layers panel. A magnifier opened on a tight map goes back to
  // the centred CSS default (above the panel) while it is in use.
  const pl = p.placement;
  const placementStyle: CSSProperties | undefined = !pl
    ? undefined
    : collapsed
      ? { left: pl.left, transform: "none" }
      : pl.width !== undefined
        ? { left: pl.left, width: pl.width, transform: "none" }
        : undefined;

  const clearDebounce = () => {
    if (debounceRef.current) clearTimeout(debounceRef.current);
    debounceRef.current = null;
  };

  useEffect(
    () => () => {
      clearDebounce();
      if (blurRef.current) clearTimeout(blurRef.current);
      latestRef.current.abort();
    },
    [],
  );

  // Focus only after the user expanded a collapsed box (never steal focus on mount).
  useEffect(() => {
    if (focusOnExpandRef.current && !collapsed) {
      focusOnExpandRef.current = false;
      inputRef.current?.focus();
    }
  }, [collapsed]);

  const runSearch = (q: string, mode: GeocodeMode) => {
    const view = getView();
    if (!view) return;
    const latest = latestRef.current;
    const { seq, signal } = latest.next();
    setRunning(mode === "search");
    let pending: Promise<GeocodeResponse>;
    try {
      pending = Promise.resolve(search({ q, mode, view }, signal));
    } catch (err) {
      pending = Promise.reject(err);
    }
    pending
      .then((res) => {
        if (!latest.isLatest(seq)) return;
        const list = res?.results ?? [];
        setResults(list);
        setActive(-1);
        setMessage(list.length > 0 ? null : NO_RESULTS_MESSAGE);
        setOpen(true);
      })
      .catch((err: unknown) => {
        if (!latest.isLatest(seq)) return;
        const msg = geocodeErrorMessage(err);
        if (msg === null) return; // aborted: nothing to say
        setResults([]);
        setActive(-1);
        setMessage(msg);
        setOpen(true);
      })
      .finally(() => {
        if (latest.isLatest(seq)) setRunning(false);
      });
  };

  const submit = () => {
    const q = normalizeQuery(text);
    if (!q) return;
    // Phase 170 (GOTO-V25-04): coordinates go straight there; nothing is sent to the geocoder.
    const c = coordResult(q);
    if (c) {
      pick(c);
      return;
    }
    clearDebounce();
    onClear(); // the next search removes the old pin
    setMessage(null);
    runSearch(q, "search");
  };

  const pick = (r: GeocodeResult) => {
    clearDebounce();
    latestRef.current.abort();
    setRunning(false);
    onPick(r);
    setText(r.label);
    setOpen(false);
    setActive(-1);
  };

  const clearAll = () => {
    clearDebounce();
    latestRef.current.abort();
    setText("");
    setResults([]);
    setMessage(null);
    setOpen(false);
    setActive(-1);
    setRunning(false);
    onClear();
    inputRef.current?.focus();
  };

  const handleChange = (value: string) => {
    setText(value);
    setActive(-1);
    clearDebounce();
    // Phase 170 (GOTO-V25-04): typed coordinates offer one "Go to …" row and never reach the geocoder.
    const c = coordResult(normalizeQuery(value));
    if (c) {
      latestRef.current.abort();
      setRunning(false);
      setResults([c]);
      setMessage(null);
      setOpen(true);
      return;
    }
    if (!typeahead) return;
    if (shouldSuggest(value, typeahead)) {
      const q = normalizeQuery(value);
      debounceRef.current = setTimeout(() => {
        debounceRef.current = null;
        runSearch(q, "suggest");
      }, GEOCODE_DEBOUNCE_MS);
    } else {
      latestRef.current.abort();
      setResults([]);
      setMessage(null);
      setOpen(false);
    }
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    const showingList = open && results.length > 0;
    switch (e.key) {
      case "ArrowDown":
        if (results.length === 0) return;
        e.preventDefault();
        setOpen(true);
        setActive((i) => Math.min(i + 1, results.length - 1));
        return;
      case "ArrowUp":
        if (!showingList) return;
        e.preventDefault();
        setActive((i) => Math.max(i - 1, -1));
        return;
      case "Enter":
        e.preventDefault();
        if (showingList && active >= 0 && results[active]) pick(results[active]);
        else submit();
        return;
      case "Escape":
        e.preventDefault();
        if (open) {
          setOpen(false);
          setActive(-1);
        } else if (text) {
          clearDebounce();
          latestRef.current.abort();
          setText("");
          setResults([]);
          setMessage(null);
        } else if (narrow) {
          setExpanded(false);
        }
        return;
      default:
        return;
    }
  };

  const handleBlur = () => {
    // A 0-tick so an option's mousedown (which also prevents the blur) and button clicks win.
    if (blurRef.current) clearTimeout(blurRef.current);
    blurRef.current = setTimeout(() => {
      blurRef.current = null;
      setOpen(false);
      setActive(-1);
      if (narrow && !textRef.current) setExpanded(false);
    }, 0);
  };

  const showList = open && results.length > 0;
  const showPanel = open && (results.length > 0 || message !== null);

  return (
    <div
      className={collapsed ? "address-search address-search--collapsed" : "address-search"}
      data-testid="address-search"
      style={placementStyle}
      // Keeps Delete/Backspace/Esc typed here away from the window-level draw/edit hotkeys
      // (research Pitfall 6). Pointer/wheel/dblclick: no-op today (the box is a sibling of the
      // OL viewport), kept so the map never pans or zooms from the box.
      onKeyDown={stop}
      onPointerDown={stop}
      onWheel={stop}
      onDoubleClick={stop}
    >
      {collapsed ? (
        <button
          type="button"
          className="map-draw-toolbar-btn"
          aria-label="Search address"
          title="Search address"
          onClick={() => {
            focusOnExpandRef.current = true;
            setExpanded(true);
          }}
        >
          <FontAwesomeIcon icon={faMagnifyingGlass} />
        </button>
      ) : (
        <>
          <div className="address-search-row">
            <input
              ref={inputRef}
              className="ds-input"
              type="text"
              role="combobox"
              aria-label="Search address"
              aria-expanded={showList}
              aria-controls={listId}
              aria-autocomplete="list"
              aria-activedescendant={showList && active >= 0 ? optionId(active) : undefined}
              autoComplete="off"
              spellCheck={false}
              placeholder={typeahead ? "Search address or place" : "Search address or place, press Enter"}
              value={text}
              onChange={(e) => handleChange(e.target.value)}
              onKeyDown={handleKeyDown}
              onBlur={handleBlur}
              onFocus={() => {
                if (blurRef.current) clearTimeout(blurRef.current);
                blurRef.current = null;
              }}
            />
            {!typeahead && (
              <button
                type="button"
                className="map-draw-toolbar-btn"
                aria-label="Search"
                title="Search"
                disabled={running || !normalizeQuery(text)}
                onClick={submit}
              >
                <FontAwesomeIcon icon={faMagnifyingGlass} />
              </button>
            )}
            {(text || pinned) && (
              <button
                type="button"
                className="map-draw-toolbar-btn"
                aria-label="Clear search"
                title="Clear search"
                onClick={clearAll}
              >
                <FontAwesomeIcon icon={faXmark} />
              </button>
            )}
          </div>
          {showPanel && (
            <div className="address-search-panel">
              {showList && (
                <ul id={listId} role="listbox" aria-label="Search results" className="address-search-results">
                  {results.map((r, i) => (
                    <li
                      key={`${i}-${r.label}`}
                      id={optionId(i)}
                      role="option"
                      aria-selected={i === active}
                      className={i === active ? "address-search-option is-active" : "address-search-option"}
                      title={r.label}
                      onMouseDown={(e) => {
                        e.preventDefault(); // keep focus in the input so blur does not close first
                        pick(r);
                      }}
                      onMouseEnter={() => setActive(i)}
                    >
                      <span className="address-search-option-name">{r.name || r.label}</span>
                      {rowDetail(r) && <span className="address-search-option-detail">{rowDetail(r)}</span>}
                    </li>
                  ))}
                </ul>
              )}
              {message !== null && (
                <div className="address-search-message" role="status">
                  {message}
                </div>
              )}
              {attribution && (
                <div className="address-search-attribution">
                  <Attribution text={attribution} />
                </div>
              )}
            </div>
          )}
          {pinned && (radiusAction || nearestAction) && (
            <div className="address-search-actions">
              {radiusAction && (
                <button
                  type="button"
                  className="ghost-sm"
                  disabled={radiusAction.disabled}
                  title={radiusAction.title}
                  onClick={radiusAction.onClick}
                >
                  {radiusAction.label}
                </button>
              )}
              {nearestAction && (
                <button
                  type="button"
                  className="ghost-sm"
                  disabled={nearestAction.disabled}
                  title={nearestAction.title}
                  onClick={nearestAction.onClick}
                >
                  {nearestAction.label}
                </button>
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
}
