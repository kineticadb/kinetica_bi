/**
 * Sidebar spec — covers nav rendering, active state, collapse/expand toggle,
 * and accessibility (aria-expanded, aria-label).
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, fireEvent, screen, cleanup } from "@testing-library/react";
import Sidebar from "./Sidebar";
import { useAuthStore } from "../store/auth";
import { useBrandStore } from "../store/brandStore";
import { seedAnalystStore, seedAdminStore, seedPermissionsStore } from "../test/seedAuthStore";
import { PERMISSIONS } from "../lib/permissions";

function renderSidebar(
  overrides: Partial<{
    activeKey: string;
    collapsed: boolean;
  }> = {},
) {
  const onSelect = vi.fn();
  const onToggleCollapse = vi.fn();
  const utils = render(
    <Sidebar
      activeKey={overrides.activeKey ?? "dashboards"}
      onSelect={onSelect}
      collapsed={overrides.collapsed ?? false}
      onToggleCollapse={onToggleCollapse}
    />,
  );
  return { ...utils, onSelect, onToggleCollapse };
}

describe("Sidebar", () => {
  beforeEach(() => {
    cleanup();
    useAuthStore.setState({ status: "unauthenticated", user: null });
    useBrandStore.setState({ appName: "Kinetica BI", logoUrl: null });
  });

  it("renders the base nav items with their labels (expanded); Settings is gated (162)", () => {
    renderSidebar();
    expect(screen.getByRole("button", { name: "Dashboards" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Datasets" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Settings" })).toBeNull();
  });

  it("EXPNAV-visible: a user with no permissions sees Exports", () => {
    renderSidebar();
    expect(screen.getByRole("button", { name: "Exports" })).toBeInTheDocument();
  });

  it("EXPNAV-order: Exports comes immediately after Datasets", () => {
    renderSidebar();
    const names = screen.getAllByRole("button").map((b) => b.textContent?.trim() ?? b.getAttribute("aria-label"));
    const d = names.indexOf("Datasets");
    expect(d).toBeGreaterThanOrEqual(0);
    expect(names[d + 1]).toBe("Exports");
  });

  it("EXPNAV-select: clicking Exports fires onSelect('exports')", () => {
    const { onSelect } = renderSidebar();
    fireEvent.click(screen.getByRole("button", { name: "Exports" }));
    expect(onSelect).toHaveBeenCalledWith("exports");
  });

  it("EXPNAV-active: activeKey exports marks the Exports item active", () => {
    renderSidebar({ activeKey: "exports" });
    expect(screen.getByRole("button", { name: "Exports" }).className).toContain("active");
    expect(screen.getByRole("button", { name: "Datasets" }).className).not.toContain("active");
  });

  it("active nav item has the .active class", () => {
    renderSidebar({ activeKey: "datasets" });
    expect(screen.getByRole("button", { name: "Datasets" }).className).toContain("active");
    expect(screen.getByRole("button", { name: "Dashboards" }).className).not.toContain("active");
  });

  it("clicking a nav item fires onSelect with that key", () => {
    const { onSelect } = renderSidebar();
    fireEvent.click(screen.getByRole("button", { name: "Datasets" }));
    expect(onSelect).toHaveBeenCalledWith("datasets");
  });

  it("renders the logo when expanded", () => {
    renderSidebar({ collapsed: false });
    expect(screen.getByRole("img", { name: "Kinetica BI" })).toBeInTheDocument();
  });

  it("hides the logo when collapsed", () => {
    renderSidebar({ collapsed: true });
    expect(screen.queryByRole("img")).toBeNull();
  });

  it("renders custom logo src and appName when brand store has values", () => {
    useBrandStore.setState({ logoUrl: "/api/branding/logo?v=9", appName: "Acme" });
    renderSidebar({ collapsed: false });
    const img = screen.getByRole("img", { name: "Acme" });
    expect(img).toBeInTheDocument();
    expect(img.getAttribute("src")).toBe("/api/branding/logo?v=9");
  });

  it("collapse toggle has correct aria-label + aria-expanded when expanded", () => {
    renderSidebar({ collapsed: false });
    const toggle = screen.getByRole("button", { name: "Collapse sidebar" });
    expect(toggle).toBeInTheDocument();
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
  });

  it("collapse toggle has correct aria-label + aria-expanded when collapsed", () => {
    renderSidebar({ collapsed: true });
    const toggle = screen.getByRole("button", { name: "Expand sidebar" });
    expect(toggle).toBeInTheDocument();
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
  });

  it("clicking the collapse toggle fires onToggleCollapse", () => {
    const { onToggleCollapse } = renderSidebar({ collapsed: false });
    fireEvent.click(screen.getByRole("button", { name: "Collapse sidebar" }));
    expect(onToggleCollapse).toHaveBeenCalledTimes(1);
  });

  it("collapsed sidebar adds .collapsed class to the aside container", () => {
    const { container } = renderSidebar({ collapsed: true });
    const aside = container.querySelector("aside.sidebar");
    expect(aside?.className).toContain("collapsed");
  });

  it("collapsed nav items carry title attribute for hover tooltip", () => {
    renderSidebar({ collapsed: true });
    expect(screen.getByRole("button", { name: "Dashboards" }).getAttribute("title"))
      .toBe("Dashboards");
  });

  it("expanded nav items have no title attribute (label is already visible)", () => {
    renderSidebar({ collapsed: false });
    expect(screen.getByRole("button", { name: "Dashboards" }).hasAttribute("title"))
      .toBe(false);
  });

  it("renders the GPU-DB footer text when expanded", () => {
    renderSidebar({ collapsed: false });
    expect(screen.getByText("GPU-DB")).toBeInTheDocument();
    expect(screen.getByText("Connected")).toBeInTheDocument();
  });

  it("hides the GPU-DB footer text when collapsed (status-dot still rendered)", () => {
    const { container } = renderSidebar({ collapsed: true });
    expect(screen.queryByText("GPU-DB")).toBeNull();
    expect(screen.queryByText("Connected")).toBeNull();
    expect(container.querySelector(".status-dot")).not.toBeNull();
  });

  describe("Phase 48 — gated nav items (GATE-V18-05)", () => {
    it("analyst: User Management, Roles and Settings nav items are hidden; base items still present", () => {
      seedAnalystStore();
      renderSidebar();
      // Gated items must NOT be present
      expect(screen.queryByRole("button", { name: "User Management" })).toBeNull();
      expect(screen.queryByRole("button", { name: "Roles" })).toBeNull();
      // 162: Settings needs settings:manage
      expect(screen.queryByRole("button", { name: "Settings" })).toBeNull();
      // Base items always visible
      expect(screen.getByRole("button", { name: "Dashboards" })).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Datasets" })).toBeInTheDocument();
    });

    it("admin (users:view + roles:view): User Management and Roles nav items are visible", () => {
      seedAdminStore();
      renderSidebar();
      // Gated items must be present
      expect(screen.getByRole("button", { name: "User Management" })).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Roles" })).toBeInTheDocument();
      // Base items still present; admin holds settings:manage so Settings shows (162)
      expect(screen.getByRole("button", { name: "Dashboards" })).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Datasets" })).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Settings" })).toBeInTheDocument();
    });

    it("AUDNAV-1: admin sees AI activity after Roles; analyst does not", () => {
      seedAdminStore();
      const { unmount } = renderSidebar();
      const names = screen.getAllByRole("button").map((b) => b.textContent);
      const roles = names.findIndex((n) => n?.includes("Roles"));
      const ai = names.findIndex((n) => n?.includes("AI activity"));
      expect(ai).toBeGreaterThan(roles);
      unmount();
      seedAnalystStore();
      renderSidebar();
      expect(screen.queryByRole("button", { name: "AI activity" })).toBeNull();
    });

    it("unauthenticated user: gated items hidden, base items present", () => {
      // user is null — default state after beforeEach reset
      renderSidebar();
      expect(screen.queryByRole("button", { name: "User Management" })).toBeNull();
      expect(screen.queryByRole("button", { name: "Roles" })).toBeNull();
      expect(screen.queryByRole("button", { name: "Settings" })).toBeNull();
      expect(screen.getByRole("button", { name: "Dashboards" })).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Datasets" })).toBeInTheDocument();
    });

    it("GEOPERM-3: Settings nav needs settings:manage", () => {
      seedPermissionsStore([PERMISSIONS.SETTINGS_MANAGE]);
      renderSidebar();
      expect(screen.getByRole("button", { name: "Settings" })).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Branding" })).toBeNull();
    });
  });
});
