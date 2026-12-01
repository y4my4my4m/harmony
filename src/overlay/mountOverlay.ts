import { createApp } from 'vue';
import { waitForInitialLocale } from '@/i18n';
import OverlayApp from './OverlayApp.vue';

/** Mounts once the initial locale's messages are in: the first render shows no message keys. */
export async function mountOverlay(): Promise<void> {
  await waitForInitialLocale();
  createApp(OverlayApp).mount('#app');
}
