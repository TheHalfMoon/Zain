/**
 * Y-00 Increment 2: hide real-browser cookie import from Preview Settings.
 * Desktop IPC remains gated by ZAIN_ENABLE_BROWSER_IMPORT (default off).
 * Full BrowserImport deletion is a later Y-00 increment — do not delete user profiles here.
 */
export const BROWSER_IMPORT_UI_ENABLED: boolean = false;
