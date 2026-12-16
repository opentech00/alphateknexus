import { supabase } from './supabase';
import { reverseGeocode, formatSuggestion } from './addressSearch';

export type SharedTrackingLocation = {
  latitude: number;
  longitude: number;
  address: string | null;
};

let latest: SharedTrackingLocation | null = null;
const listeners = new Set<(location: SharedTrackingLocation | null) => void>();

export function readSharedTrackingLocation() {
  return latest;
}

export function subscribeSharedTrackingLocation(listener: (location: SharedTrackingLocation | null) => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function publish(location: SharedTrackingLocation) {
  latest = location;
  listeners.forEach((listener) => listener(location));
}

/** Must run inside the Track click so the browser can show the location prompt. */
export async function shareLocationForTracking(): Promise<SharedTrackingLocation> {
  if (!navigator.geolocation) throw new Error('This browser cannot share your location.');
  const position = await new Promise<GeolocationPosition>((resolve, reject) => {
    navigator.geolocation.getCurrentPosition(resolve, reject, {
      enableHighAccuracy: true,
      timeout: 12000,
      maximumAge: 0,
    });
  });
  const latitude = position.coords.latitude;
  const longitude = position.coords.longitude;
  let address = `${latitude.toFixed(5)}, ${longitude.toFixed(5)}`;
  try {
    const place = await reverseGeocode(latitude, longitude);
    if (place) address = formatSuggestion(place);
  } catch {
    // Keep the coordinate line so the profile address still updates.
  }
  const { data: { user } } = await supabase.auth.getUser();
  if (user) {
    await supabase.from('profiles').update({ address }).eq('id', user.id);
  }
  const shared = { latitude, longitude, address };
  publish(shared);
  return shared;
}
