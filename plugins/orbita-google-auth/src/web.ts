import type { OrbitaGoogleAuthPlugin } from './definitions';

export class OrbitaGoogleAuthWeb implements OrbitaGoogleAuthPlugin {
  async signIn(): Promise<{ email: string; accessToken: string }> {
    throw new Error('O login com Google só funciona no aplicativo instalado no celular.');
  }

  async getAccessToken(): Promise<{ email: string; accessToken: string }> {
    throw new Error('O login com Google só funciona no aplicativo instalado no celular.');
  }

  async signOut(): Promise<void> {
    throw new Error('O login com Google só funciona no aplicativo instalado no celular.');
  }
}
