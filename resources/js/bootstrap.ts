import axios from 'axios';

window.axios = axios;

window.axios.defaults.headers.common['X-Requested-With'] = 'XMLHttpRequest';

// CSRF global: semua POST axios (pattern, scan, export) wajib bawa token
// agar tidak ditolak 419 oleh Laravel.
const csrfToken = () => (document.querySelector('meta[name="csrf-token"]') as HTMLMetaElement)?.content || '';
if (csrfToken()) {
    window.axios.defaults.headers.common['X-CSRF-TOKEN'] = csrfToken();
}
window.axios.interceptors.request.use((config) => {
    const token = csrfToken();
    if (token) {
        config.headers.set('X-CSRF-TOKEN', token);
    }
    return config;
});

import Echo from 'laravel-echo';
import Pusher from 'pusher-js';

const reverbAppKey = import.meta.env.VITE_REVERB_APP_KEY?.trim();

// Realtime is optional. Instantiating Echo without a key makes Pusher throw
// during application startup and prevents the rest of the UI from loading.
if (reverbAppKey) {
    (window as any).Pusher = Pusher;

    (window as any).Echo = new Echo({
        broadcaster: 'reverb',
        key: reverbAppKey,
        wsHost: import.meta.env.VITE_REVERB_HOST,
        wsPort: import.meta.env.VITE_REVERB_PORT ?? 8080,
        wssPort: import.meta.env.VITE_REVERB_PORT ?? 443,
        forceTLS: (import.meta.env.VITE_REVERB_SCHEME ?? 'https') === 'https',
        enabledTransports: ['ws', 'wss'],
    });
}
