/**
 * Backup na nuvem (Google Drive) — Órbita 1.0.18.
 *
 * Como funciona: o backup JSON (o mesmo do backup local) é enviado para a
 * pasta oculta appDataFolder do Google Drive da própria pessoa que conectou
 * a conta — igual ao WhatsApp: cada um guarda o seu backup no seu Drive, e
 * o Órbita só enxerga os arquivos que ele mesmo criou lá. Funciona com
 * QUALQUER conta Google, sem lista de testes: o cadastro no Google Cloud
 * fica em modo de produção, aberto.
 *
 * Login: fluxo OAuth 2.0 com PKCE aberto no navegador do sistema
 * (@capacitor/browser, aba personalizada), NUNCA dentro do WebView — o
 * Google bloqueia login dentro de WebView ("disallowed_useragent"). Depois
 * do login, o Google volta para o app pelo endereço com o esquema reverso
 * do Client ID Android
 * (com.googleusercontent.apps.257791553870-2kfi9p5kgp6ehhq3lk8ttrerc790uvs4:/oauth2redirect),
 * recebido por @capacitor/app
 * ("appUrlOpen"); o filtro de intent correspondente é adicionado ao
 * AndroidManifest por tools/patch-android.js (o manifest é gerado no
 * GitHub Actions, por isso o filtro não está versionado no projeto).
 *
 * Por que não o plugin de login do Google: o plugin
 * (@codetrix-studio/capacitor-google-auth e o fork @WMOH-DEV, mesma base)
 * pede o token ao Android com os escopos fixos "profile email" e o
 * accessToken que ele devolve NÃO inclui o escopo do Drive — as chamadas
 * ao Drive voltariam 403 ("permissão insuficiente"). O fork também não
 * está publicado no npm (404 nas duas grafias do nome) e instalar direto
 * do GitHub foi descartado. Por isso o login é feito pelo fluxo PKCE, que
 * pede o escopo do Drive já na autorização e devolve um token com ele.
 *
 * Tokens: o token de acesso (e o de atualização) ficam SÓ em memória
 * (variáveis deste módulo). Ao fechar o app eles somem e é preciso
 * conectar a conta de novo para salvar ou restaurar. No aparelho só ficam
 * guardados o e-mail da conta e a data do último backup (localStorage
 * "orbita-drive-v1") — nunca nenhum token.
 */
import { App } from '@capacitor/app'
import { Browser } from '@capacitor/browser'
import { Capacitor } from '@capacitor/core'

/** Client ID OAuth do tipo Android no Google Cloud — projeto "Orbita" (ID
 * impactful-veld-517320-a9), tela de consentimento em PRODUÇÃO, sem lista
 * de testes: qualquer conta Google pode entrar. Tem que ser o cliente
 * Android (e não o Web): o login volta para o app por esquema personalizado
 * (com.googleusercontent.apps.257791553870-2kfi9p5kgp6ehhq3lk8ttrerc790uvs4:/oauth2redirect)
 * e o Google só aceita esse tipo de
 * retorno para clientes Android/iOS/Desktop — cliente Web só aceita https,
 * e com ele o login seria recusado com redirect_uri_mismatch. É um
 * identificador público, não um segredo: a troca do código por token usa
 * PKCE e não precisa de client_secret. */
export const GOOGLE_WEB_CLIENT_ID = '257791553870-2kfi9p5kgp6ehhq3lk8ttrerc790uvs4.apps.googleusercontent.com'

/** Escopos pedidos no login: identidade da conta + a pasta oculta do app. */
export const DRIVE_SCOPES = [
  'openid',
  'email',
  'profile',
  'https://www.googleapis.com/auth/drive.appdata',
]

/** Para onde o Google volta depois do login: o esquema reverso do Client
 * ID Android (com.googleusercontent.apps.<client-id>:/oauth2redirect).
 * Tem que ser esse: o cliente Android só aceita esse endereço de retorno —
 * o esquema do pacote (com.ageu.punchin:/oauth2redirect) é recusado pelo
 * Google com "Erro 400: invalid_request" (testado em 10/12/2026). */
export const DRIVE_REDIRECT_URI = 'com.googleusercontent.apps.257791553870-2kfi9p5kgp6ehhq3lk8ttrerc790uvs4:/oauth2redirect'

const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth'
const TOKEN_URL = 'https://oauth2.googleapis.com/token'
const USERINFO_URL = 'https://openidconnect.googleapis.com/v1/userinfo'

/** Nome do arquivo de backup na nuvem: o mesmo do backup local. */
export function cloudBackupFileName(d = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0')
  return `orbita-backup-${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}.json`
}

export function isDriveConfigured(): boolean {
  return !GOOGLE_WEB_CLIENT_ID.startsWith('SEU_')
}

// ---------------------------------------------------------------------------
// O que fica guardado no aparelho: só e-mail e data do último backup.
// ---------------------------------------------------------------------------
const DRIVE_META_KEY = 'orbita-drive-v1'

export interface DriveMeta {
  email: string | null
  lastBackupAt: string | null
}

export function loadDriveMeta(): DriveMeta {
  try {
    const raw = localStorage.getItem(DRIVE_META_KEY)
    if (raw) {
      const p = JSON.parse(raw) as DriveMeta
      return { email: p.email ?? null, lastBackupAt: p.lastBackupAt ?? null }
    }
  } catch { /* meta corrompida: começa zerada */ }
  return { email: null, lastBackupAt: null }
}

export function saveDriveMeta(meta: DriveMeta) {
  localStorage.setItem(DRIVE_META_KEY, JSON.stringify(meta))
}

// ---------------------------------------------------------------------------
// Sessão: tokens SÓ em memória. Ao fechar o app, somem.
// ---------------------------------------------------------------------------
let accessToken: string | null = null
let refreshToken: string | null = null
let signedInEmail: string | null = null

export function isDriveSignedIn(): boolean {
  return accessToken !== null && signedInEmail !== null
}

export function getDriveEmail(): string | null {
  return signedInEmail
}

// ---------------------------------------------------------------------------
// PKCE (RFC 7636): prova de posse do código, sem segredo no app.
// ---------------------------------------------------------------------------
function randomToken(length: number): string {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~'
  const bytes = new Uint8Array(length)
  crypto.getRandomValues(bytes)
  return Array.from(bytes, (b) => chars[b % chars.length]).join('')
}

async function sha256Base64Url(input: string): Promise<string> {
  const data = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input))
  let bin = ''
  new Uint8Array(data).forEach((b) => { bin += String.fromCharCode(b) })
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

// ---------------------------------------------------------------------------
// Login com Google (navegador do sistema + PKCE)
// ---------------------------------------------------------------------------
interface TokenResponse {
  access_token: string
  refresh_token?: string
  expires_in: number
  token_type: string
}

async function exchangeCode(code: string, verifier: string): Promise<TokenResponse> {
  let res: Response
  try {
    res = await fetch(TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: GOOGLE_WEB_CLIENT_ID,
        code,
        code_verifier: verifier,
        redirect_uri: DRIVE_REDIRECT_URI,
        grant_type: 'authorization_code',
      }),
    })
  } catch {
    throw new Error('Sem conexão com a internet. Verifique a conexão e tente de novo.')
  }
  if (!res.ok) throw new Error('Não foi possível concluir o login com o Google. Tente de novo.')
  return res.json() as Promise<TokenResponse>
}

async function fetchUserEmail(token: string): Promise<string> {
  let res: Response
  try {
    res = await fetch(USERINFO_URL, { headers: { Authorization: `Bearer ${token}` } })
  } catch {
    throw new Error('Sem conexão com a internet. Verifique a conexão e tente de novo.')
  }
  if (!res.ok) throw new Error('Não foi possível confirmar a conta Google. Tente de novo.')
  const me = (await res.json()) as { email?: string }
  if (!me.email) throw new Error('O Google não devolveu o e-mail da conta. Tente de novo.')
  return me.email
}

/** Abre o login com Google no navegador do sistema e devolve o e-mail da
 * conta conectada. Fechar o navegador sem concluir é cancelamento, não
 * erro. Só funciona no aplicativo instalado no celular. */
export async function signInDrive(): Promise<string> {
  if (!isDriveConfigured()) {
    throw new Error('O login com Google ainda não foi configurado. Falta criar o cadastro do Órbita no Google Cloud e trocar o Client ID no código.')
  }
  if (!Capacitor.isNativePlatform()) {
    throw new Error('O backup na nuvem funciona no aplicativo instalado no celular. Na web, use o backup JSON local.')
  }
  const verifier = randomToken(64)
  const challenge = await sha256Base64Url(verifier)
  const state = randomToken(32)
  const params = new URLSearchParams({
    client_id: GOOGLE_WEB_CLIENT_ID,
    redirect_uri: DRIVE_REDIRECT_URI,
    response_type: 'code',
    scope: DRIVE_SCOPES.join(' '),
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state,
    access_type: 'offline',
    // Sem o consentimento explícito a cada login, o Google não devolve o
    // token de atualização — e como ele fica só em memória, é preciso um
    // novo a cada login.
    prompt: 'consent',
  })
  const code = await new Promise<string>((resolve, reject) => {
    let settled = false
    // O ouvinte do retorno é registrado ANTES de abrir o navegador.
    void App.addListener('appUrlOpen', (event) => {
      if (settled || !event.url.startsWith(DRIVE_REDIRECT_URI)) return
      let url: URL
      try {
        url = new URL(event.url)
      } catch {
        return
      }
      const fail = (message: string) => {
        settled = true
        void Browser.close().catch(() => undefined)
        reject(new Error(message))
      }
      const error = url.searchParams.get('error')
      if (error) {
        fail(error === 'access_denied'
          ? 'Login cancelado — nenhuma conta foi conectada.'
          : 'O Google não concluiu o login. Tente de novo.')
        return
      }
      if (url.searchParams.get('state') !== state) {
        fail('Resposta de login inválida. Tente de novo.')
        return
      }
      const c = url.searchParams.get('code')
      if (!c) {
        fail('O Google não devolveu o código de login. Tente de novo.')
        return
      }
      settled = true
      void Browser.close().catch(() => undefined)
      resolve(c)
    }).then((handle) => {
      // Abre o navegador SÓ depois que o ouvinte do retorno está pronto.
      void Browser.open({ url: `${AUTH_URL}?${params.toString()}` }).then(() => {
        // O navegador fechou sem voltar com código: o usuário cancelou.
        if (!settled) {
          settled = true
          void handle.remove().catch(() => undefined)
          reject(new Error('Login cancelado — nenhuma conta foi conectada.'))
        } else {
          void handle.remove().catch(() => undefined)
        }
      }).catch(() => {
        if (!settled) {
          settled = true
          void handle.remove().catch(() => undefined)
          reject(new Error('Não foi possível abrir o navegador para o login. Tente de novo.'))
        }
      })
    }).catch(() => {
      if (!settled) {
        settled = true
        reject(new Error('Não foi possível preparar o login com o Google. Tente de novo.'))
      }
    })
  })
  const tokens = await exchangeCode(code, verifier)
  accessToken = tokens.access_token
  refreshToken = tokens.refresh_token ?? null
  const email = await fetchUserEmail(accessToken)
  signedInEmail = email
  return email
}

/** Desconecta a conta Google e limpa os tokens da memória. */
export async function signOutDrive(): Promise<void> {
  accessToken = null
  refreshToken = null
  signedInEmail = null
}

// ---------------------------------------------------------------------------
// Chamadas ao Drive (com renovação do token quando expira)
// ---------------------------------------------------------------------------
async function refreshAccessToken(): Promise<string> {
  if (!refreshToken) {
    throw new Error('Sua sessão com o Google expirou. Conecte a conta de novo.')
  }
  let res: Response
  try {
    res = await fetch(TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: GOOGLE_WEB_CLIENT_ID,
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
      }),
    })
  } catch {
    throw new Error('Sem conexão com a internet. Verifique a conexão e tente de novo.')
  }
  if (!res.ok) {
    accessToken = null
    refreshToken = null
    signedInEmail = null
    throw new Error('Sua sessão com o Google expirou. Conecte a conta de novo.')
  }
  const data = (await res.json()) as TokenResponse
  accessToken = data.access_token
  if (data.refresh_token) refreshToken = data.refresh_token
  return accessToken
}

async function getAccessToken(): Promise<string> {
  if (accessToken) return accessToken
  return refreshAccessToken()
}

function driveErrorMessage(status: number): string {
  if (status === 403) return 'O Google não permitiu o acesso à pasta do Drive. Desconecte e conecte a conta de novo.'
  if (status === 404) return 'Backup não encontrado no Google Drive.'
  return `O Google Drive respondeu com erro (${status}). Tente de novo.`
}

async function driveFetch(path: string, init: RequestInit, retried = false): Promise<Response> {
  const token = await getAccessToken()
  let res: Response
  try {
    res = await fetch(`https://www.googleapis.com${path}`, {
      ...init,
      headers: { Authorization: `Bearer ${token}`, ...(init.headers || {}) },
    })
  } catch {
    throw new Error('Sem conexão com a internet. Verifique a conexão e tente de novo.')
  }
  if (res.status === 401 && !retried) {
    // Token expirou no meio do uso: renova uma vez e tenta de novo.
    await refreshAccessToken()
    return driveFetch(path, init, true)
  }
  if (!res.ok) throw new Error(driveErrorMessage(res.status))
  return res
}

// ---------------------------------------------------------------------------
// Arquivos de backup na appDataFolder
// ---------------------------------------------------------------------------
export interface CloudBackupFile {
  id: string
  name: string
  modifiedTime: string
}

async function listCloudBackups(): Promise<CloudBackupFile[]> {
  const q = `'appDataFolder' in parents and name contains 'orbita-backup-' and trashed = false`
  const res = await driveFetch(
    `/drive/v3/files?q=${encodeURIComponent(q)}&spaces=appDataFolder&fields=files(id,name,modifiedTime)&orderBy=modifiedTime desc&pageSize=10`,
    { method: 'GET' },
  )
  const data = (await res.json()) as { files?: CloudBackupFile[] }
  return data.files ?? []
}

/** Envia o backup JSON para o Drive: cria o arquivo do dia, ou atualiza o
 * arquivo com o mesmo nome se ele já existir. Devolve nome e data. */
export async function uploadBackupToDrive(fileName: string, text: string): Promise<{ fileName: string; modifiedTime: string }> {
  const existing = (await listCloudBackups()).find((f) => f.name === fileName)
  if (existing) {
    const res = await driveFetch(`/upload/drive/v3/files/${existing.id}?uploadType=media`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: text,
    })
    const updated = (await res.json()) as { modifiedTime: string }
    return { fileName, modifiedTime: updated.modifiedTime }
  }
  const createdRes = await driveFetch('/drive/v3/files', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: fileName, mimeType: 'application/json', parents: ['appDataFolder'] }),
  })
  const created = (await createdRes.json()) as { id: string }
  const uploadedRes = await driveFetch(`/upload/drive/v3/files/${created.id}?uploadType=media`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: text,
  })
  const uploaded = (await uploadedRes.json()) as { modifiedTime: string }
  return { fileName, modifiedTime: uploaded.modifiedTime }
}

/** Baixa o backup mais recente da appDataFolder. Null quando não há nenhum. */
export async function downloadLatestBackupFromDrive(): Promise<{ fileName: string; modifiedTime: string; text: string } | null> {
  const files = await listCloudBackups()
  const latest = files[0]
  if (!latest) return null
  const res = await driveFetch(`/drive/v3/files/${latest.id}?alt=media`, { method: 'GET' })
  const text = await res.text()
  return { fileName: latest.name, modifiedTime: latest.modifiedTime, text }
}
