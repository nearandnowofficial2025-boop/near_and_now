/**
 * Loads the Google Maps JavaScript API once, on first use (only the Cluster
 * page needs it). The key is the same browser key the customer site uses,
 * VITE_GOOGLE_MAPS_API_KEY in the root .env (and in the admin project's
 * Vercel settings); the key's allowed websites must include the admin domain.
 */

const CALLBACK = '__nnAdminMapsReady';
let loading: Promise<typeof google.maps> | null = null;

export class MapsLoadError extends Error {
  constructor(public reason: 'missing_key' | 'failed', message: string) {
    super(message);
    this.name = 'MapsLoadError';
  }
}

export function googleMapsKey(): string {
  return String(import.meta.env.VITE_GOOGLE_MAPS_API_KEY || '').trim();
}

export function loadGoogleMaps(): Promise<typeof google.maps> {
  if (typeof window !== 'undefined' && window.google?.maps?.Map) return Promise.resolve(window.google.maps);
  if (loading) return loading;
  const key = googleMapsKey();
  if (!key) {
    return Promise.reject(new MapsLoadError('missing_key', 'The Google Maps key is not set for the admin panel (VITE_GOOGLE_MAPS_API_KEY).'));
  }
  loading = new Promise<typeof google.maps>((resolve, reject) => {
    const fail = (message: string) => {
      loading = null; // let a retry start a fresh load
      reject(new MapsLoadError('failed', message));
    };
    (window as unknown as Record<string, unknown>)[CALLBACK] = () => {
      if (window.google?.maps?.Map) resolve(window.google.maps);
      else fail('Google Maps loaded but is not usable.');
    };
    // Google calls this when the key is refused (wrong key, website not allowed, API not enabled).
    (window as unknown as Record<string, unknown>).gm_authFailure = () =>
      fail('Google Maps refused the key. Check that the Maps JavaScript API is enabled and that this website is allowed to use the key.');
    const script = document.createElement('script');
    script.src = `https://maps.googleapis.com/maps/api/js?key=${encodeURIComponent(key)}&v=weekly&loading=async&region=IN&language=en&callback=${CALLBACK}`;
    script.async = true;
    script.onerror = () => {
      script.remove();
      fail('Google Maps could not be loaded. Check the internet connection and try again.');
    };
    document.head.appendChild(script);
  });
  return loading;
}
