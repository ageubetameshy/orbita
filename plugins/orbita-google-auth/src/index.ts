import { registerPlugin } from '@capacitor/core';

import type { OrbitaGoogleAuthPlugin } from './definitions';

const OrbitaGoogleAuth = registerPlugin<OrbitaGoogleAuthPlugin>('OrbitaGoogleAuth', {
  web: () => import('./web').then((m) => new m.OrbitaGoogleAuthWeb()),
});

export * from './definitions';
export { OrbitaGoogleAuth };
