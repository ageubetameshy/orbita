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
import { validateBackupData } from './ponto'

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
 *
 * m18: o plugin devolve o e-mail junto com o token — ele é conferido com
 * o e-mail guardado. Se a última conta do aparelho for outra, a sessão
 * NÃO é restaurada com o e-mail antigo (o backup iria para o Drive
 * errado com o e-mail antigo exibido).
 */
export async function tryRestoreDriveSession(): Promise<boolean> {
  if (!Capacitor.isNativePlatform()) return false
  if (isDriveSignedIn()) return true
  const storedEmail = loadDriveMeta().email
  if (!storedEmail) return false
  try {
    const fresh = await OrbitaGoogleAuth.getAccessToken()
    if (!fresh.email || fresh.email !== storedEmail) {
      accessToken = null
      signedInEmail = null
      return false
    }
    accessToken = fresh.accessToken
    signedInEmail = fresh.email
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
    // m18: se a conta que devolveu o token não é a da sessão, a sessão
    // não vale — a conta do aparelho mudou.
    if (signedInEmail && (!fresh.email || fresh.email !== signedInEmail)) {
      accessToken = null
      signedInEmail = null
      throw new Error('A conta Google do aparelho mudou. Conecte a conta de novo.')
    }
    accessToken = fresh.accessToken
    if (fresh.email) signedInEmail = fresh.email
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
// Bloqueio único de upload (m19): um só upload ao Drive por vez — manual,
// automático e menu. Dois uploads ao mesmo arquivo invalidavam o token um
// do outro (o plugin usa forceFresh) e davam 401 depois do único retry.
// ---------------------------------------------------------------------------
let driveUploadRunning = false

/** true quando já há um upload ao Drive em andamento. */
export function isDriveUploadRunning(): boolean {
  return driveUploadRunning
}

/** Executa fn com o bloqueio de upload do Drive. Devolve { ok: false }
 * quando já há um upload em andamento — quem chamou mostra "já há um
 * backup em andamento" em vez de subir junto e falhar com 401. */
export async function tryDriveUpload<T>(fn: () => Promise<T>): Promise<{ ok: true; value: T } | { ok: false }> {
  if (driveUploadRunning) return { ok: false }
  driveUploadRunning = true
  try {
    const value = await fn()
    return { ok: true, value }
  } finally {
    driveUploadRunning = false
  }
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
  const all: CloudBackupFile[] = []
  let pageToken: string | undefined
  // m17: pageSize 10 podia esconder o arquivo de hoje e gerar duplicata
  // em vez de atualizar. Pagina até 100 por vez (limite prático: 500).
  do {
    let url = `/drive/v3/files?q=${encodeURIComponent(q)}&spaces=appDataFolder&fields=${encodeURIComponent('nextPageToken,files(id,name,modifiedTime)')}&orderBy=modifiedTime desc&pageSize=100`
    if (pageToken) url += `&pageToken=${encodeURIComponent(pageToken)}`
    const res = await driveFetch(url, { method: 'GET' })
    const data = (await res.json()) as { files?: CloudBackupFile[]; nextPageToken?: string }
    all.push(...(data.files ?? []))
    pageToken = data.nextPageToken
  } while (pageToken && all.length < 500)
  return all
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
  try {
    const uploadedRes = await driveFetch(`/upload/drive/v3/files/${created.id}?uploadType=media&fields=modifiedTime`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: text,
    })
    const uploaded = (await uploadedRes.json()) as { modifiedTime: string }
    return { fileName, modifiedTime: uploaded.modifiedTime }
  } catch (e) {
    // m17: o POST de metadados e o PATCH de mídia são separados — se o
    // PATCH falhar, o arquivo fica vazio no Drive e vira o "mais recente"
    // na próxima restauração. Apaga o órfão antes de devolver o erro.
    try {
      await driveFetch(`/drive/v3/files/${created.id}`, { method: 'DELETE' })
    } catch { /* a limpeza é o melhor esforço; o erro original vale */ }
    throw e
  }
}

/** Baixa o backup mais recente da appDataFolder. Null quando não há nenhum.
 * m17: percorre a lista (do mais recente ao mais antigo) até achar um
 * texto JSON válido — um arquivo vazio ou corrompido não bloqueia a
 * restauração quando há um backup bom anterior. */
export async function downloadLatestBackupFromDrive(): Promise<{ fileName: string; modifiedTime: string; text: string } | null> {
  const files = await listCloudBackups()
  for (const file of files) {
    const res = await driveFetch(`/drive/v3/files/${file.id}?alt=media`, { method: 'GET' })
    const text = await res.text()
    try {
      if (validateBackupData(JSON.parse(text))) {
        return { fileName: file.name, modifiedTime: file.modifiedTime, text }
      }
    } catch { /* texto inválido: tenta o próximo arquivo */ }
  }
  return null
}
