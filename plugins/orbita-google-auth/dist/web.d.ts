import type { OrbitaGoogleAuthPlugin } from './definitions';
export declare class OrbitaGoogleAuthWeb implements OrbitaGoogleAuthPlugin {
    signIn(): Promise<{
        email: string;
        accessToken: string;
    }>;
    getAccessToken(): Promise<{
        accessToken: string;
    }>;
    signOut(): Promise<void>;
}
