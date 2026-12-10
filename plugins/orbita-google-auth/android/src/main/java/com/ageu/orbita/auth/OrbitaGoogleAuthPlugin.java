package com.ageu.orbita.auth;

import android.app.Activity;
import android.content.Intent;

import androidx.activity.result.ActivityResult;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.google.android.gms.auth.GoogleAuthException;
import com.google.android.gms.auth.GoogleAuthUtil;
import com.google.android.gms.auth.UserRecoverableAuthException;
import com.google.android.gms.auth.api.signin.GoogleSignIn;
import com.google.android.gms.auth.api.signin.GoogleSignInAccount;
import com.google.android.gms.auth.api.signin.GoogleSignInClient;
import com.google.android.gms.auth.api.signin.GoogleSignInOptions;
import com.google.android.gms.auth.api.signin.GoogleSignInStatusCodes;
import com.google.android.gms.common.api.ApiException;
import com.google.android.gms.common.api.Scope;
import com.google.android.gms.tasks.Task;

import java.io.IOException;

/**
 * Login nativo do Google (Google Play Services) para o backup do Órbita.
 *
 * Igual ao WhatsApp: ao conectar, o app abre o seletor de contas do
 * próprio Android — a janelinha do sistema com as contas Google já no
 * aparelho e "Adicionar conta". Nada de navegador, nada de digitar
 * e-mail/senha.
 *
 * Por que um plugin local (e não o @codetrix-studio/capacitor-google-auth
 * ou o fork @WMOH-DEV): o código Java desses plugins pede o token ao
 * Android com os escopos fixos "oauth2:profile email", e o token
 * devolvido NÃO inclui o escopo do Drive — as chamadas ao Drive voltam
 * 403 ("permissão insuficiente"). Aqui o token é pedido com
 * GoogleAuthUtil.getToken e o escopo do Drive já no pedido, então o
 * token devolvido inclui "https://www.googleapis.com/auth/drive.appdata".
 *
 * O cliente OAuth Android criado no Google Cloud (pacote com.ageu.punchin
 * + SHA-1 da keystore de release) é conferido pelo próprio Play Services
 * na hora do login — nenhum Client ID vai no código do app.
 */
@CapacitorPlugin(name = "OrbitaGoogleAuth")
public class OrbitaGoogleAuthPlugin extends Plugin {

    /** Pasta oculta só do app no Google Drive (igual ao WhatsApp). */
    private static final String DRIVE_SCOPE = "https://www.googleapis.com/auth/drive.appdata";
    /** Escopos do token pedido ao GoogleAuthUtil.getToken. */
    private static final String TOKEN_SCOPE = "oauth2:email profile " + DRIVE_SCOPE;

    private GoogleSignInClient signInClient;
    private String cachedToken;
    private GoogleSignInAccount pendingAccount;

    private GoogleSignInClient getClient() {
        if (signInClient == null) {
            GoogleSignInOptions gso = new GoogleSignInOptions.Builder(GoogleSignInOptions.DEFAULT_SIGN_IN)
                    .requestEmail()
                    .requestScopes(new Scope(DRIVE_SCOPE))
                    .build();
            signInClient = GoogleSignIn.getClient(getContext(), gso);
        }
        return signInClient;
    }

    private void runOnMain(Runnable runnable) {
        Activity activity = getActivity();
        if (activity != null) {
            activity.runOnUiThread(runnable);
        } else {
            runnable.run();
        }
    }

    /**
     * Conecta a conta Google: tenta a sessão silenciosa; sem sessão, abre o
     * seletor de contas do sistema. Devolve { email, accessToken }.
     */
    @PluginMethod
    public void signIn(PluginCall call) {
        getClient().silentSignIn().addOnCompleteListener(task -> {
            if (task.isSuccessful() && task.getResult() != null) {
                fetchToken(call, task.getResult(), false);
            } else {
                // Sem sessão: abre o seletor de contas do sistema.
                runOnMain(() -> startActivityForResult(call, getClient().getSignInIntent(), "onSignInResult"));
            }
        });
    }

    @ActivityCallback
    private void onSignInResult(PluginCall call, ActivityResult result) {
        if (result.getResultCode() != Activity.RESULT_OK || result.getData() == null) {
            call.reject("Login cancelado — nenhuma conta foi conectada.");
            return;
        }
        Task<GoogleSignInAccount> task = GoogleSignIn.getSignedInAccountFromIntent(result.getData());
        task.addOnCompleteListener(t -> {
            if (t.isSuccessful() && t.getResult() != null) {
                fetchToken(call, t.getResult(), false);
            } else {
                Exception e = t.getException();
                if (e instanceof ApiException
                        && ((ApiException) e).getStatusCode() == GoogleSignInStatusCodes.SIGN_IN_CANCELLED) {
                    call.reject("Login cancelado — nenhuma conta foi conectada.");
                } else {
                    call.reject("Não foi possível concluir o login com o Google. Tente de novo.");
                }
            }
        });
    }

    /**
     * Busca o token com o escopo do Drive. Roda fora da thread principal
     * (GoogleAuthUtil.getToken faz rede). Se o Google precisar mostrar o
     * consentimento do escopo na primeira vez, abre a tela dele e tenta de
     * novo quando voltar.
     */
    private void fetchToken(PluginCall call, GoogleSignInAccount account, boolean forceFresh) {
        new Thread(() -> {
            try {
                if (forceFresh && cachedToken != null) {
                    try {
                        GoogleAuthUtil.invalidateToken(getContext(), cachedToken);
                    } catch (Exception ignored) {
                        // Se não der para invalidar, o getToken abaixo decide.
                    }
                    cachedToken = null;
                }
                String token = GoogleAuthUtil.getToken(getContext(), account.getAccount(), TOKEN_SCOPE);
                cachedToken = token;
                JSObject ret = new JSObject();
                ret.put("email", account.getEmail());
                ret.put("accessToken", token);
                call.resolve(ret);
            } catch (UserRecoverableAuthException e) {
                // Primeira vez: o Google precisa mostrar o consentimento do
                // escopo do Drive. Guarda a conta e abre a tela dele.
                pendingAccount = account;
                runOnMain(() -> startActivityForResult(call, e.getIntent(), "onRecoverResult"));
            } catch (GoogleAuthException | IOException e) {
                call.reject("Não foi possível concluir o login com o Google. Tente de novo.");
            }
        }).start();
    }

    @ActivityCallback
    private void onRecoverResult(PluginCall call, ActivityResult result) {
        if (result.getResultCode() != Activity.RESULT_OK || pendingAccount == null) {
            pendingAccount = null;
            call.reject("O Google não autorizou o acesso ao Drive. Tente de novo.");
            return;
        }
        GoogleSignInAccount account = pendingAccount;
        pendingAccount = null;
        fetchToken(call, account, false);
    }

    /**
     * Devolve um token de acesso válido para a conta conectada. Invalida o
     * token guardado antes de pedir outro, para não devolver o mesmo token
     * que o Drive acabou de rejeitar.
     */
    @PluginMethod
    public void getAccessToken(PluginCall call) {
        GoogleSignInAccount account = GoogleSignIn.getLastSignedInAccount(getContext());
        if (account == null) {
            call.reject("Nenhuma conta Google conectada. Conecte a conta de novo.");
            return;
        }
        fetchToken(call, account, true);
    }

    /** Sai da conta Google e invalida o token guardado. */
    @PluginMethod
    public void signOut(PluginCall call) {
        getClient().signOut().addOnCompleteListener(task -> {
            String token = cachedToken;
            cachedToken = null;
            pendingAccount = null;
            if (token != null) {
                new Thread(() -> {
                    try {
                        GoogleAuthUtil.invalidateToken(getContext(), token);
                    } catch (Exception ignored) {
                        // A saída local já foi feita; o token expira sozinho.
                    }
                }).start();
            }
            call.resolve();
        });
    }
}
