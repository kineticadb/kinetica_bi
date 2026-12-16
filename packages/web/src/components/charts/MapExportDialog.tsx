/**
 * Phase 173 (MEXP-V26-01/03/04): the "Export map" dialog. Title (prefilled with the widget title,
 * may be blank), Format (PNG / PDF), Include (Legend, Scale bar, Attribution; all on), Page
 * (Letter / A4 landscape, PDF only), Export / Cancel.
 *
 * Portalled to <body>: the dashboard grid positions widgets with CSS transforms, which trap
 * position:fixed. The Title field is focused in the same effect that restores focus on close
 * (StrictMode's double effect would otherwise steal an autoFocus). Export and Cancel are disabled
 * while the export runs. Anything the user must know (the basemap was left out, the map was still
 * loading) keeps the dialog open with the notes; a failure is shown, never swallowed.
 */
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { mapExportFileName, type MapExportFormat, type MapExportOptions, type MapExportPage } from "../../lib/mapExport";

type Props = {
  defaultTitle: string;
  onExport: (opts: MapExportOptions) => Promise<{ filename: string; notes: string[] }>;
  onClose: () => void;
};

const FORMATS: Array<{ id: MapExportFormat; label: string }> = [
  { id: "png", label: "PNG" },
  { id: "pdf", label: "PDF" },
];
const PAGES: Array<{ id: MapExportPage; label: string }> = [
  { id: "letter", label: "Letter landscape" },
  { id: "a4", label: "A4 landscape" },
];

export default function MapExportDialog({ defaultTitle, onExport, onClose }: Props) {
  const [title, setTitle] = useState(defaultTitle);
  const [format, setFormat] = useState<MapExportFormat>("png");
  const [page, setPage] = useState<MapExportPage>("letter");
  const [legend, setLegend] = useState(true);
  const [scaleBar, setScaleBar] = useState(true);
  const [attribution, setAttribution] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<{ filename: string; notes: string[] } | null>(null);

  const titleRef = useRef<HTMLInputElement>(null);
  const returnTo = useRef(document.activeElement as HTMLElement | null);
  const busyRef = useRef(false);
  busyRef.current = busy;
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const mountedRef = useRef(true);

  const close = () => {
    if (!busyRef.current) closeRef.current();
  };

  useEffect(() => {
    mountedRef.current = true;
    titleRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !busyRef.current) closeRef.current();
    };
    window.addEventListener("keydown", onKey);
    return () => {
      mountedRef.current = false;
      window.removeEventListener("keydown", onKey);
      returnTo.current?.focus?.();
    };
  }, []);

  const run = async () => {
    if (busyRef.current) return;
    setBusy(true);
    busyRef.current = true;
    setError(null);
    setDone(null);
    try {
      const res = await onExport({ title, format, page, legend, scaleBar, attribution });
      if (!mountedRef.current) return;
      busyRef.current = false;
      setBusy(false);
      if (res.notes.length === 0) closeRef.current();
      else setDone(res);
    } catch (e) {
      if (!mountedRef.current) return;
      busyRef.current = false;
      setBusy(false);
      setError(`Export failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  const radios = <T extends string>(
    labelId: string,
    options: Array<{ id: T; label: string }>,
    value: T,
    onPick: (v: T) => void,
  ) => (
    <div className="radiogroup--buttons" role="radiogroup" aria-labelledby={labelId}>
      {options.map((o) => (
        <button
          key={o.id}
          type="button"
          role="radio"
          aria-checked={value === o.id}
          className={`radiogroup-button${value === o.id ? " radiogroup-button--selected" : ""}`}
          disabled={busy}
          onClick={() => onPick(o.id)}
        >
          {o.label}
        </button>
      ))}
    </div>
  );

  const toggle = (label: string, checked: boolean, set: (v: boolean) => void) => (
    <label className="config-toggle">
      <input type="checkbox" checked={checked} disabled={busy} onChange={(e) => set(e.target.checked)} />
      <span>{label}</span>
    </label>
  );

  return createPortal(
    <div className="modal-overlay" onClick={close}>
      <div
        className="modal-content"
        role="dialog"
        aria-modal="true"
        aria-labelledby="map-export-title"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-header">
          <div className="modal-title" id="map-export-title">
            Export map
          </div>
        </div>
        <div className="modal-body">
          <form
            className="export-form"
            onSubmit={(e) => {
              e.preventDefault();
              void run();
            }}
          >
            <div className="config-panel">
              <div className="ds-field">
                <span className="ds-field-label" id="map-export-title-label">
                  Title
                </span>
                <input
                  ref={titleRef}
                  type="text"
                  aria-labelledby="map-export-title-label"
                  maxLength={200}
                  value={title}
                  disabled={busy}
                  onChange={(e) => setTitle(e.target.value)}
                />
                <span className="config-hint">{mapExportFileName(title, format, new Date())}</span>
              </div>
              <div className="ds-field">
                <span className="ds-field-label" id="map-export-format-label">
                  Format
                </span>
                {radios("map-export-format-label", FORMATS, format, setFormat)}
              </div>
              {format === "pdf" && (
                <div className="ds-field">
                  <span className="ds-field-label" id="map-export-page-label">
                    Page
                  </span>
                  {radios("map-export-page-label", PAGES, page, setPage)}
                </div>
              )}
              <div className="config-group">
                <span className="config-group-label">Include</span>
                {toggle("Legend", legend, setLegend)}
                {toggle("Scale bar", scaleBar, setScaleBar)}
                {toggle("Attribution", attribution, setAttribution)}
              </div>
              {done && (
                <div className="config-hint" role="status">
                  <div>{`Downloaded ${done.filename}.`}</div>
                  {done.notes.map((n) => (
                    <div key={n}>{n}</div>
                  ))}
                </div>
              )}
              {error && (
                <div className="export-error" role="alert">
                  {error}
                </div>
              )}
              <div className="ds-actions">
                <button type="submit" className="btn-primary btn-sm" disabled={busy}>
                  {busy ? "Exporting…" : "Export"}
                </button>
                <button type="button" className="ghost-sm" disabled={busy} onClick={close}>
                  {done ? "Close" : "Cancel"}
                </button>
              </div>
            </div>
          </form>
        </div>
      </div>
    </div>,
    document.body,
  );
}
