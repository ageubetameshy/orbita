export interface OrbitaGoogleAuthPlugin {
    /**
     * Abre o seletor de contas do sistema Android (as contas Google já no
     * aparelho + "Adicionar conta") e devolve o e-mail da conta escolhida e
     * um token de acesso que inclui o escopo do Drive
     * (https://www.googleapis.com/auth/drive.appdata). Na primeira vez, o
     * Google pode pedir para autorizar o acesso à pasta do Drive.
     */
    signIn(): Promise<{
        email: string;
        accessToken: string;
    }>;
    /**
     * Devolve um token de acesso válido para a conta conectada. Renova o
     * token quando preciso (o token anterior é invalidado antes).
     */
    getAccessToken(): Promise<{
        accessToken: string;
    }>;
    /** Sai da conta Google e invalida o token. */
    signOut(): Promise<void>;
}
