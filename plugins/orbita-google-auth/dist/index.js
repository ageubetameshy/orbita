import { registerPlugin } from '@capacitor/core';
const OrbitaGoogleAuth = registerPlugin('OrbitaGoogleAuth', {
    web: () => import('./web').then((m) => new m.OrbitaGoogleAuthWeb()),
});
export * from './definitions';
export { OrbitaGoogleAuth };
