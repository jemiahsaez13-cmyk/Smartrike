import * as ExpoLocation from 'expo-location';
import { findBoacBarangay } from '@/utils/todaRoute';

// On-device geocoding helpers (expo-location) for the map pin picker. No Google
// Roads/Directions APIs are used — `reverseGeocode` names a dropped pin and
// `forwardGeocode` locates a typed address, both via the phone's own geocoder.
export class GeocodingService {
  // Build a readable address from a coordinate using the device geocoder.
  // When called with withBarangay=true, also returns the detected Boac barangay
  // (from r.district / r.subregion) so callers can stamp Location.barangay for
  // TODA route matching. Falls back to coordinate string when geocoding fails.
  async reverseGeocode(latitude: number, longitude: number): Promise<string>;
  async reverseGeocode(
    latitude: number,
    longitude: number,
    withBarangay: true,
  ): Promise<{ address: string; barangay: string | undefined }>;
  async reverseGeocode(
    latitude: number,
    longitude: number,
    withBarangay?: true,
  ): Promise<string | { address: string; barangay: string | undefined }> {
    let address = `${latitude.toFixed(5)}, ${longitude.toFixed(5)}`;
    let rawDistrict: string | null | undefined;
    try {
      const results = await ExpoLocation.reverseGeocodeAsync({ latitude, longitude });
      const r = results?.[0];
      if (r) {
        rawDistrict = r.district ?? r.subregion;
        const parts = [
          r.name && r.name !== r.street ? r.name : null,
          r.street,
          r.district,
          r.city || r.subregion,
        ].filter(Boolean);
        const line = Array.from(new Set(parts)).join(', ');
        if (line) address = line;
      }
    } catch {
      // Geocoder can be unavailable (e.g. web) — use coordinate fallback.
    }
    if (!withBarangay) return address;
    // Try to identify the Boac barangay from the geocoder's district field or
    // the full address string — the device geocoder often puts it in district.
    const barangay = findBoacBarangay(rawDistrict, address);
    return { address, barangay };
  }

  // Turn a typed address into coordinates (e.g. a saved address with no pin yet).
  // Returns null if it can't be located.
  async forwardGeocode(address: string): Promise<{ latitude: number; longitude: number } | null> {
    try {
      const results = await ExpoLocation.geocodeAsync(address);
      const r = results?.[0];
      if (r && typeof r.latitude === 'number' && typeof r.longitude === 'number') {
        return { latitude: r.latitude, longitude: r.longitude };
      }
    } catch {
      // Geocoder unavailable — caller falls back.
    }
    return null;
  }
}
