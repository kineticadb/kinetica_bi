/** Phase 173 (MEXP-V26-01/03/04): the Export map dialog. */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, cleanup, act, within } from "@testing-library/react";
import MapExportDialog from "./MapExportDialog";

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function setup(over: Partial<React.ComponentProps<typeof MapExportDialog>> = {}) {
  const onExport = vi.fn(async () => ({ filename: "x.png", notes: [] as string[] }));
  const onClose = vi.fn();
  const utils = render(
    <div style={{ transform: "translateX(0)" }}>
      <MapExportDialog defaultTitle="Taxi pickups" onExport={onExport} onClose={onClose} {...over} />
    </div>,
  );
  return { onExport, onClose, ...utils };
}

describe("MEXP dialog", () => {
  beforeEach(() => cleanup());

  it("MEXP-D1 portals to body; Title prefilled and focused; PNG; Legend / Scale bar / Attribution on; Page hidden for PNG", () => {
    const { container } = setup();
    const dialog = screen.getByRole("dialog", { name: "Export map" });
    expect(container.contains(dialog)).toBe(false);
    expect(dialog.closest(".modal-overlay")?.parentElement).toBe(document.body);
    const title = screen.getByLabelText("Title") as HTMLInputElement;
    expect(title.value).toBe("Taxi pickups");
    expect(document.activeElement).toBe(title);
    expect(screen.getByRole("radio", { name: "PNG" })).toHaveAttribute("aria-checked", "true");
    expect(screen.getByRole("radio", { name: "PDF" })).toHaveAttribute("aria-checked", "false");
    for (const name of ["Legend", "Scale bar", "Attribution"]) {
      expect((screen.getByRole("checkbox", { name }) as HTMLInputElement).checked).toBe(true);
    }
    expect(screen.queryByRole("radiogroup", { name: "Page" })).toBeNull();
    expect(within(dialog).getByText("Taxi pickups-", { exact: false })).toBeInTheDocument(); // filename hint
  });

  it("MEXP-D2 PDF shows Page (Letter / A4, Letter first); the choices reach onExport", async () => {
    const { onExport } = setup();
    fireEvent.click(screen.getByRole("radio", { name: "PDF" }));
    const page = screen.getByRole("radiogroup", { name: "Page" });
    expect(within(page).getByRole("radio", { name: "Letter landscape" })).toHaveAttribute("aria-checked", "true");
    fireEvent.click(within(page).getByRole("radio", { name: "A4 landscape" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Legend" }));
    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Export" }));
    });
    expect(onExport).toHaveBeenCalledWith({
      title: "",
      format: "pdf",
      page: "a4",
      legend: false,
      scaleBar: true,
      attribution: true,
    });
  });

  it("MEXP-D3 Export and Cancel are disabled while it runs; a clean export closes the dialog", async () => {
    const d = deferred<{ filename: string; notes: string[] }>();
    const { onClose } = setup({ onExport: vi.fn(() => d.promise) });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Export" }));
    });
    expect(screen.getByRole("button", { name: "Exporting…" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Cancel" })).toBeDisabled();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).not.toHaveBeenCalled();
    await act(async () => {
      d.resolve({ filename: "x.png", notes: [] });
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("MEXP-D4 notes (e.g. the basemap was left out) keep the dialog open and are shown; Cancel becomes Close", async () => {
    const { onClose } = setup({
      onExport: vi.fn(async () => ({ filename: "Taxi pickups-2026-12-05.png", notes: ["The basemap could not be read."] })),
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Export" }));
    });
    const status = screen.getByRole("status");
    expect(status).toHaveTextContent("Downloaded Taxi pickups-2026-12-05.png");
    expect(status).toHaveTextContent("The basemap could not be read.");
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("MEXP-D5 a failure is shown (never silent) and the buttons come back", async () => {
    setup({ onExport: vi.fn(async () => Promise.reject(new Error("boom"))) });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Export" }));
    });
    expect(screen.getByRole("alert")).toHaveTextContent("Export failed: boom");
    expect(screen.getByRole("button", { name: "Export" })).not.toBeDisabled();
    expect(screen.getByRole("button", { name: "Cancel" })).not.toBeDisabled();
  });

  it("MEXP-D6 Cancel, Escape and the backdrop close when idle", () => {
    const { onClose } = setup();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    fireEvent.keyDown(window, { key: "Escape" });
    fireEvent.click(document.querySelector(".modal-overlay")!);
    expect(onClose).toHaveBeenCalledTimes(3);
  });
});
