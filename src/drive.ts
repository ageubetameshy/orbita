/**
 * Backup na nuvem (Google Drive) — Órbita 1.0.19.
 *
 * Como funciona: o backup JSON (o mesmo do backup local) é enviado para a
 * pasta oculta appDataFolder do Google Drive da própria pessoa que conectou
 * a conta — igual ao WhatsApp: cada um guarda o seu backup no seu Drive, e
 * o Órbita só enxerga os arquivos que ele mesmo criou lá. Funciona com
 * QUALQUER conta Google, sem lista de testes: o cadastro no Google Cloud
 * fica em modo de produção, aberto.
 *
 * Login: NATIVO do Android, igual ao WhatsApp. Ao tocar em "Conectar conta
 * Google", o app abre o seletor de contas do próprio sistema — a janelinha
 * com as contas Google já no aparelho e "Adicionar conta". Nada de
 * navegador, nada de digitar e-mail/senha. O login é feito pelo plugin
 * local `orbita-google-auth` (plugins/orbita-google-auth), com Google Play
 * Services: GoogleSignIn pede o e-mail e o escopo do Drive, e o token é
 * pedido com GoogleAuthUtil.getToken já com o escopo
 * "https://www.googleapis.com/auth/drive.appdata" — por isso o token
 * devolvido inclui o Drive. O cliente OAuth Android do Google Cloud
 * (pacote com.ageu.punchin + SHA-1 da keystore de release) é conferido
 * pelo próprio Play Services na hora do login; nenhum Client ID vai no
 * código do app.
 *
 * Por que não o plugin de login do Google: o plugin
 * (@codetrix-studio/capacitor-google-auth e o fork @WMOH-DEV, mesma base)
 * pede o token ao Android com os escopos fixos "profile email" e o
 * accessToken que ele devolve NÃO inclui o escopo do Drive — as chamadas
 * ao Drive voltariam 403 ("permissão insuficiente"). O fork também não
 * está publicado no npm (404 nas duas grafias do nome) e instalar direto
 * do GitHub foi descartado. O fluxo PKCE no navegador, usado na 1.0.18,
 * foi substituído pelo login nativo na 1.0.19: o esquema do pacote como
 * endereço de retorno era recusado pelo Google com "Erro 400:
 * invalid_request" (testado em 10/12/2026).
 *
 * Tokens: o token de acesso fica SÓ em memória (variável deste módulo).
 * Ao fechar o app ele some — mas ao abrir o app de novo, o Órbita tenta
 * reconectar sozinho (tryRestoreDriveSession, 1.0.21), sem abrir o seletor
 * de contas: se a conta guardada ainda estiver autorizada, a sessão volta
 * e a tela de Backup já abre conectada. No aparelho só ficam guardados o
 * e-mail da conta e a data do último backup (localStorage "orbita-drive-v1")
 * — nunca nenhum token.
 */
import { Capacitor } from '@capacitor/core'

import { OrbitaGoogleAuth } from 'orbita-google-auth'

/** Escopos do token: identidade da conta + a pasta oculta do app. O
 * plugin nativo pede os mesmos escopos no Android (ver
 * plugins/orbita-google-auth/android/.../OrbitaGoogleAuthPlugin.java). */
export const DRIVE_SCOPES = [
  'openid',
  'email',
  'profile',
  'https://www.googleapis.com/auth/drive.appdata',
]

/** Nome do arquivo de backup na nuvem: o mesmo do backup local. */
export function cloudBackupFileName(d = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0')
  return `orbita-backup-${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}.json`
}

/** O login nativo não precisa de Client ID no código: o Play Services
 * confere o app pelo pacote + assinatura. Configuração já feita no Google
 * Cloud (projeto "Orbita", em produção). */
export function isDriveConfigured(): boolean {
  return true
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
// Sessão: token SÓ em memória. Ao fechar o app, some.
// ---------------------------------------------------------------------------
let accessToken: string | null = null
let signedInEmail: string | null = null

export function isDriveSignedIn(): boolean {
  return accessToken !== null && signedInEmail !== null
}

export function getDriveEmail(): string | null {
  return signedInEmail
}

// ---------------------------------------------------------------------------
// Login nativo com Google (seletor de contas do sistema)
// ---------------------------------------------------------------------------
/** Abre o seletor de contas do sistema e devolve o e-mail da conta
 * conectada. Fechar o seletor sem escolher é cancelamento, não erro. Só
 * funciona no aplicativo instalado no celular. */
export async function signInDrive(): Promise<string> {
  if (!Capacitor.isNativePlatform()) {
    throw new Error('O backup na nuvem funciona no aplicativo instalado no celular. Na web, use o backup JSON local.')
  }
  let result: { email: string; accessToken: string }
  try {
    result = await OrbitaGoogleAuth.signIn()
  } catch (e) {
    throw new Error(e instanceof Error && e.message
      ? e.message
      : 'Não foi possível concluir o login com o Google. Tente de novo.')
  }
  accessToken = result.accessToken
  signedInEmail = result.email
  return result.email
}

/**
 * Reconexão silenciosa (1.0.21): tenta restaurar a sessão do Drive sem
 * abrir o seletor de contas. Usa o e-mail guardado no aparelho e pede um
 * token válido ao Play Services (o plugin usa a última conta conectada,
 * com o escopo do Drive). Devolve true quando reconectou (token em
 * memória + e-mail restaurado) e false quando não há sessão para
 * restaurar — nesse caso NÃO abre o seletor; o usuário conecta com um
 * toque em "Conectar conta Google". Só pode abrir a tela de consentimento
 * do Google se ele nunca tiver autorizado o escopo do Drive, o que não
 * acontece após um login com sucesso.
 */
export async function tryRestoreDriveSession(): Promise<boolean> {
  if (!Capacitor.isNativePlatform()) return false
  if (isDriveSignedIn()) return true
  const storedEmail = loadDriveMeta().email
  if (!storedEmail) return false
  try {
    const fresh = await OrbitaGoogleAuth.getAccessToken()
    accessToken = fresh.accessToken
    signedInEmail = storedEmail
    return true
  } catch {
    accessToken = null
    signedInEmail = null
    return false
  }
}

/** Desconecta a conta Google e limpa o token da memória. */
export async function signOutDrive(): Promise<void> {
  try {
    await OrbitaGoogleAuth.signOut()
  } catch {
    // Mesmo se a saída nativa falhar, a sessão local é limpa.
  }
  accessToken = null
  signedInEmail = null
}

// ---------------------------------------------------------------------------
// Chamadas ao Drive (com renovação do token quando expira)
// ---------------------------------------------------------------------------
async function getAccessToken(): Promise<string> {
  if (accessToken) return accessToken
  // Sem token em memória (expirou ou foi rejeitado): o plugin nativo busca
  // um token válido no Play Services, renovando quando preciso.
  try {
    const fresh = await OrbitaGoogleAuth.getAccessToken()
    accessToken = fresh.accessToken
    return accessToken
  } catch (e) {
    accessToken = null
    signedInEmail = null
    throw new Error(e instanceof Error && e.message
      ? e.message
      : 'Sua sessão com o Google expirou. Conecte a conta de novo.')
  }
}

function driveErrorMessage(status: number): string {
  if (status === 401) return 'Sua sessão com o Google expirou. Conecte a conta de novo.'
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
    // Token rejeitado no meio do uso: descarta e busca um token novo no
    // plugin nativo, uma vez, e tenta de novo.
    accessToken = null
    await getAccessToken()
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
    // O upload de mídia do Drive só devolve modifiedTime quando pedido
    // em fields — sem isso, modifiedTime vinha undefined e a tela
    // mostrava "Invalid Date" (10/12/2026).
    const res = await driveFetch(`/upload/drive/v3/files/${existing.id}?uploadType=media&fields=modifiedTime`, {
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
  const uploadedRes = await driveFetch(`/upload/drive/v3/files/${created.id}?uploadType=media&fields=modifiedTime`, {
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
