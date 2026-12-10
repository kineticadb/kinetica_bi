// Phase 162 (ADDR-V24-05): the sidebar Settings page. App renders it only with settings:manage.
import { AddressSearchSettings } from "./AddressSearchSettings";
import "./AppSettingsPage.css";

export function AppSettingsPage() {
  return (
    <div className="app-settings">
      <div className="app-settings-header">
        <h2>Settings</h2>
      </div>
      <AddressSearchSettings />
    </div>
  );
}
