/**
 * Bin location switch.
 *
 * The company does not number its racks yet, so bin locations are hidden from
 * employees. All the bin-location code is kept; only the screens are hidden.
 *
 * While SHOW_BIN_LOCATIONS is false:
 *   - "Putaway Bin Locations Directory" (Inventory > Facilities & Zones) is hidden.
 *   - "Warehouse Floor Plan & Active Route Polyline" (Route tab) is hidden.
 *   - Employees cannot choose or type a bin. Every new batch is stored in the
 *     placeholder bin UNASSIGNED_BIN_ID ("0").
 *
 * To start using bin locations later: set SHOW_BIN_LOCATIONS to true, rebuild the
 * app, create the real bins, then move stock out of bin "0".
 */
export const SHOW_BIN_LOCATIONS = false;

/**
 * Storage (temperature) zone switch. The company does not use zones or aisles: stock is only
 * tracked by facility. While false, every screen that lists, edits or groups by zone is hidden.
 * The zone data and code are kept so the switch can be turned back on.
 */
export const SHOW_STORAGE_ZONES = false;

/** Placeholder bin used for all stock while bin locations are hidden. */
export const UNASSIGNED_BIN_ID = '0';

/** Storage zone the placeholder bin belongs to (all current zones are dry). */
export const UNASSIGNED_BIN_ZONE = 'DRY';

/**
 * Returns the bin to save: the chosen bin, unchanged, when bin locations are shown
 * (so the normal validation still applies), otherwise always the placeholder bin.
 */
export function resolveBinId(chosen?: string | null): string {
  if (!SHOW_BIN_LOCATIONS) return UNASSIGNED_BIN_ID;
  return (chosen ?? '').toString().trim();
}
