import { useEffect, useMemo, useRef, useState } from 'react'
import * as XLSX from 'xlsx'
import { Capacitor } from '@capacitor/core'
import type { PluginListenerHandle } from '@capacitor/core'
import { App as CapacitorApp } from '@capacitor/app'
import { Directory, Encoding, Filesystem } from '@capacitor/filesystem'
import { Share } from '@capacitor/share'
import { Geolocation } from '@capacitor/geolocation'
import {
  cloudBackupFileName, downloadLatestBackupFromDrive, getDriveEmail,
  isDriveSignedIn, loadDriveMeta, saveDriveMeta, signInDrive, signOutDrive,
  tryDriveUpload, tryRestoreDriveSession, uploadBackupToDrive,
} from './drive'
import {
  addDays, bankStartDate, calcDayForDate, countedDay, countsForBalance, dateKey, DEFAULT_SETTINGS, defaultLoadForScale, defaultSpanForScale, diffDays, dotColor,
  expectedMinutes, fmtHHMM, fmtLongDate, fmtMinutes, fmtShortDate, isBeforeCountStart, isFolga, MARK_LABEL,
  minOvertimeOf, nextPunchType, normalizeSettings, pad, parseDateKey, PUNCH_LABEL, rtlMinutes, sanitizeStore, sumRange, toDigits, toMinutes,
  uid, validateBackupData, WEEKDAYS, WEEKDAYS_SHORT,
} from './ponto'
import type { DayMark, MarkKind, Punch, PunchType, Scale, Settings } from './ponto'

const LS_KEY = 'punch-in-v1'

// ---------------------------------------------------------------------------
// Botão voltar do Android (sistema). O Capacitor só entrega o evento para
// UM ouvinte (App.addListener('backButton')), e registrar esse ouvinte
// desliga o comportamento padrão (sair do app). Por isso há uma pilha de
// manipuladores: cada tela/popup que pode fechar com o botão voltar
// (formulário, visualizador de foto, painel de Ajustes, diálogo de sair
// sem salvar...) registra o seu aqui e devolve true quando tratou o
// toque; o App percorre a pilha do topo (mais recente) para a base e,
// se ninguém tratou, aplica a volta padrão dele (voltar de aba/tela ou
// sair do app quando já está em Hoje sem nada aberto).
// ---------------------------------------------------------------------------
type AndroidBackHandler = () => boolean
const androidBackHandlers: AndroidBackHandler[] = []
function registerAndroidBackHandler(h: AndroidBackHandler): () => void {
  androidBackHandlers.push(h)
  return () => {
    const i = androidBackHandlers.indexOf(h)
    if (i >= 0) androidBackHandlers.splice(i, 1)
  }
}

interface Store {
  settings: Settings
  punches: Punch[]
  marks: DayMark[]
  /** Dias marcados "Trabalhei direto sem intervalo" (1.0.31): datas
   * AAAA-MM-DD. Vai para o backup JSON; backup antigo sem o campo vale
   * lista vazia (validateBackupData/sanitizeStore). */
  directBreakDays: string[]
}

function loadStore(): Store {
  try {
    const raw = localStorage.getItem(LS_KEY)
    // C2: o store guardado é validado e o inválido é descartado — um
    // registro corrompido nunca mais trava a abertura do app.
    if (raw) return sanitizeStore(JSON.parse(raw))
  } catch { /* ignora backup corrompido e começa zerado */ }
  return { settings: { ...DEFAULT_SETTINGS }, punches: [], marks: [], directBreakDays: [] }
}

function saveStore(s: Store) {
  localStorage.setItem(LS_KEY, JSON.stringify(s))
}

// ---------------------------------------------------------------------------
// Lembrete de backup 3x por semana (1.0.21): quando o Drive não está
// conectado e o automático está desligado, o app mostra um popup na tela
// Hoje pedindo para fazer backup. Controle guardado no aparelho: semana
// (segunda a domingo), quantas vezes já mostrou e em que dia mostrou.
// Conectar ao Drive ou salvar um backup zera o contador.
// ---------------------------------------------------------------------------
const REMINDER_KEY = 'orbita-backup-reminder-v1'

// Aviso único da carga 12x36 (1.0.24): com carga 12:00 e intervalo de 60 min,
// o máximo trabalhado é 11:00 e todo plantão fica -1:00. Guardado no aparelho:
// aparece uma só vez e some ao ajustar a carga ou dispensar.
const CARGA_NOTICE_KEY = 'orbita-carga-11-aviso-v1'

interface BackupReminderState { weekKey: string; count: number; lastShownDate: string | null }

/** Chave da semana (AAAA-MM-DD da segunda-feira da semana atual). */
function mondayKey(d = new Date()): string {
  const dow = (d.getDay() + 6) % 7 // segunda = 0
  const monday = new Date(d.getFullYear(), d.getMonth(), d.getDate() - dow)
  return dateKey(monday)
}

function loadBackupReminder(): BackupReminderState {
  try {
    const raw = localStorage.getItem(REMINDER_KEY)
    if (raw) {
      const p = JSON.parse(raw) as BackupReminderState
      if (p.weekKey === mondayKey()) return { weekKey: p.weekKey, count: p.count || 0, lastShownDate: p.lastShownDate ?? null }
    }
  } catch { /* começa zerado */ }
  return { weekKey: mondayKey(), count: 0, lastShownDate: null }
}

function saveBackupReminder(s: BackupReminderState) {
  localStorage.setItem(REMINDER_KEY, JSON.stringify(s))
}

function resetBackupReminder() {
  saveBackupReminder({ weekKey: mondayKey(), count: 0, lastShownDate: null })
}

function download(filename: string, content: string, mime = 'application/json') {
  const blob = new Blob([content], { type: mime })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  a.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

/** Erro de cancelamento: o usuário fechou o seletor / o compartilhar sem
 * escolher nada. Cancelar NÃO é falha de exportação — quem o lança é
 * tratado à parte e mostra "Exportação cancelada", nunca o erro genérico. */
export class ExportCancelledError extends Error {
  constructor() { super('exportação cancelada pelo usuário'); this.name = 'ExportCancelled' }
}

/** Verdadeiro quando o erro é cancelamento do usuário: AbortError dos
 * seletores de arquivo/pasta, "User cancelled"/"Share canceled" do
 * Capacitor, ou o ExportCancelledError acima. */
export function isExportCancelled(e: unknown): boolean {
  if (!e || typeof e !== 'object') return false
  const name = (e as { name?: unknown }).name
  const message = (e as { message?: unknown }).message
  if (name === 'AbortError' || name === 'ExportCancelled') return true
  return typeof message === 'string' && /cancel/i.test(message)
}

/** Salva o texto do backup (JSON já montado e validado) no melhor caminho
 * disponível, nesta ordem:
 * 1) App nativo (Capacitor/Android): grava em
 *    Documentos/Backup_Orbita/<arquivo> com @capacitor/filesystem e abre o
 *    compartilhar com @capacitor/share — o único caminho confiável no
 *    Android, porque o WebView não tem seletor de pasta nem download por
 *    âncora (o clique num <a> com blob: não dispara download nenhum, e o
 *    código não tinha como saber: parecia "nada acontecer" ou caía no
 *    catch genérico). Se o usuário fechar o compartilhar, o arquivo já
 *    está salvo — não é erro.
 * 2) Navegador com File System Access: seletor de pasta (cria a subpasta
 *    Backup_Orbita) ou seletor de salvar arquivo. Cancelar o seletor lança
 *    ExportCancelledError; outro erro (ex.: API presente mas bloqueada no
 *    WebView) tenta o próximo caminho, em vez de falhar direto.
 * 3) Download comum por âncora (reserva, só na web). */
export async function saveBackupText(
  fileName: string,
  text: string,
  // Dependências injetáveis só para teste em Node (o proxy do Capacitor não
  // deixa interceptar os métodos do plugin depois de importado): no app,
  // o padrão usa os plugins reais.
  deps: { isNative: () => boolean; filesystem: typeof Filesystem; share: typeof Share } = {
    isNative: () => Capacitor.isNativePlatform(),
    filesystem: Filesystem,
    share: Share,
  },
): Promise<{ mode: string; fileName: string }> {
  if (deps.isNative()) {
    const { filesystem, share } = deps
    try {
      await filesystem.mkdir({ path: 'Backup_Orbita', directory: Directory.Documents, recursive: true })
    } catch { /* a pasta já existe */ }
    const path = `Backup_Orbita/${fileName}`
    await filesystem.writeFile({ path, data: text, directory: Directory.Documents, encoding: Encoding.UTF8 })
    const { uri } = await filesystem.getUri({ path, directory: Directory.Documents })
    try {
      await share.share({ title: 'Backup Órbita', text: `Backup do Órbita — ${fileName}`, url: uri, dialogTitle: 'Salvar ou enviar o backup' })
    } catch (e) {
      if (!isExportCancelled(e)) throw e
      // Fechou o compartilhar: o arquivo já está salvo em Documentos/Backup_Orbita.
    }
    return { mode: 'compartilhar', fileName }
  }
  const w = window as unknown as {
    showDirectoryPicker?: () => Promise<{ getDirectoryHandle: (name: string, opts?: { create?: boolean }) => Promise<{ getFileHandle: (name: string, opts?: { create?: boolean }) => Promise<{ createWritable: () => Promise<{ write: (data: string) => Promise<void>; close: () => Promise<void> }> }> }> }>
    showSaveFilePicker?: (opts?: { suggestedName?: string; types?: { description?: string; accept?: Record<string, string[]> }[] }) => Promise<{ createWritable: () => Promise<{ write: (data: string) => Promise<void>; close: () => Promise<void> }> }>
  }
  if (typeof w.showDirectoryPicker === 'function') {
    try {
      const dir = await w.showDirectoryPicker()
      const sub = await dir.getDirectoryHandle('Backup_Orbita', { create: true })
      const fh = await sub.getFileHandle(fileName, { create: true })
      const wr = await fh.createWritable()
      await wr.write(text)
      await wr.close()
      return { mode: 'pasta', fileName }
    } catch (e) {
      if (isExportCancelled(e)) throw new ExportCancelledError()
      // API presente mas bloqueada/erro: tenta o próximo caminho.
    }
  }
  if (typeof w.showSaveFilePicker === 'function') {
    try {
      const fh = await w.showSaveFilePicker({
        suggestedName: fileName,
        types: [{ description: 'Backup JSON do Órbita', accept: { 'application/json': ['.json'] } }],
      })
      const wr = await fh.createWritable()
      await wr.write(text)
      await wr.close()
      return { mode: 'arquivo', fileName }
    } catch (e) {
      if (isExportCancelled(e)) throw new ExportCancelledError()
    }
  }
  download(fileName, text)
  return { mode: 'download', fileName }
}

function downloadDataUrl(dataUrl: string, filename: string) {
  const a = document.createElement('a')
  a.href = dataUrl
  a.download = filename
  a.click()
}

function fileToDataUrl(file: File): Promise<string> {
  return new Promise((res, rej) => {
    const r = new FileReader()
    r.onload = () => res(String(r.result))
    r.onerror = rej
    r.readAsDataURL(file)
  })
}

/** Reduz a foto para JPEG (máx. 1280 px, qualidade 0,85) em base64, igual à
 * plataforma — assim a foto não estoura o tamanho do backup JSON. Se a
 * conversão falhar, guarda o arquivo original como data URL. */
async function downscalePhoto(file: File): Promise<string> {
  try {
    const raw = await fileToDataUrl(file)
    const img = await new Promise<HTMLImageElement>((res, rej) => {
      const im = new Image()
      im.onload = () => res(im)
      im.onerror = rej
      im.src = raw
    })
    const max = 1280
    const scale = Math.min(1, max / Math.max(img.width, img.height))
    const canvas = document.createElement('canvas')
    canvas.width = Math.max(1, Math.round(img.width * scale))
    canvas.height = Math.max(1, Math.round(img.height * scale))
    const ctx = canvas.getContext('2d')
    if (!ctx) return raw
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height)
    return canvas.toDataURL('image/jpeg', 0.85)
  } catch {
    return fileToDataUrl(file)
  }
}

/** Lê uma foto guardada como URL (blob:, http:...) e devolve base64 para o
 * backup JSON. O fetch pode ser bloqueado no ambiente do app (WebView) — por
 * isso há fallback: carrega a própria imagem exibida e converte via canvas.
 * Se tudo falhar, devolve o valor original: uma foto nunca pode derrubar a
 * exportação inteira com "Não foi possível exportar o backup JSON". */
export async function photoToExportDataUrl(photo: string): Promise<string> {
  if (!photo || photo.startsWith('data:')) return photo
  try {
    const res = await fetch(photo)
    if (!res.ok) throw new Error('fetch da foto falhou')
    const blob = await res.blob()
    return await new Promise<string>((resolve, reject) => {
      const r = new FileReader()
      r.onload = () => resolve(String(r.result))
      r.onerror = reject
      r.readAsDataURL(blob)
    })
  } catch { /* fallback via canvas abaixo */ }
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const im = new Image()
      im.onload = () => resolve(im)
      im.onerror = reject
      im.src = photo
    })
    const max = 1280
    const scale = Math.min(1, max / Math.max(img.width, img.height))
    const canvas = document.createElement('canvas')
    canvas.width = Math.max(1, Math.round(img.width * scale))
    canvas.height = Math.max(1, Math.round(img.height * scale))
    const ctx = canvas.getContext('2d')
    if (!ctx) return photo
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height)
    return canvas.toDataURL('image/jpeg', 0.85)
  } catch {
    return photo
  }
}

/** Nome do arquivo de backup de hoje: orbita-backup-AAAA-MM-DD.json */
function backupFileName(d = new Date()): string {
  return `orbita-backup-${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}.json`
}

/** "Qua, 9 de Dezembro" — como aparece no topo da tela Hoje da plataforma. */
function fmtDayNav(d: Date): string {
  const wd = d.toLocaleDateString('pt-BR', { weekday: 'short' }).replace('.', '')
  const wdCap = wd.charAt(0).toUpperCase() + wd.slice(1)
  const month = d.toLocaleDateString('pt-BR', { month: 'long' })
  const monthCap = month.charAt(0).toUpperCase() + month.slice(1)
  return `${wdCap}, ${d.getDate()} de ${monthCap}`
}

/** Ícone de digital (como o do botão "Bater ponto" da plataforma). */
function FingerprintIcon({ size = 22 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
      <path d="M12 11a3 3 0 0 1 3 3c0 2.5-.5 5-1.5 7" />
      <path d="M12 11a3 3 0 0 0-3 3c0 1.5.2 3 .6 4.5" />
      <path d="M5.5 9.5A8 8 0 0 1 12 6c1.8 0 3.5.6 4.8 1.6" />
      <path d="M8 5.5A11 11 0 0 1 12 3c2.4 0 4.7.8 6.5 2.1" />
      <path d="M4 12.5c.3 2.8 1.2 5.4 2.6 7.5" />
      <path d="M17.5 8.5A8 8 0 0 1 20 14c0 2.5-.7 4.9-1.9 6.8" />
    </svg>
  )
}

/** Ícones de linha estilo Lucide (Clock, Download, Eraser, ChevronRight) — iguais aos da plataforma; nada de emoji. */
function ClockIcon({ size = 20 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="12" cy="12" r="10" />
      <polyline points="12 6 12 12 16 14" />
    </svg>
  )
}
/** Prédio/empresa (tela de boas-vindas, cartão "Sua empresa e sua escala"). */
function BuildingIcon({ size = 20 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="4" y="3" width="16" height="18" rx="1" />
      <path d="M9 21v-4h6v4" />
      <path d="M8 7h2M14 7h2M8 11h2M14 11h2" />
    </svg>
  )
}
/** Nuvem (tela de restauração, botão "Restaurar pelo Google Drive"). */
function CloudIcon({ size = 20 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M17.5 19a4.5 4.5 0 0 0 .4-8.98 6 6 0 0 0-11.7-1.62A4 4 0 0 0 7 16.5" />
      <path d="M12 12v6" />
      <path d="m8.5 14.5 3.5-3.5 3.5 3.5" />
    </svg>
  )
}
function DownloadIcon({ size = 20 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
      <polyline points="7 10 12 15 17 10" />
      <line x1="12" y1="15" x2="12" y2="3" />
    </svg>
  )
}
function EraserIcon({ size = 20 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="m7 21-4.3-4.3c-1-1-1-2.5 0-3.4l9.6-9.6c1-1 2.5-1 3.4 0l5.6 5.6c1 1 1 2.5 0 3.4L13 21" />
      <path d="M22 21H7" />
      <path d="m5 11 9 9" />
    </svg>
  )
}
function ChevronRightIcon({ size = 20 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <polyline points="9 18 15 12 9 6" />
    </svg>
  )
}
/** Mais ícones de linha estilo Lucide — nada de emoji na interface. */
function MenuIcon({ size = 22 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
      <line x1="4" x2="20" y1="6" y2="6" />
      <line x1="4" x2="20" y1="12" y2="12" />
      <line x1="4" x2="20" y1="18" y2="18" />
    </svg>
  )
}
function XIcon({ size = 20 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
      <path d="M18 6 6 18" />
      <path d="m6 6 12 12" />
    </svg>
  )
}
function ArrowLeftIcon({ size = 20 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="m12 19-7-7 7-7" />
      <path d="M19 12H5" />
    </svg>
  )
}
function CheckIcon({ size = 20 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M4 12.5l5 5L20 6.5" />
    </svg>
  )
}
function TrashIcon({ size = 20 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M3 6h18" />
      <path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6" />
      <path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2" />
    </svg>
  )
}
function MapPinIcon({ size = 16 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M20 10c0 6-8 12-8 12s-8-6-8-12a8 8 0 0 1 16 0Z" />
      <circle cx="12" cy="10" r="3" />
    </svg>
  )
}
function CameraIcon({ size = 20 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M14.5 4h-5L7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3l-2.5-3z" />
      <circle cx="12" cy="13" r="3" />
    </svg>
  )
}
function PencilIcon({ size = 20 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z" />
      <path d="m15 5 4 4" />
    </svg>
  )
}
function BedIcon({ size = 12 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M2 4v16" />
      <path d="M2 8h18a2 2 0 0 1 2 2v10" />
      <path d="M2 17h20" />
      <path d="M6 8v9" />
    </svg>
  )
}
function InfoIcon({ size = 20 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="12" cy="12" r="10" />
      <path d="M12 16v-4" />
      <path d="M12 8h.01" />
    </svg>
  )
}

/** Ícones de linha estilo Lucide para a barra de navegação inferior — nada de emoji. */
function CalendarIcon({ size = 22 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect width="18" height="18" x="3" y="4" rx="2" ry="2" />
      <line x1="16" x2="16" y1="2" y2="6" />
      <line x1="8" x2="8" y1="2" y2="6" />
      <line x1="3" x2="21" y1="10" y2="10" />
    </svg>
  )
}
function BarChartIcon({ size = 22 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <line x1="12" x2="12" y1="20" y2="10" />
      <line x1="18" x2="18" y1="20" y2="4" />
      <line x1="6" x2="6" y1="20" y2="16" />
    </svg>
  )
}
function SlidersHorizontalIcon({ size = 22 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <line x1="21" x2="14" y1="4" y2="4" />
      <line x1="10" x2="3" y1="4" y2="4" />
      <line x1="21" x2="12" y1="12" y2="12" />
      <line x1="8" x2="3" y1="12" y2="12" />
      <line x1="21" x2="16" y1="20" y2="20" />
      <line x1="12" x2="3" y1="20" y2="20" />
      <line x1="14" x2="14" y1="2" y2="6" />
      <line x1="8" x2="8" y1="10" y2="14" />
      <line x1="16" x2="16" y1="18" y2="22" />
    </svg>
  )
}

/** Campo de hora com digitação da direita para a esquerda (1 -> 0:01, 1200 -> 12:00).
 * Guarda os dígitos digitados num buffer próprio (1.0.25). Antes, o campo lia
 * o texto já formatado da tela a cada tecla — e a formatação transforma
 * minutos em horas (80 min viram "01:20"), o que corrompia os dígitos na
 * tecla seguinte. Por isso digitar 800 virava 12:00, 848 virava 12:48 e
 * 720 virava 11:20; só 1200 (o exemplo do texto de ajuda) funcionava. */
function RtlTimeField({ label, value, onChange, hint, max = 1440 }: { label: string; value: number; onChange: (min: number) => void; hint?: string; max?: number }) {
  const [digits, setDigits] = useState(() => toDigits(value))
  const shown = fmtHHMM(rtlMinutes(digits))
  function apply(next: string) {
    let d = next.replace(/\D/g, '').slice(-4)
    // m25: sem carry silencioso — o valor nunca passa do máximo (carga
    // 24:00): digitar além disso trava no máximo em vez de virar 100:39
    // e depois 0:39 ao recarregar.
    if (rtlMinutes(d) > max) d = toDigits(max)
    setDigits(d)
    onChange(rtlMinutes(d))
  }
  function diffCount(a: string, b: string): number {
    let n = 0
    for (let i = 0; i < Math.max(a.length, b.length); i++) if (a[i] !== b[i]) n++
    return n
  }
  return (
    <div className="field">
      <label>{label}</label>
      <input
        inputMode="numeric"
        value={shown}
        onChange={(e) => {
          const raw = e.target.value.replace(/\D/g, '')
          const prev = shown.replace(/\D/g, '')
          if (!raw) { apply(''); return }
          // M16: colagem ou substituição por seleção — aplica o valor
          // inteiro em vez do ramo de dígito único (colar 0848 sobre
          // 12:00 selecionado virava 20:00).
          const inputType = (e.nativeEvent as InputEvent).inputType
          if (inputType === 'insertFromPaste' || inputType === 'insertReplacementText') { apply(raw); return }
          if (raw.length > prev.length + 1) { apply(raw); return } // colou um valor
          if (raw.length > prev.length) {
            // Tecla digitada: descobre qual dígito entrou e soma ao buffer.
            let added = raw.slice(-1)
            if (!raw.startsWith(prev)) {
              for (let i = 0; i < raw.length && i < prev.length; i++) {
                if (raw[i] !== prev[i]) { added = raw[i]; break }
              }
            }
            apply((digits + added).slice(-4))
            return
          }
          if (raw.length < prev.length) {
            if (prev.startsWith(raw)) {
              // Apagou do fim (m8): com o buffer cheio (4 dígitos) e um
              // só backspace, tira o dígito das horas (8:48 → 0:48); com
              // menos dígitos, tira o último dígito normalmente. Quando
              // as horas já são 00, apaga do fim para não ficar parado.
              const n = prev.length - raw.length
              if (n === 1 && digits.length === 4 && digits.slice(0, 2) !== '00') {
                apply(digits.slice(2))
              } else {
                apply(n >= digits.length ? '' : digits.slice(0, -n))
              }
            } else {
              apply(raw) // selecionou tudo e digitou por cima
            }
            return
          }
          // Mesmo tamanho: se mais de um dígito mudou, foi colagem ou
          // substituição por seleção — aplica o valor inteiro (M16).
          // Um dígito só: trata como tecla nova.
          if (diffCount(raw, prev) > 1) { apply(raw); return }
          let added = raw.slice(-1)
          for (let i = 0; i < raw.length; i++) {
            if (raw[i] !== prev[i]) { added = raw[i]; break }
          }
          apply((digits + added).slice(-4))
        }}
        placeholder="0:00"
      />
      {hint && <div className="muted small">{hint}</div>}
      <div className="muted small">Digite só os números: eles entram do fim para o começo (ex.: 1200 vira 12:00).</div>
    </div>
  )
}

function Menu({ label, items }: { label: string; items: { label: string; onClick: () => void; danger?: boolean }[] }) {
  const [open, setOpen] = useState(false)
  return (
    <div className="menu">
      <button className="iconbtn" aria-label={label} onClick={() => setOpen((o) => !o)}>⋯</button>
      {open && (
        <>
          {/* m23: tocar fora fecha o menu (antes só o próprio botão fechava). */}
          <div className="menubackdrop" onClick={() => setOpen(false)} />
          <div className="pop">
            {items.map((it) => (
              <button key={it.label} style={it.danger ? { color: 'var(--red)' } : undefined} onClick={() => { setOpen(false); it.onClick() }}>
                {it.label}
              </button>
            ))}
          </div>
        </>
      )}
    </div>
  )
}

/** Barra superior: só o menu hambúrguer à esquerda (ícone de linha) e o título.
 * O segundo botão ⋯ da direita foi removido: ele duplicava o menu e, nas telas
 * internas, aparecia um segundo ⋯ cortado por baixo do cabeçalho. */
/** Barra superior: à esquerda, o tile escuro arredondado aprovado (marca
 * branca sobre gradiente azul-marinho) + "Órbita"; à direita, o menu
 * hambúrguer com o dropdown (Fazer backup / Ajustes / Sobre o Órbita),
 * abrindo alinhado à direita. "Configurar carga horária" saiu do menu
 * (1.0.21): já existe em Ajustes. "Fazer backup" entrou no menu (1.0.22):
 * faz o backup no Drive na hora; sem conta, abre a tela de Backup. */
function TopBar({ onAbout, onAjustes, onBackup, status }: { onAbout: () => void; onAjustes: () => void; onBackup: () => void; status?: React.ReactNode }) {
  const [open, setOpen] = useState(false)
  return (
    <div className="topbar">
      <div className="brand">
        <img className="brandtile" src="./icone-escuro-arredondado.svg" alt="Logotipo Órbita" />
        <span className="brandname"><b>Órbita</b><small>controle de ponto</small></span>
      </div>
      {status}
      <div className="menu">
        <button className="iconbtn menubtn" aria-label="Menu" onClick={() => setOpen((o) => !o)}><MenuIcon size={22} /></button>
        {open && (
          <>
            {/* m23: tocar fora fecha o menu (antes só o próprio botão fechava). */}
            <div className="menubackdrop" onClick={() => setOpen(false)} />
            <div className="pop">
              <button onClick={() => { setOpen(false); onBackup() }}><DownloadIcon size={18} />Fazer backup</button>
              <button onClick={() => { setOpen(false); onAjustes() }}><SlidersHorizontalIcon size={18} />Ajustes</button>
              <button onClick={() => { setOpen(false); onAbout() }}>Sobre o Órbita</button>
            </div>
          </>
        )}
      </div>
    </div>
  )
}

/** Visualizador de foto em tela cheia, com Baixar e Remover imagem. */
function PhotoViewer({ photo, fileName, onClose, onRemove }: { photo: string; fileName: string; onClose: () => void; onRemove: () => void }) {
  const [confirmRemove, setConfirmRemove] = useState(false)
  return (
    <div className="photoviewer" role="dialog" aria-label="Visualização da foto">
      <button className="iconbtn pvclose" aria-label="Fechar" onClick={onClose}><XIcon size={20} /></button>
      <img src={photo} alt="Foto do ponto" />
      <div className="pvbuttons">
        <button className="btn" onClick={() => downloadDataUrl(photo, fileName)}><DownloadIcon size={18} /> Baixar</button>
        <button className="btn danger" onClick={() => {
          if (confirmRemove) { onRemove(); onClose() }
          else setConfirmRemove(true)
        }}>
          {confirmRemove ? 'Toque de novo para remover' : <><TrashIcon size={18} /> Remover imagem</>}
        </button>
        <button className="btn" onClick={onClose}>Fechar</button>
      </div>
    </div>
  )
}

/** Popup "Anexar foto": dois botões — Galeria e Câmera — igual à plataforma.
 * Galeria abre o seletor de arquivos; Câmera abre a câmera do aparelho
 * (capture="environment"). A foto escolhida já volta reduzida em JPEG base64. */
function PhotoSourceSheet({ onPick, onClose }: { onPick: (file: File) => void; onClose: () => void }) {
  const galleryRef = useRef<HTMLInputElement>(null)
  const cameraRef = useRef<HTMLInputElement>(null)
  const pick = (e: React.ChangeEvent<HTMLInputElement>) => {
    const f = e.target.files?.[0]
    e.target.value = ''
    if (f) onPick(f)
  }
  return (
    <div className="sheet" role="dialog" aria-label="Anexar foto" onClick={onClose}>
      <div className="sheetcard" onClick={(e) => e.stopPropagation()}>
        <div className="row between">
          <h3 style={{ margin: 0 }}>Anexar foto</h3>
          <button className="iconbtn" aria-label="Fechar" onClick={onClose}><XIcon size={20} /></button>
        </div>
        <p className="muted">Escolha de onde vem a foto do registro.</p>
        <button className="btn block" onClick={() => galleryRef.current?.click()}>
          Galeria<small>Foto que já está no aparelho</small>
        </button>
        <button className="btn block" onClick={() => cameraRef.current?.click()}>
          Câmera<small>Bater uma foto agora</small>
        </button>
        <input ref={galleryRef} type="file" accept="image/*" hidden onChange={pick} />
        <input ref={cameraRef} type="file" accept="image/*" capture="environment" hidden onChange={pick} />
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Sobre o Órbita + Política de Privacidade (LGPD)
// ---------------------------------------------------------------------------
const APP_VERSION = '1.0.31'

function SobreScreen({ onOpenPrivacy, onBack }: { onOpenPrivacy: () => void; onBack: () => void }) {
  return (
    <div className="app">
      <div className="topbar">
        <button className="iconbtn" aria-label="Voltar" onClick={onBack}><ArrowLeftIcon size={20} /></button>
        <h1>Sobre o Órbita</h1>
        <span style={{ width: 44 }} />
      </div>
      <div className="sobre">
        <img className="sobrelogo-img" src="./logo-orbita.svg" alt="Logotipo Órbita" />
        <h2>Órbita</h2>
        <p className="muted">Controle de ponto pessoal — batidas, saldo do dia, banco de horas, calendário e relatórios.</p>
        <p className="muted">Versão {APP_VERSION}</p>
        <p>Obrigado por utilizar o Órbita.</p>
        <h3>Entre em contato</h3>
        <a className="btn block" href="mailto:ageubeta@gmail.com">ageubeta@gmail.com</a>
        <button className="btn block" onClick={onOpenPrivacy}>
          Política de privacidade<small>Como o Órbita trata os seus dados, conforme a LGPD</small>
        </button>
        <p className="center muted">Desenvolvido por<br /><b style={{ color: '#0B5ED7' }}>Ageu Betameshy</b></p>
      </div>
    </div>
  )
}

/** Política de Privacidade do Órbita — texto completo, em português, conforme
 * a LGPD (Lei 13.709/2018). Base: pesquisa em
 * research_notes/politica-privacidade-orbita-20261209-2045/report.md e a
 * estrutura da política do Punch In. Última atualização: 10 de dezembro de 2026.
 * Não é parecer jurídico; as bases legais devem ser conferidas por advogado. */
function PoliticaPrivacidade({ onBack }: { onBack: () => void }) {
  return (
    <div className="app">
      <div className="topbar">
        <button className="iconbtn" aria-label="Voltar" onClick={onBack}><ArrowLeftIcon size={20} /></button>
        <h1>Política de privacidade</h1>
        <span style={{ width: 44 }} />
      </div>
      <div className="privacidade">
        <p className="muted">Órbita — controle de ponto. Última atualização: 10 de dezembro de 2026.</p>
        <h3>Resumo</h3>
        <p>O Órbita é um aplicativo de controle de ponto de uso pessoal. Ele não tem conta nem cadastro, não mostra anúncios, não vende dados e não compartilha os seus registros com terceiros. Quem manda nos seus dados é você: é você quem cria, edita, exporta e apaga os registros.</p>
        <h3>1. Quem é o responsável pelos dados</h3>
        <p>O Órbita é desenvolvido e mantido por Ageu Betameshy, responsável (controlador) pelo tratamento de dados descrito nesta política. Para falar sobre privacidade e sobre os seus dados, o canal é o e-mail ageubeta@gmail.com.</p>
        <h3>2. Quais dados o Órbita guarda</h3>
        <p><b>Registros de ponto:</b> data, hora e tipo de cada batida (entrada, intervalo, volta e saída) e as marcações de dia inteiro (falta, atestado, folga, férias e feriado).</p>
        <p><b>Tag e descrição:</b> textos que você mesmo escreve para organizar os registros.</p>
        <p><b>Foto (opcional):</b> a foto que você anexa a uma batida, escolhida da galeria ou tirada com a câmera.</p>
        <p><b>Localização (opcional):</b> o nome do local que você escreve e, se você tocar em “Obter localização”, as coordenadas do aparelho naquele momento.</p>
        <p><b>Configurações:</b> nome da empresa, cargo, escala, carga horária, horários previstos, tolerância e saldo inicial do banco de horas.</p>
        <p>O Órbita não pede nome, e-mail, CPF nem senha: não há cadastro. Tudo o que ele guarda é o que você registra ao usar o aplicativo.</p>
        <h3>3. Para que usamos cada dado e com qual base legal</h3>
        <p>As batidas, as marcações e as configurações servem para montar o seu controle de ponto: jornada, saldo do dia, banco de horas, calendário e relatórios. A tag e a descrição servem para organizar os registros do jeito que você escreveu. A foto serve só como comprovante visual da batida. A localização registra onde a batida foi feita, somente quando você pede.</p>
        <p>A base legal desse tratamento é o seu consentimento ao usar o aplicativo para essas finalidades e o legítimo interesse em oferecer a função que você pediu (art. 7º, I e IX, da Lei 13.709/2018 — a LGPD). Foto e localização são opcionais e dependem do seu consentimento a cada uso: o ponto funciona normalmente sem eles.</p>
        <h3>4. A foto não é biometria</h3>
        <p>A foto anexada a uma batida é só um comprovante visual. O Órbita não faz reconhecimento facial, não extrai pontos do rosto, não cria modelo biométrico e não usa a foto para identificar ninguém. A foto pode ser apagada sem apagar a batida.</p>
        <h3>5. Localização só no momento da batida</h3>
        <p>A localização só é lida quando você toca em “Obter localização”, no momento da batida. O Órbita não acompanha a sua localização em segundo plano nem de forma contínua, e a batida funciona sem ela.</p>
        <h3>6. Onde os dados ficam e por quanto tempo</h3>
        <p>Os seus registros ficam salvos somente no seu aparelho, dentro do Órbita. Não há servidor do desenvolvedor, conta, sincronização em nuvem própria nem envio dos registros para fora do aparelho. Eles ficam guardados enquanto você os mantiver no aplicativo, sem prazo de exclusão automática — é você quem decide quando apagar. A exclusão é definitiva quando você apaga a foto, apaga o registro ou usa Ajustes → Apagar registros. Se você desinstalar o aplicativo sem ter feito backup, os registros se perdem. Por isso, exporte o backup antes de apagar ou de trocar de aparelho.</p>
        <h3>7. Compartilhamento</h3>
        <p>O Órbita não compartilha os seus registros com ninguém, não vende dados, não usa os seus dados para publicidade e não envia dados para serviços de anúncios ou de análise. A única saída dos dados é a exportação que você mesmo faz (backup JSON ou relatório).</p>
        <h3>8. Backup e exportação</h3>
        <p>Você pode exportar um backup em JSON com tudo — configurações, batidas, marcações e fotos — e importá-lo depois para restaurar os dados. Os relatórios em Excel e CSV são só para abrir e conferir; não servem como backup. Guardar o arquivo do backup é responsabilidade sua. Se você guardar o backup numa nuvem (Google Drive, iCloud ou outra), ele passa a seguir a política de privacidade desse serviço.</p>
        <p><b>Backup no Google Drive (opcional):</b> se você tocar em “Salvar no Google Drive”, o Órbita pede para você entrar com a sua conta Google e envia uma cópia do backup em JSON para uma pasta reservada ao aplicativo no seu próprio Google Drive. Só você decide quando salvar ou restaurar; o desenvolvedor não tem acesso a esse backup. A conta Google usada e os dados guardados no Drive passam a seguir a política de privacidade do Google. Você pode desconectar a conta a qualquer momento no aplicativo; desconectar não apaga o backup que já está no seu Drive — para apagá-lo, exclua o arquivo no Google Drive.</p>
        <h3>9. Transferência internacional</h3>
        <p>O Órbita não envia os seus dados para outros países: não há servidor, nuvem própria, anúncios nem serviço de terceiros recebendo os registros. Se você guardar o seu backup numa nuvem com servidores fora do Brasil, essa transferência é uma escolha sua, feita por você.</p>
        <h3>10. Segurança</h3>
        <p>Os dados ficam protegidos pelo acesso ao seu aparelho e pelo ambiente do aplicativo. Para ajudar a protegê-los, use senha ou bloqueio de tela no aparelho e guarde os seus backups num lugar seguro. Sem backup, dados apagados ou perdidos junto com o aparelho podem se perder. Se você enviar um e-mail para o contato do Órbita, esse e-mail será tratado só para responder a você.</p>
        <h3>11. Os seus direitos</h3>
        <p>Conforme o art. 18 da LGPD, você pode confirmar se há tratamento dos seus dados, acessar os seus dados, corrigir dados incompletos ou inexatos, apagar dados, pedir a portabilidade dos dados, saber com quem os dados foram compartilhados (no Órbita, com ninguém) e revogar o seu consentimento. Como os dados ficam só no seu aparelho, esses direitos são exercidos diretamente no aplicativo: você vê, edita e apaga os registros nas telas do Órbita, a portabilidade é feita pelo backup JSON, e apagar tudo é feito em Ajustes → Apagar registros. Para dúvidas sobre privacidade e sobre os seus dados, escreva para ageubeta@gmail.com. Você também pode apresentar petição à Autoridade Nacional de Proteção de Dados (ANPD).</p>
        <h3>12. Crianças e adolescentes</h3>
        <p>O Órbita é destinado a adultos. Um adolescente (por exemplo, um jovem aprendiz) só deve usar o aplicativo com a autorização de um dos pais ou do responsável legal, e os dados dele ficam só no aparelho dele.</p>
        <h3>13. Dados sensíveis</h3>
        <p>O Órbita não pede dados de saúde, religião, opiniões políticas, filiação sindical nem biometria, e não trata dados sensíveis. Evite escrever dados sensíveis seus ou de outras pessoas nas tags e nas descrições — se escrever, eles ficam salvos só no seu aparelho, como o restante dos registros.</p>
        <h3>14. Alterações desta política</h3>
        <p>Esta política pode ser atualizada, e a versão válida é a que aparece nesta tela, com a data no topo. Se uma mudança afetar um tratamento feito com base no seu consentimento, vamos pedir a sua concordância novamente.</p>
        <h3>15. Contato</h3>
        <p>Dúvidas sobre privacidade e sobre os seus dados: ageubeta@gmail.com — Ageu Betameshy, desenvolvedor e responsável pelo Órbita.</p>
        <p className="muted">Definições: dado pessoal é qualquer informação de uma pessoa física identificada ou identificável; titular dos dados é a pessoa a quem os dados se referem (você); controlador é quem decide como os dados são tratados (Ageu Betameshy, desenvolvedor do Órbita).</p>
        <button className="btn" style={{ width: '100%', marginTop: 8 }} onClick={onBack}>Voltar para Sobre o Órbita</button>
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Tela de boas-vindas — só na primeira abertura (sem empresa configurada),
// antes do formulário "Sua empresa". Mesma estrutura da tela de abertura do
// Controle de Ponto (barra de 3 etapas, título, texto e 3 cartões), mas com
// a identidade do Órbita (azul #0B5ED7 em tudo, tile da marca).
// "Começar configuração" vai para "Sua empresa" com a 2ª etapa preenchida;
// editar a empresa em Ajustes abre o formulário direto, sem esta tela.
// ---------------------------------------------------------------------------
function WelcomeScreen({ onStart }: { onStart: () => void }) {
  return (
    <div className="app">
      <div className="topbar">
        <div className="brand">
          <img className="brandtile" src="./icone-escuro-arredondado.svg" alt="Logotipo Órbita" />
          <span className="brandname"><b>Órbita</b><small>controle de ponto</small></span>
        </div>
        <span style={{ width: 44 }} />
      </div>
      <div className="welcome">
        <div className="steps" aria-label="Etapa 1 de 3">
          <span className="step done" /><span className="step" /><span className="step" />
        </div>
        <div className="welcome-eyebrow"><ClockIcon size={18} /> CONTROLE DE PONTO</div>
        <h2>Vamos configurar seu ponto</h2>
        <p className="muted">Antes de começar, conte onde você trabalha e qual é a sua carga horária. É com isso que o app calcula suas horas, saldos e banco de horas.</p>
        <div className="welcomecards">
          <div className="welcomecard">
            <BuildingIcon size={22} />
            <div><b>Sua empresa e sua escala</b><span>Nome, cargo, escala manual, 5x2, 6x1 ou 12x36, com entrada prevista, intervalo, tolerância e saldo inicial do banco.</span></div>
          </div>
          <div className="welcomecard">
            <ClockIcon size={22} />
            <div><b>Batidas e saldo do dia</b><span>Registre entrada, intervalo, volta e saída e o app calcula as horas trabalhadas, o saldo do dia e o banco de horas.</span></div>
          </div>
          <div className="welcomecard">
            <PencilIcon size={22} />
            <div><b>Pode mudar depois</b><span>Tudo pode ser editado depois em Ajustes → Configurar carga horária.</span></div>
          </div>
        </div>
        <button className="punchbtn blue" onClick={onStart}>Começar configuração <ChevronRightIcon size={20} /></button>
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Tela "Sua empresa" — configuração inicial e edição (Ajustes -> Carga horária)
// ---------------------------------------------------------------------------
function EmpresaScreen({ settings, onSave, firstRun, onBack }: { settings: Settings; onSave: (s: Settings) => void; firstRun?: boolean; onBack?: () => void }) {
  const [s, setS] = useState<Settings>(() => normalizeSettings(settings))
  const [error, setError] = useState('')
  const [showLeaveConfirm, setShowLeaveConfirm] = useState(false)
  // Aviso "a carga não fecha" (1.0.24): guarda os dados validados até o
  // usuário escolher voltar e corrigir ou salvar mesmo assim.
  const [loadWarn, setLoadWarn] = useState<{ done: Settings; text: string } | null>(null)
  // Tela de revisão (só na primeira configuração): guarda os dados validados
  // até o usuário confirmar em "Concluir e começar a usar".
  const [review, setReview] = useState<Settings | null>(null)
  // Saldo anterior recolhido (novo layout): só quem já tinha saldo antes
  // do app toca em "Tenho saldo anterior?" — o valor continua guardado
  // no estado e é salvo do mesmo jeito, aberto ou recolhido.
  const [showInitialBalance, setShowInitialBalance] = useState(false)
  const set = <K extends keyof Settings>(k: K, v: Settings[K]) => setS((p) => ({ ...p, [k]: v }))
  // m13: guarda a carga de cada escala ao sair dela, para restaurar ao
  // voltar — trocar de escala não descarta mais a carga personalizada.
  // 1.0.30: na 12x36 guarda também o período (span) junto com a líquida.
  const lastLoadRef = useRef<Partial<Record<Scale, { workdayMinutes: number; workdaySpanMinutes?: number; customLoad: boolean }>>>({})
  // Troca de escala (1.0.25, corrigido 1.0.29): a carga passa a vir
  // preenchida com o padrão da nova escala (5x2 → 8:48, 6x1 → 7:20,
  // 12x36 → 11:00 líquidas, período 12:00, na data de hoje). Só restaura a carga guardada em
  // lastLoadRef quando ela era PERSONALIZADA; se era padrão, preenche
  // sempre o padrão vigente — senão um padrão antigo (ex.: 528 de antes
  // da EC 141) voltava no lugar do padrão de hoje. Na Manual a carga é
  // por dia da semana e fica como está. A carga pode ser editada depois;
  // ao digitar, ela vira personalizada (customLoad), exceto quando o
  // valor digitado é igual ao padrão vigente da escala (1.0.29).
  function changeScale(v: Scale) {
    if (v === s.scale) return
    lastLoadRef.current[s.scale] = { workdayMinutes: s.workdayMinutes, workdaySpanMinutes: s.workdaySpanMinutes, customLoad: !!s.customLoad }
    if (v === 'manual') { set('scale', v); return }
    const saved = lastLoadRef.current[v]
    if (saved?.customLoad) setS((p) => ({ ...p, scale: v, workdayMinutes: saved.workdayMinutes, workdaySpanMinutes: saved.workdaySpanMinutes, customLoad: true }))
    else setS((p) => ({ ...p, scale: v, workdayMinutes: defaultLoadForScale(v, new Date()), workdaySpanMinutes: v === '12x36' ? defaultSpanForScale(v) : undefined, customLoad: false }))
  }
  const week = [...s.weeklyMinutes]
  const setWeek = (i: number, min: number) => { week[i] = min; set('weeklyMinutes', week) }

  // Aviso "voltar sem salvar" só quando houve alteração não salva:
  // entrar e voltar sem alterar nada volta direto, sem a caixa.
  // m14: compara com a versão normalizada das configurações — antes, a
  // normalização da abertura (ex.: 528→504 na virada da EC 141) já
  // deixava "dirty" como true sem o usuário tocar em nada.
  const dirty = JSON.stringify(s) !== JSON.stringify(normalizeSettings(settings))
  function goBack() {
    if (dirty) setShowLeaveConfirm(true)
    else onBack?.()
  }

  // Botão voltar do Android: fecha o diálogo de sair sem salvar, volta da
  // revisão para o formulário, ou volta como a seta do app (edição em
  // Ajustes). Na primeira abertura, sem revisão aberta, devolve false para
  // o App voltar para a etapa anterior das boas-vindas.
  useEffect(() => registerAndroidBackHandler(() => {
    if (loadWarn) { setLoadWarn(null); return true }
    if (showLeaveConfirm) { setShowLeaveConfirm(false); return true }
    if (review) { setReview(null); return true }
    if (!firstRun) { goBack(); return true }
    return false
  }), [showLeaveConfirm, review, firstRun, dirty, loadWarn]) // eslint-disable-line react-hooks/exhaustive-deps

  function save() {
    if (!s.companyName.trim()) { setError('Informe o nome da empresa.'); return }
    // 6x1 e 12x36 precisam de um dia de referência para alternar trabalho/folga:
    // sem ele, todos os dias virariam dia de trabalho e a folga automática nunca apareceria.
    const anchor = (s.scale === '6x1' || s.scale === '12x36') && !s.anchorDate ? dateKey(new Date()) : s.anchorDate
    // m25: limites no salvamento (o campo RTL já limita na digitação) —
    // carga até 24:00, intervalo e tolerância nunca negativos.
    const done = {
      ...s,
      companyName: s.companyName.trim(),
      anchorDate: anchor,
      workdayMinutes: Math.min(1440, Math.max(0, s.workdayMinutes)),
      weeklyMinutes: s.weeklyMinutes.map((n) => Math.min(1440, Math.max(0, n))),
      breakMinutes: Math.max(0, s.breakMinutes),
      toleranceMinutes: Math.max(0, s.toleranceMinutes),
      // Limite mínimo de hora extra (1.0.27): chavinha + duração 0:00–2:00.
      minOvertimeEnabled: s.minOvertimeEnabled === true,
      minOvertimeMinutes: Math.min(120, Math.max(0, Math.round(s.minOvertimeMinutes ?? 0))),
    }
    // 1.0.30 (A1): na 12x36, a carga guardada é a LÍQUIDA e o período
    // fica separado. Sem personalização, a líquida é período − intervalo
    // (720 − 60 = 660); com carga personalizada, o período acompanha a
    // líquida + intervalo. Sem período guardado, ele é a líquida + intervalo.
    if (done.scale === '12x36') {
      if (done.workdaySpanMinutes == null) done.workdaySpanMinutes = done.workdayMinutes + done.breakMinutes
      done.workdaySpanMinutes = Math.min(1440, Math.max(0, done.workdaySpanMinutes))
      if (!done.customLoad) done.workdayMinutes = Math.max(0, done.workdaySpanMinutes - done.breakMinutes)
    }
    // Aviso quando a conta não fecha (1.0.24): o máximo trabalhado no dia
    // (saída − entrada − intervalo) tem de ser igual à carga — se não for,
    // todo dia de trabalho nasce com saldo (ex.: 06:00–18:00 com 1h de
    // intervalo e carga 12:00 dá no máximo 11:00, ou seja, -1:00 por dia).
    // Não bloqueia o salvamento: só avisa e deixa corrigir ou salvar assim mesmo.
    // M18: avisa também quando o máximo é negativo (intervalo maior que a
    // jornada, ou saída no dia seguinte — o formulário não tem essa opção).
    // m11: na Manual, o aviso é por dia (não só pela maior carga semanal).
    const maxWorked = toMinutes(done.expectedOut) - toMinutes(done.expectedIn) - done.breakMinutes
    const warnText = (cargaText: string) => maxWorked < 0
      ? `Com entrada ${done.expectedIn}, intervalo de ${done.breakMinutes} min e saída ${done.expectedOut}, a conta não fecha: o intervalo é maior que a jornada, ou a saída é no dia seguinte e o formulário não tem essa opção.`
      : `Com entrada ${done.expectedIn}, intervalo de ${done.breakMinutes} min e saída ${done.expectedOut}, o máximo trabalhado é ${fmtMinutes(maxWorked)}, mas ${cargaText}.`
    if (done.scale === 'manual') {
      const mismatches = ([1, 2, 3, 4, 5, 6, 0] as const)
        .map((dow) => ({ dow, carga: done.weeklyMinutes[dow] ?? 0 }))
        .filter((x) => x.carga > 0 && x.carga !== maxWorked)
      if (mismatches.length > 0) {
        const list = mismatches.map((x) => `${WEEKDAYS[x.dow]} ${fmtMinutes(x.carga)}`).join(' · ')
        setLoadWarn({ done, text: warnText(`a carga difere nisso: ${list} — nesses dias o saldo nasce diferente de zero`) })
        return
      }
    } else if (done.workdayMinutes > 0 && maxWorked !== done.workdayMinutes) {
      setLoadWarn({ done, text: warnText(`a carga é ${fmtMinutes(done.workdayMinutes)} — todo dia ficará ${fmtMinutes(maxWorked - done.workdayMinutes)}`) })
      return
    }
    finishSave(done)
  }

  /** Conclui o salvamento depois do aviso (ou sem aviso). */
  function finishSave(done: Settings) {
    // Na primeira configuração, "Revisar" abre a tela "Tudo certo?" em vez de
    // salvar direto; na edição em Ajustes, "Salvar" continua salvando direto.
    if (firstRun) setReview(done)
    else onSave(done)
  }

  // Resumo do dia (novo layout): calculado ao vivo com os valores do
  // formulário — entrada às saída, menos o intervalo, é o trabalhado por
  // dia. É só exibição: nada muda no dado guardado.
  const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/
  const breakDiffMinutes = (start: string, end: string) => (toMinutes(end) - toMinutes(start) + 1440) % 1440
  const formatBreakDuration = (min: number) => {
    if (min % 60 === 0) return `${min / 60}h`
    if (min > 60) return `${Math.floor(min / 60)}h${pad(min % 60)}`
    return `${min} min`
  }
  const summaryBreak = TIME_RE.test(s.expectedBreakStart) && TIME_RE.test(s.expectedBreakEnd)
    ? breakDiffMinutes(s.expectedBreakStart, s.expectedBreakEnd)
    : null
  const summarySpan = TIME_RE.test(s.expectedIn) && TIME_RE.test(s.expectedOut)
    ? (toMinutes(s.expectedOut) - toMinutes(s.expectedIn) + 1440) % 1440
    : null
  const summaryNet = summaryBreak != null && summarySpan != null ? summarySpan - summaryBreak : null
  const summaryLoads = s.scale === 'manual'
    ? [...new Set(s.weeklyMinutes.filter((v) => v > 0))]
    : [s.workdayMinutes]
  const summaryMismatchLoad = summaryNet != null && summaryNet >= 0
    ? summaryLoads.find((l) => l !== summaryNet)
    : undefined
  // Saída que zeraria o dia com a carga atual (entrada + carga + intervalo).
  const summarySuggestedOut = summaryMismatchLoad != null && summaryBreak != null
    ? fmtHHMM((toMinutes(s.expectedIn) + summaryMismatchLoad + summaryBreak) % 1440)
    : null
  // Nota âmbar (1.0.29): na 5x2/6x1 com carga PADRÃO, a carga é lei
  // (EC 141) e não deve ser ajustada para fechar o dia — a nota sugere
  // só a saída. Com carga personalizada ou na 12x36, mantém a sugestão
  // atual (ajustar a carga ou a saída).

  return (
    <div className="app setupapp">
      <div className="topbar">
        <button className="iconbtn" aria-label="Voltar" onClick={goBack}><ArrowLeftIcon size={20} /></button>
        <h1>Órbita</h1>
        <span style={{ width: 44 }} />
      </div>
      {showLeaveConfirm && (
        <div className="sheet center" role="dialog" aria-label="Voltar sem salvar">
          <div className="sheetcard">
            <h3 style={{ margin: '0 0 8px' }}>Tem certeza que deseja voltar sem salvar?</h3>
            <p className="muted">Todas as alterações serão perdidas.</p>
            <button className="btn danger block" onClick={() => { setShowLeaveConfirm(false); onBack?.() }}>Sim, voltar sem salvar</button>
            <button className="btn primary block" onClick={() => setShowLeaveConfirm(false)}>Não, continuar editando</button>
          </div>
        </div>
      )}
      {loadWarn && (
        <div className="sheet center" role="dialog" aria-label="Carga horária não fecha">
          <div className="sheetcard">
            <h3 style={{ margin: '0 0 8px' }}>A carga horária não fecha</h3>
            <p className="muted">{loadWarn.text}</p>
            <button className="btn primary block" onClick={() => setLoadWarn(null)}>Voltar e corrigir</button>
            <button className="btn block" onClick={() => { const done = loadWarn.done; setLoadWarn(null); finishSave(done) }}>Salvar mesmo assim</button>
          </div>
        </div>
      )}
      {review ? (
        <ReviewScreen settings={review} onBack={() => setReview(null)} onConfirm={() => onSave(review)} />
      ) : (
      <>
      <div className="setup">
        {firstRun && (
          <div className="steps" aria-label="Etapa 2 de 3">
            <span className="step done" /><span className="step done" /><span className="step" />
          </div>
        )}
        <h2>Sua empresa</h2>
        <p className="muted">{firstRun ? 'Antes de começar, configure sua empresa e sua carga horária.' : 'Nome, cargo e carga horária desta empresa.'}</p>
        <section className="formblock">
          <h3>Identificação</h3>
          <p className="muted blocksub">Quem é você e onde trabalha.</p>
          <div className="field">
            <label>Nome da empresa *</label>
            <input value={s.companyName} onChange={(e) => set('companyName', e.target.value)} placeholder="Ex.: Hospital São Raimundo" />
          </div>
          <div className="field">
            <label>Seu cargo ou função (opcional)</label>
            <input value={s.role} onChange={(e) => set('role', e.target.value)} placeholder="Ex.: Técnico de enfermagem" />
          </div>
          <div className="field">
            <label>Escala de trabalho</label>
            <div className="scalegrid">
              {([
                ['manual', 'Manual', 'Carga definida dia a dia da semana'],
                ['5x2', '5x2', 'Segunda a sexta, folga sábado e domingo'],
                ['6x1', '6x1', 'Seis dias de trabalho e um de folga'],
                ['12x36', '12x36', '12h de trabalho por 36h de descanso'],
              ] as [Scale, string, string][]).map(([v, t, d]) => (
                <button key={v} type="button" className={`scalecard${s.scale === v ? ' active' : ''}`} onClick={() => changeScale(v)}>
                  <b>{t}</b><span>{d}</span>
                </button>
              ))}
            </div>
          </div>
        </section>

        <section className="formblock">
          <h3>Seu horário</h3>
          <p className="muted blocksub">Sua carga e os horários que viram sugestões de batida.</p>
          {s.scale === 'manual' ? (
            <>
              <h3 className="sub">Carga horária por dia da semana</h3>
              <p className="muted">Digite no formato 8:00. Use 0:00 nos dias de folga.</p>
              {[1, 2, 3, 4, 5, 6, 0].map((dow) => (
                <RtlTimeField key={dow} label={WEEKDAYS[dow]} value={week[dow]} onChange={(m) => setWeek(dow, m)} />
              ))}
            </>
          ) : (
            <>
              <RtlTimeField key={`carga-${s.scale}`} label="Carga horária do dia de trabalho (H:MIN)" value={s.workdayMinutes} onChange={(m) => { set('workdayMinutes', m); set('customLoad', m !== defaultLoadForScale(s.scale, new Date())); if (s.scale === '12x36') set('workdaySpanMinutes', m + s.breakMinutes) }} hint={`Equivale a ${fmtMinutes(s.workdayMinutes)} por dia trabalhado.`} />
              {s.scale === '12x36' && (
                <div className="muted small">Carga líquida: o intervalo não entra nela. Período do plantão: {fmtMinutes(s.workdaySpanMinutes ?? s.workdayMinutes + s.breakMinutes)} (líquida + intervalo).</div>
              )}
              {(s.scale === '6x1' || s.scale === '12x36') && (
                <div className="field">
                  <label>Dia de trabalho de referência</label>
                  <input type="date" value={s.anchorDate || dateKey(new Date())} onChange={(e) => set('anchorDate', e.target.value || null)} />
                  <div className="muted small">A escala alterna a partir deste dia de trabalho. Se não escolher, vale o dia de hoje.</div>
                </div>
              )}
            </>
          )}

          <div className="timegrid">
            <div className="field">
              <label>Entrada prevista</label>
              <input type="time" value={s.expectedIn} onChange={(e) => set('expectedIn', e.target.value)} />
            </div>
            <div className="field">
              <label>Início do intervalo</label>
              <input type="time" value={s.expectedBreakStart} onChange={(e) => set('expectedBreakStart', e.target.value)} />
            </div>
            <div className="field">
              <label>Volta prevista</label>
              <input type="time" value={s.expectedBreakEnd} onChange={(e) => set('expectedBreakEnd', e.target.value)} />
            </div>
            <div className="field">
              <label>Saída prevista</label>
              <input type="time" value={s.expectedOut} onChange={(e) => set('expectedOut', e.target.value)} />
            </div>
          </div>
          <div className="field">
            <label>Duração do intervalo (min)</label>
            <input type="number" value={s.breakMinutes} onChange={(e) => set('breakMinutes', Math.max(0, Number(e.target.value) || 0))} />
            <div className="muted small">Quanto tempo dura a sua pausa.</div>
          </div>
          <div className="daysummary">
            {summaryNet != null && summaryNet >= 0 && summaryBreak != null ? (
              <p>
                <b>Resumo do dia:</b> {s.expectedIn} às {s.expectedOut},{' '}
                {summaryBreak > 0 ? `menos ${formatBreakDuration(summaryBreak)} de intervalo` : 'sem intervalo'}{' '}
                = {fmtMinutes(summaryNet)} trabalhados por dia.
              </p>
            ) : summaryNet != null ? (
              <p>
                <b>Resumo do dia:</b> confira os horários — o intervalo é maior que o tempo entre a entrada e a saída.
              </p>
            ) : (
              <p className="muted">
                <b style={{ color: 'var(--text)' }}>Resumo do dia:</b> preencha entrada, início do intervalo, volta e saída para ver a conta.
              </p>
            )}
            {summaryMismatchLoad != null && summaryNet != null && (
              <p className="amber">
                {s.scale === 'manual' && summaryLoads.length > 1
                  ? `A carga varia por dia da semana (${summaryLoads.map((l) => fmtMinutes(l)).join(', ')}), então esse horário não fecha com todos os dias.`
                  : (s.scale === '5x2' || s.scale === '6x1') && !s.customLoad
                    ? `A carga é ${fmtMinutes(summaryMismatchLoad)} — todo dia fica ${fmtMinutes(summaryNet - summaryMismatchLoad)}. Para zerar, ajuste a saída para ${summarySuggestedOut}.`
                    : `A carga é ${fmtMinutes(summaryMismatchLoad)} — todo dia fica ${fmtMinutes(summaryNet - summaryMismatchLoad)}. Para zerar, ajuste a carga para ${fmtMinutes(summaryNet)} ou a saída para ${summarySuggestedOut}.`}
              </p>
            )}
          </div>
        </section>

        <section className="formblock">
          <h3>Regras do dia</h3>
          <p className="muted blocksub">Como o saldo do dia é contado.</p>
          <div className="field">
            <label>Tolerância (min)</label>
            <input type="number" value={s.toleranceMinutes} onChange={(e) => set('toleranceMinutes', Math.max(0, Number(e.target.value) || 0))} />
            <div className="muted small">Diferenças de até {s.toleranceMinutes} min contam como zero.</div>
          </div>
          {/* Limite mínimo de hora extra por dia (1.0.27): chavinha abaixo
              da tolerância; desligada, não há limite (padrão). Ligada,
              aparece o campo de duração — começa em 0:00 (neutro) e cada
              empresa digita o seu limite. */}
          <div className="field">
            <div className="row between">
              <div>
                <label style={{ margin: 0 }}>Limite mínimo de hora extra por dia</label>
                <div className="muted small">Só vira hora extra o que chegar a esse tempo no mesmo dia. Com 30 min: 29 min não geram nada; 30 min geram 30 min.</div>
              </div>
              <button type="button" role="switch" aria-checked={s.minOvertimeEnabled === true} aria-label="Limite mínimo de hora extra por dia" className={`switch${s.minOvertimeEnabled ? ' on' : ''}`} onClick={() => set('minOvertimeEnabled', !(s.minOvertimeEnabled === true))}>
                <span className="knob" />
              </button>
            </div>
          </div>
          {s.minOvertimeEnabled === true && (
            <RtlTimeField label="Tempo mínimo de hora extra (H:MIN)" value={s.minOvertimeMinutes ?? 0} max={120} onChange={(m) => set('minOvertimeMinutes', m)} />
          )}
          <p className="muted" style={{ borderTop: '1px solid var(--border)', paddingTop: 12, margin: 0 }}>O saldo do dia é o trabalhado menos a carga. Dentro da tolerância, conta como zero.</p>
        </section>

        <section className="formblock">
          <h3>Começo</h3>
          <p className="muted blocksub">Só precisa mexer aqui uma vez.</p>
          <div className="field">
            <label>Contagem começa em (opcional)</label>
            <div className="row">
              <input type="date" value={s.countFrom || ''} onChange={(e) => set('countFrom', e.target.value || null)} style={{ flex: 1 }} />
              {s.countFrom && <button className="btn" type="button" onClick={() => set('countFrom', null)}>Limpar</button>}
            </div>
            <div className="muted small">Dias antes desta data ficam com carga 0 e não entram no saldo.</div>
          </div>
          <div className="field divtop">
            <button type="button" className="disclosure" aria-expanded={showInitialBalance} onClick={() => setShowInitialBalance((v) => !v)}>
              <span>
                <b>Tenho saldo anterior?</b>
                <span className="muted small">Toque para lançar um saldo que já existia antes de começar.</span>
              </span>
              <span className="chev" style={{ transform: showInitialBalance ? 'rotate(90deg)' : undefined }}><ChevronRightIcon size={20} /></span>
            </button>
            {showInitialBalance && (
              <div style={{ marginTop: 12 }}>
                <p className="muted">É quanto o seu banco de horas já tinha quando você começou a usar o Órbita. Se começou do zero, deixe em 0:00.</p>
                <div className="field">
                  <label>Saldo inicial do banco de horas</label>
                  <div className="row">
                    <button type="button" className={`btn${s.initialBalanceMinutes >= 0 ? ' primary' : ''}`} style={{ flex: 1 }} onClick={() => set('initialBalanceMinutes', Math.abs(s.initialBalanceMinutes))}>+ Positivo</button>
                    <button type="button" className={`btn${s.initialBalanceMinutes < 0 ? ' primary' : ''}`} style={{ flex: 1 }} onClick={() => set('initialBalanceMinutes', -Math.abs(s.initialBalanceMinutes))}>− Negativo</button>
                  </div>
                  <div className="muted small">Positivo = horas a seu favor. Negativo = horas que você deve.</div>
                </div>
                <RtlTimeField label="Valor do saldo inicial (H:MIN)" value={Math.abs(s.initialBalanceMinutes)} max={5999} onChange={(m) => set('initialBalanceMinutes', s.initialBalanceMinutes < 0 ? -m : m)} />
              </div>
            )}
          </div>
        </section>
      </div>
      <div className="stickyfoot">
        {error && <p className="warn">{error}</p>}
        <button className="punchbtn" onClick={save}>{firstRun ? 'Revisar' : 'Salvar'}</button>
      </div>
      </>
      )}
    </div>
  )
}

// ---------------------------------------------------------------------------
// Tela "Tudo certo?" — revisão final da primeira configuração (etapa 3 de 3)
// ---------------------------------------------------------------------------
function ReviewScreen({ settings, onBack, onConfirm }: { settings: Settings; onBack: () => void; onConfirm: () => void }) {
  // Carga por dia de trabalho: nas escalas fixas é a carga do dia; na Manual,
  // a maior carga da semana (o dia de trabalho mais longo).
  const carga = settings.scale === 'manual'
    ? fmtMinutes(Math.max(0, ...settings.weeklyMinutes))
    : fmtMinutes(settings.workdayMinutes)
  const scaleLabel = { manual: 'Manual', '5x2': '5x2', '6x1': '6x1', '12x36': '12x36' }[settings.scale]
  return (
    <div className="review">
      <div className="steps" aria-label="Etapa 3 de 3">
        <span className="step done" /><span className="step done" /><span className="step done" />
      </div>
      <h2>Tudo certo?</h2>
      <p className="muted">Confira os dados da sua empresa antes de começar. Se algo estiver errado, volte e corrija — você pode mudar tudo depois em Ajustes.</p>
      <div className="reviewcard">
        <span className="reviewcheck"><CheckIcon size={18} /></span>
        <div>
          <b>{settings.companyName}</b>
          {settings.role.trim() && <span>{settings.role}</span>}
          <span>{scaleLabel} · {carga} por dia de trabalho · entrada {settings.expectedIn} · intervalo {settings.breakMinutes} min</span>
          <span>Limite mínimo de hora extra: {settings.minOvertimeEnabled ? `${settings.minOvertimeMinutes ?? 0} min` : 'desligado'}</span>
          <span className="reviewbadge">Empresa inicial</span>
        </div>
      </div>
      <div className="reviewactions">
        <button className="btn" type="button" onClick={onBack}><ArrowLeftIcon size={18} /> Voltar</button>
        <button className="punchbtn blue" onClick={onConfirm}><CheckIcon size={20} /> Concluir e começar a usar</button>
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Tela "Restaurar backup" — etapa 2 de 3 da primeira abertura, no lugar do
// formulário "Sua empresa" (estilo WhatsApp: na primeira abertura o app
// pergunta se há um backup para restaurar antes de começar do zero). Só
// aparece quando ainda não há empresa configurada — nunca na edição em
// Ajustes. Restaurar não pede a confirmação "substitui os dados", porque
// na primeira abertura não há dados a perder.
// ---------------------------------------------------------------------------
export interface RestoredSummary {
  companyName: string
  punchCount: number
  backupDate: string | null
}

function fmtRestoreDate(iso: string | null): string {
  if (!iso) return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  return d.toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' })
}

function RestoreScreen({
  onNew, onRestored, onApplyBackupText, onBack,
}: {
  /** "Novo cadastro": vai para o formulário "Sua empresa". */
  onNew: () => void
  /** Backup restaurado: mostra a tela de confirmação (etapa 3). */
  onRestored: (summary: RestoredSummary) => void
  /** Aplica um texto de backup JSON SEM a confirmação de substituição
   * (primeira abertura não tem dados a perder). */
  onApplyBackupText: (text: string, opts?: { skipConfirm?: boolean }) => Promise<'applied' | 'cancelled' | 'invalid'>
  /** Voltar para a tela de boas-vindas (etapa 1). */
  onBack: () => void
}) {
  const [phase, setPhase] = useState<'choose' | 'loading' | 'failed'>('choose')
  const [busy, setBusy] = useState<'drive' | 'json' | null>(null)
  const [failMsg, setFailMsg] = useState('')
  const fileRef = useRef<HTMLInputElement>(null)

  /** Resumo do backup restaurado, tirado do próprio texto antes de
   * aplicar: nome da empresa, quantidade de batidas e data do arquivo. */
  function summaryOf(text: string, backupDate: string | null): RestoredSummary | null {
    try {
      const raw = JSON.parse(text) as Record<string, unknown>
      const data = raw as unknown as Store
      if (!raw || typeof raw !== 'object' || !Array.isArray(data.punches)) return null
      const settings = (data.settings || {}) as Settings
      return {
        companyName: typeof settings.companyName === 'string' ? settings.companyName : '',
        punchCount: data.punches.length,
        backupDate,
      }
    } catch {
      return null
    }
  }

  async function restoreFromDrive() {
    setBusy('drive')
    setPhase('loading')
    try {
      const email = await signInDrive()
      // Fica conectado: o e-mail guardado faz o Ajustes já abrir com a
      // conta conectada, sem pedir o login de novo.
      saveDriveMeta({ email, lastBackupAt: loadDriveMeta().lastBackupAt })
      const found = await downloadLatestBackupFromDrive()
      if (!found) {
        setFailMsg('Nenhum backup encontrado no Google Drive com essa conta.')
        setPhase('failed')
        return
      }
      const summary = summaryOf(found.text, found.modifiedTime)
      const result = await onApplyBackupText(found.text, { skipConfirm: true })
      if (result === 'applied' && summary) onRestored(summary)
      else {
        setFailMsg('O backup do Google Drive está inválido. Não foi restaurado.')
        setPhase('failed')
      }
    } catch (e) {
      // Fechar o seletor de contas sem escolher não é erro: volta para as
      // opções sem mensagem. O plugin rejeita com "Login cancelado…".
      const msg = e instanceof Error ? e.message : ''
      if (/cancelad/i.test(msg)) { setPhase('choose'); return }
      setFailMsg(msg || 'Não foi possível restaurar o backup do Google Drive.')
      setPhase('failed')
    } finally {
      setBusy(null)
    }
  }

  async function restoreFromFile(file: File) {
    setBusy('json')
    setPhase('loading')
    try {
      const text = await file.text()
      const summary = summaryOf(text, null)
      const result = await onApplyBackupText(text, { skipConfirm: true })
      if (result === 'applied' && summary) onRestored(summary)
      else {
        setFailMsg('Não foi possível importar este arquivo. Verifique se é um backup JSON do Órbita.')
        setPhase('failed')
      }
    } catch {
      setFailMsg('Não foi possível ler este arquivo.')
      setPhase('failed')
    } finally {
      setBusy(null)
    }
  }

  return (
    <div className="app">
      <div className="topbar">
        <button className="iconbtn" aria-label="Voltar para as boas-vindas" onClick={onBack}><ArrowLeftIcon size={20} /></button>
        <div className="brand" style={{ flex: 1, justifyContent: 'center' }}>
          <img className="brandtile" src="./icone-escuro-arredondado.svg" alt="Logotipo Órbita" />
          <span className="brandname"><b>Órbita</b><small>controle de ponto</small></span>
        </div>
        <span style={{ width: 44 }} />
      </div>
      <div className="welcome">
        <div className="steps" aria-label="Etapa 2 de 3">
          <span className="step done" /><span className="step done" /><span className="step" />
        </div>
        {phase === 'loading' && (
          <div className="loading-center">
            <span className="spinner" role="status" aria-label="Carregando" />
            <h2>Restaurando backup…</h2>
            <p className="muted">{busy === 'drive' ? 'Baixando o backup do Google Drive. Isso pode demorar alguns segundos.' : 'Lendo o arquivo do backup. Isso pode demorar alguns segundos.'}</p>
            <p className="muted small">Não feche o aplicativo.</p>
          </div>
        )}
        {phase === 'failed' && (
          <>
            <h2>Backup não restaurado</h2>
            <p className="muted">{failMsg}</p>
            <div className="welcomecards">
              <button className="punchbtn blue" onClick={onNew}>Novo cadastro <ChevronRightIcon size={20} /></button>
              <button className="btn block" style={{ textAlign: 'center' }} onClick={() => setPhase('choose')}>Voltar e tentar outra opção</button>
            </div>
          </>
        )}
        {phase === 'choose' && (
          <>
            <h2>Restaurar um backup?</h2>
            <p className="muted">Se você já usava o Órbita em outro aparelho, dá para trazer tudo de volta — empresa, batidas, fotos e marcações. Senão, comece um novo cadastro.</p>
            <div className="welcomecards">
              <button className="welcomecard" style={{ textAlign: 'left', width: '100%', cursor: 'pointer' }} onClick={onNew}>
                <PencilIcon size={22} />
                <div><b>Novo cadastro</b><span>Configurar empresa e escala do zero.</span></div>
              </button>
              <button className="welcomecard" style={{ textAlign: 'left', width: '100%', cursor: 'pointer' }} onClick={() => void restoreFromDrive()}>
                <CloudIcon size={22} />
                <div><b>Restaurar pelo Google Drive</b><span>Conecta a conta Google e procura o backup na sua pasta do Drive.</span></div>
              </button>
              <button className="welcomecard" style={{ textAlign: 'left', width: '100%', cursor: 'pointer' }} onClick={() => fileRef.current?.click()}>
                <DownloadIcon size={22} />
                <div><b>Importar backup JSON</b><span>Selecione o backup em seu dispositivo.</span></div>
              </button>
              <input ref={fileRef} type="file" accept="application/json,.json" hidden onChange={(e) => { const f = e.target.files?.[0]; if (f) void restoreFromFile(f); e.target.value = '' }} />
            </div>
            <div className="center">
              <button className="linkbtn" type="button" onClick={onNew}>Pular</button>
            </div>
            <p className="muted small">Restaurar traz de volta a empresa, as batidas, as fotos e as marcações do backup.</p>
          </>
        )}
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Tela "Backup restaurado" — etapa 3 de 3 quando a restauração na primeira
// abertura deu certo. Mostra o resumo do backup para confirmar que é o
// backup certo antes de entrar.
// ---------------------------------------------------------------------------
function RestoredScreen({ summary, onDone }: { summary: RestoredSummary; onDone: () => void }) {
  // Botão voltar do Android na tela de confirmação: avança para o app,
  // igual ao botão "Começar a usar".
  useEffect(() => registerAndroidBackHandler(() => { onDone(); return true }), [onDone])
  return (
    <div className="app">
      <div className="topbar">
        <div className="brand">
          <img className="brandtile" src="./icone-escuro-arredondado.svg" alt="Logotipo Órbita" />
          <span className="brandname"><b>Órbita</b><small>controle de ponto</small></span>
        </div>
        <span style={{ width: 44 }} />
      </div>
      <div className="review">
        <div className="steps" aria-label="Etapa 3 de 3">
          <span className="step done" /><span className="step done" /><span className="step done" />
        </div>
        <h2>Backup restaurado</h2>
        <p className="muted">Seu backup voltou completo. Confira se é o backup certo antes de começar a usar.</p>
        <div className="reviewcard">
          <span className="reviewcheck"><CheckIcon size={18} /></span>
          <div>
            <b>{summary.companyName || 'Sem nome de empresa no backup'}</b>
            <span>{summary.punchCount} batida(s) restaurada(s)</span>
            {summary.backupDate && <span>Backup de {fmtRestoreDate(summary.backupDate)}</span>}
            <span className="reviewbadge">Backup restaurado</span>
          </div>
        </div>
        <button className="punchbtn blue" onClick={onDone}><CheckIcon size={20} /> Começar a usar</button>
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Novo registro — formulário de batida / marcação do dia
// (cores da janela principal; sem anúncio; intervalo e volta opcionais)
// ---------------------------------------------------------------------------
const TAGS = ['Plantão', 'Extra', 'Banco de horas', 'Ajuste', 'Outro']

function NovoRegistro({
  initial, editing, initialTab, onCancel, onSave, onSaveMark, findMarkOnDate, onRemoveMark, countPunchesOnDate,
}: {
  settings: Settings
  initial: { date: string; time: string; type: PunchType }
  editing?: Punch | null
  initialTab?: 'trabalho' | MarkKind
  onCancel: () => void
  onSave: (p: Punch) => void
  onSaveMark: (m: DayMark) => void
  /** Marca existente numa data (para o botão "Remover marcação"). */
  findMarkOnDate: (date: string) => DayMark | null
  /** Remove a marcação de uma data e fecha o formulário. */
  onRemoveMark: (date: string) => void
  /** Quantas batidas há numa data (para o aviso ao marcar dia com batidas). */
  countPunchesOnDate: (date: string) => number
}) {
  const [tab, setTab] = useState<'trabalho' | MarkKind>(initialTab || 'trabalho')
  const [date] = useState(editing?.date || initial.date)
  const [time, setTime] = useState(editing?.time || initial.time)
  const [type, setType] = useState<PunchType>(editing?.type || initial.type)
  const [nextDay, setNextDay] = useState(false)
  const [tag, setTag] = useState(editing?.tag || '')
  const [location, setLocation] = useState(editing?.location || '')
  const [coords, setCoords] = useState<{ lat: number; lng: number } | null>(
    editing?.lat != null && editing?.lng != null ? { lat: editing.lat, lng: editing.lng } : null,
  )
  const [locating, setLocating] = useState(false)
  /** Falha ao obter a localização (permissão negada, GPS desligado, tempo
   * esgotado): antes o erro era engolido em silêncio e o botão parecia não
   * fazer nada (1.0.22). */
  const [locError, setLocError] = useState<string | null>(null)
  const [note, setNote] = useState(editing?.note || '')
  const [photo, setPhoto] = useState<string | undefined>(editing?.photo)
  const [showTagInfo, setShowTagInfo] = useState(false)
  const [viewPhoto, setViewPhoto] = useState(false)
  const [showPhotoSheet, setShowPhotoSheet] = useState(false)
  // m21: o formulário avisa antes de descartar o que foi preenchido —
  // seta, botão voltar do Android e "Cancelar" pedem confirmação quando
  // há alteração não salva (mesmo padrão de EmpresaScreen).
  const [markDirty, setMarkDirty] = useState(false)
  const [showLeaveConfirm, setShowLeaveConfirm] = useState(false)
  const dirty = tab === 'trabalho'
    ? time !== (editing?.time || initial.time) || type !== (editing?.type || initial.type) || nextDay
      || tag !== (editing?.tag || '') || location !== (editing?.location || '')
      || note !== (editing?.note || '') || photo !== editing?.photo
      || (coords?.lat ?? null) !== (editing?.lat ?? null) || (coords?.lng ?? null) !== (editing?.lng ?? null)
    : markDirty
  function requestCancel() {
    if (dirty) setShowLeaveConfirm(true)
    else onCancel()
  }
  // Botão voltar do Android: fecha o visualizador de foto e a janela de
  // origem da foto antes de fechar o formulário (o App fecha o formulário
  // quando este manipulador devolve false).
  useEffect(() => registerAndroidBackHandler(() => {
    if (showLeaveConfirm) { setShowLeaveConfirm(false); return true }
    if (viewPhoto) { setViewPhoto(false); return true }
    if (showPhotoSheet) { setShowPhotoSheet(false); return true }
    if (dirty) { setShowLeaveConfirm(true); return true }
    return false
  }), [viewPhoto, showPhotoSheet, dirty, showLeaveConfirm])
  // Seletor de hora nativo: o horário era só uma <div> sem clique e o botão
  // do relógio só colocava o horário atual — no WebView do Capacitor (APK)
  // isso não abria nada, enquanto na plataforma o campo abria o relógio.
  // O <input type="time"> oculto abaixo abre o relógio nativo do Android
  // via showPicker() (com fallback para click()); o próprio horário
  // (timebox) é o seletor — tocar nele chama openTimePicker(). Não há botão
  // de relógio nem emoji ao lado do horário: só −, horário clicável e +.
  const timeInputRef = useRef<HTMLInputElement>(null)
  function openTimePicker() {
    const el = timeInputRef.current
    if (!el) return
    try {
      const picker = (el as HTMLInputElement & { showPicker?: () => void }).showPicker
      if (typeof picker === 'function') picker.call(el)
      else el.click()
    } catch {
      el.click()
    }
  }

  const step = (delta: number) => {
    const m = (toMinutes(time) + delta + 1440) % 1440
    setTime(`${pad(Math.floor(m / 60))}:${pad(m % 60)}`)
  }

  /** "Obter localização" (1.0.22): no APK, o navigator.geolocation não tem
   * a permissão de localização do Android e falhava em silêncio. Agora usa
   * o plugin @capacitor/geolocation: pede a permissão (ACCESS_FINE_LOCATION
   * / ACCESS_COARSE_LOCATION, declaradas no manifest pelo patch-android.js)
   * e só então lê a posição. Na web, continua o navigator.geolocation. Se
   * falhar, mostra a mensagem em vez de não acontecer nada; a batida segue
   * valendo sem as coordenadas. */
  async function getLocation() {
    setLocError(null)
    setLocating(true)
    try {
      if (Capacitor.isNativePlatform()) {
        const perm = await Geolocation.checkPermissions()
        if (perm.location !== 'granted' && perm.coarseLocation !== 'granted') {
          const req = await Geolocation.requestPermissions()
          if (req.location !== 'granted' && req.coarseLocation !== 'granted') {
            throw new Error('permission')
          }
        }
        const pos = await Geolocation.getCurrentPosition({ enableHighAccuracy: true, timeout: 10000 })
        setCoords({ lat: pos.coords.latitude, lng: pos.coords.longitude })
      } else if (navigator.geolocation) {
        const pos = await new Promise<GeolocationPosition>((resolve, reject) => {
          navigator.geolocation.getCurrentPosition(resolve, reject, { enableHighAccuracy: true, timeout: 10000 })
        })
        setCoords({ lat: pos.coords.latitude, lng: pos.coords.longitude })
      } else {
        throw new Error('unsupported')
      }
    } catch {
      setLocError('Não foi possível obter a localização. Verifique se a localização do aparelho está ligada e se o Órbita tem permissão de localização.')
    } finally {
      setLocating(false)
    }
  }

  async function onPhoto(file: File | undefined) {
    if (!file) return
    setPhoto(await downscalePhoto(file))
    setShowPhotoSheet(false)
  }

  function submit() {
    const finalDate = nextDay ? dateKey(addDays(parseDateKey(date), 1)) : date
    onSave({
      id: editing?.id || uid(), date: finalDate, time, type,
      tag: tag || undefined, note: note || undefined,
      location: location || undefined,
      lat: coords?.lat ?? null, lng: coords?.lng ?? null, photo,
    })
  }

  const markTabs: { k: MarkKind; label: string }[] = [
    { k: 'falta', label: 'Falta' },
    { k: 'atestado', label: 'Atestado Médico' },
    { k: 'folga', label: 'Folga' },
    { k: 'ferias', label: 'Férias' },
    { k: 'feriado', label: 'Feriado' },
  ]

  return (
    <div className="app">
      <div className="topbar">
        <button className="iconbtn" aria-label="Voltar" onClick={requestCancel}><ArrowLeftIcon size={20} /></button>
        <h1>{editing ? 'Editar batida' : 'Novo registro'}</h1>
        <span style={{ width: 44 }} />
      </div>
      {showLeaveConfirm && (
        <div className="sheet center" role="dialog" aria-label="Voltar sem salvar">
          <div className="sheetcard">
            <h3 style={{ margin: '0 0 8px' }}>Tem certeza que deseja voltar sem salvar?</h3>
            <p className="muted">Todas as alterações serão perdidas.</p>
            <button className="btn danger block" onClick={() => { setShowLeaveConfirm(false); onCancel() }}>Sim, voltar sem salvar</button>
            <button className="btn primary block" onClick={() => setShowLeaveConfirm(false)}>Não, continuar editando</button>
          </div>
        </div>
      )}

      <div className="pills" style={{ padding: '0 16px 12px' }}>
        <button className={`pill${tab === 'trabalho' ? ' active' : ''}`} onClick={() => setTab('trabalho')}>Trabalho</button>
        {markTabs.map((m) => (
          <button key={m.k} className={`pill${tab === m.k ? ' active' : ''}`} onClick={() => setTab(m.k)}>{m.label}</button>
        ))}
      </div>

      {tab === 'trabalho' ? (
        <div className="card">
          <p className="center muted">Configurações do registro</p>
          <div className="timectrl">
            <button aria-label="Diminuir 5 minutos" onClick={() => step(-5)}>−</button>
            <button type="button" className="timebox" onClick={openTimePicker} aria-label="Escolher horário"><span>{time}</span></button>
            <button aria-label="Aumentar 5 minutos" onClick={() => step(5)}>+</button>
            <input
              ref={timeInputRef}
              type="time"
              value={time}
              aria-label="Escolher horário"
              onChange={(e) => { if (e.target.value) setTime(e.target.value) }}
              style={{ position: 'absolute', width: 1, height: 1, opacity: 0, pointerEvents: 'none' }}
            />
          </div>
          <p className="center muted">{fmtShortDate(date)}</p>
          <div className="field">
            <label>Tipo de batida</label>
            <select value={type} onChange={(e) => setType(e.target.value as PunchType)}>
              {(['entrada', 'intervalo', 'volta', 'saida'] as PunchType[]).map((t) => (
                <option key={t} value={t}>{PUNCH_LABEL[t]}</option>
              ))}
            </select>
            <div className="muted small">Intervalo e volta são opcionais: só entrada e saída já contam o dia inteiro.</div>
          </div>
          <div className="row" style={{ gap: 8, marginBottom: 12 }}>
            <button className={`btn${nextDay ? ' primary' : ''}`} onClick={() => setNextDay((v) => !v)}>Do dia seguinte</button>
            <button className="btn" onClick={() => setShowPhotoSheet(true)}>
              {photo ? 'Trocar foto' : 'Anexar foto'}
            </button>
          </div>
          {showPhotoSheet && <PhotoSourceSheet onPick={(f) => void onPhoto(f)} onClose={() => setShowPhotoSheet(false)} />}
          {photo && (
            <div className="row" style={{ marginBottom: 12 }}>
              <button type="button" onClick={() => setViewPhoto(true)} style={{ border: 'none', background: 'none', padding: 0 }}>
                <img src={photo} alt="Foto do ponto — toque para ampliar" style={{ width: 64, height: 64, objectFit: 'cover', borderRadius: 12, display: 'block' }} />
              </button>
              <button className="btn" onClick={() => setPhoto(undefined)}><XIcon size={16} /> Remover foto</button>
            </div>
          )}
          {photo && viewPhoto && (
            <PhotoViewer
              photo={photo}
              fileName={`ponto_${type}_${date}_${time.replace(':', '')}.jpg`}
              onClose={() => setViewPhoto(false)}
              onRemove={() => { setPhoto(undefined); setViewPhoto(false) }}
            />
          )}
          <div className="field">
            <label>Tag</label>
            <div className="row">
              <select value={tag} onChange={(e) => setTag(e.target.value)} style={{ flex: 1 }}>
                <option value="">Selecione uma tag</option>
                {TAGS.map((t) => <option key={t} value={t}>{t}</option>)}
              </select>
              <button className="iconbtn" aria-label="O que é uma tag?" onClick={() => setShowTagInfo((v) => !v)}><InfoIcon size={20} /></button>
            </div>
            {showTagInfo && <div className="muted small">A tag identifica o tipo de batida (ex.: Plantão) e aparece na lista do dia e no backup.</div>}
          </div>
          <button className="btn" onClick={getLocation} disabled={locating} style={{ width: '100%', marginBottom: 10 }}>
            <MapPinIcon size={18} /> {locating ? 'Obtendo localização…' : coords ? `Localização obtida (${coords.lat.toFixed(5)}, ${coords.lng.toFixed(5)})` : 'Obter localização'}
          </button>
          {locError && <p className="small" role="alert" style={{ color: 'var(--red)', margin: '0 0 10px' }}>{locError}</p>}
          <div className="field">
            <input value={location} onChange={(e) => setLocation(e.target.value)} placeholder="Nome do local (opcional) — ex.: Hospital, recepção" />
          </div>
          <div className="field">
            <label>Descrição</label>
            <textarea value={note} maxLength={200} onChange={(e) => setNote(e.target.value)} placeholder="Descrição" />
            <div className="muted small" style={{ textAlign: 'right' }}>{note.length}/200</div>
          </div>
          <div className="row">
            <button className="btn" style={{ flex: 1 }} onClick={requestCancel}>Cancelar</button>
            <button className="btn primary" style={{ flex: 1 }} onClick={submit}>{editing ? 'Salvar' : 'Adicionar'}</button>
          </div>
        </div>
      ) : (
        <MarkForm kind={tab} date={date} onCancel={requestCancel} onSave={onSaveMark} findMarkOnDate={findMarkOnDate} onRemoveMark={onRemoveMark} countPunchesOnDate={countPunchesOnDate} onDirtyChange={setMarkDirty} />
      )}
    </div>
  )
}

// Marcação de dia inteiro (falta, atestado, folga, férias, feriado)
function MarkForm({ kind, date, onCancel, onSave, findMarkOnDate, onRemoveMark, countPunchesOnDate, onDirtyChange }: {
  kind: MarkKind
  date: string
  onCancel: () => void
  onSave: (m: DayMark) => void
  findMarkOnDate: (date: string) => DayMark | null
  onRemoveMark: (date: string) => void
  countPunchesOnDate: (date: string) => number
  onDirtyChange?: (dirty: boolean) => void
}) {
  const [note, setNote] = useState('')
  const [d, setD] = useState(date)
  const [error, setError] = useState('')
  // Confirmações: 'mark' = marcar um dia que já tem batidas (M2);
  // 'remove' = remover a marcação do dia (C4).
  const [confirm, setConfirm] = useState<'mark' | 'remove' | null>(null)
  const existingMark = findMarkOnDate(d)
  const punchCount = countPunchesOnDate(d)
  // m21: avisa o formulário quando há algo digitado (para o aviso de
  // voltar sem salvar do NovoRegistro).
  useEffect(() => { onDirtyChange?.(note !== '' || d !== date) }, [note, d, date, onDirtyChange])
  function save() {
    // m15: data vazia não cria marca órfã (date:'').
    if (!d || Number.isNaN(parseDateKey(d).getTime())) { setError('Escolha a data da marcação.'); return }
    // M2: marcar um dia que já tem batidas zera o trabalhado — avisa antes.
    if (punchCount > 0 && !existingMark) { setConfirm('mark'); return }
    onSave({ date: d, kind, note: note || undefined })
  }
  return (
    <div className="card">
      <h3 style={{ marginTop: 0 }}>{MARK_LABEL[kind]} — {d ? fmtLongDate(d) : 'sem data'}</h3>
      <div className="field">
        <label>Data</label>
        <input type="date" value={d} onChange={(e) => setD(e.target.value)} />
      </div>
      <div className="field">
        <label>Observação (opcional)</label>
        <textarea value={note} maxLength={200} onChange={(e) => setNote(e.target.value)} placeholder="Observação" />
      </div>
      {error && <p className="warn">{error}</p>}
      <div className="row">
        <button className="btn" style={{ flex: 1 }} onClick={onCancel}>Cancelar</button>
        <button className="btn primary" style={{ flex: 1 }} onClick={save}>Salvar marcação</button>
      </div>
      {existingMark && (
        <button className="btn danger block" style={{ marginTop: 8 }} onClick={() => setConfirm('remove')}>Remover marcação</button>
      )}
      {confirm === 'mark' && (
        <div className="sheet center" role="dialog" aria-label="Marcar dia com batidas">
          <div className="sheetcard">
            <h3 style={{ margin: '0 0 8px' }}>Este dia já tem {punchCount} batida(s)</h3>
            <p className="muted">Marcar como {MARK_LABEL[kind]} vai zerar o trabalhado deste dia. Continuar mesmo assim?</p>
            <button className="btn danger block" onClick={() => { setConfirm(null); onSave({ date: d, kind, note: note || undefined }) }}>Sim, marcar mesmo assim</button>
            <button className="btn primary block" onClick={() => setConfirm(null)}>Não, voltar</button>
          </div>
        </div>
      )}
      {confirm === 'remove' && existingMark && (
        <div className="sheet center" role="dialog" aria-label="Remover marcação">
          <div className="sheetcard">
            <h3 style={{ margin: '0 0 8px' }}>Remover a marcação deste dia?</h3>
            <p className="muted">O dia volta a contar as batidas normalmente.</p>
            <button className="btn danger block" onClick={() => { setConfirm(null); onRemoveMark(d) }}>Sim, remover</button>
            <button className="btn primary block" onClick={() => setConfirm(null)}>Não, manter</button>
          </div>
        </div>
      )}
    </div>
  )
}

// ---------------------------------------------------------------------------
// Tela Hoje
// ---------------------------------------------------------------------------
function HojeScreen({
  store, viewedKey, onViewedKeyChange, onDeletePunch, onOpenForm, onEditPunch, onRemovePhoto, onAttachPhoto, onSaveSettings, onRemoveMark, onToggleDirectBreak,
}: {
  store: Store
  /** Dia que a tela Hoje está mostrando — controlado pelo App, não pela tela:
   * assim ele sobrevive ao formulário de registro e, ao salvar uma batida
   * num dia selecionado (ex.: ontem), a tela volta mostrando aquele dia. */
  viewedKey: string
  onViewedKeyChange: (key: string) => void
  onDeletePunch: (id: string) => void
  onOpenForm: (preset?: { type?: PunchType; date?: string }) => void
  onEditPunch: (p: Punch) => void
  onRemovePhoto: (id: string) => void
  onAttachPhoto: (id: string, photo: string) => void
  onSaveSettings: (s: Settings) => void
  /** Remove a marcação do dia exibido (C4). */
  onRemoveMark: (date: string) => void
  /** Marca/desmarca o dia como "Trabalhei direto sem intervalo" (1.0.31). */
  onToggleDirectBreak: (date: string) => void
}) {
  const { settings, punches, marks, directBreakDays } = store
  const [now, setNow] = useState(new Date())
  useEffect(() => {
    const t = setInterval(() => setNow(new Date()), 1000)
    return () => clearInterval(t)
  }, [])
  const setViewedKey = onViewedKeyChange
  const viewed = parseDateKey(viewedKey)
  const isToday = viewedKey === dateKey(now)
  const dayPunches = punches.filter((p) => p.date === viewedKey).sort((a, b) => toMinutes(a.time) - toMinutes(b.time))
  const mark = marks.find((m) => m.date === viewedKey)
  const folga = isFolga(viewed, settings)
  const beforeCount = isBeforeCountStart(viewedKey, settings)
  const expected = countsForBalance(viewed, settings) ? expectedMinutes(viewed, settings) : 0
  // Hoje: o período em aberto conta até o horário atual (entrada 05:24 às
  // 07:57 = 2:33 trabalhados). Em outros dias, o período aberto soma 0.
  // Dia antes do início da contagem: sem contagem ao vivo, carga 0 e saldo 0.
  // O cálculo considera o pareamento da meia-noite (C1).
  const calc = calcDayForDate(punches, viewedKey, expected, settings.toleranceMinutes, mark, isToday && !beforeCount ? now.getHours() * 60 + now.getMinutes() : undefined, beforeCount, minOvertimeOf(settings), settings.breakMinutes, directBreakDays.includes(viewedKey))
  // Dias passados mostram o saldo CONTADO (M5/M7): período aberto vale 0
  // até fechar (C3) e dia sem batida debita a carga (falta implícita).
  // O dia de hoje mostra o saldo ao vivo.
  const counted = !isToday && !beforeCount ? countedDay(punches, viewedKey, settings, now, mark, directBreakDays) : null
  const dayBalance = counted ? counted.balance : calc.balance
  const dayOvertime = counted ? counted.overtime : calc.overtime
  // Indenização de intervalo do dia (1.0.31, art. 71, § 4º): rubrica
  // separada, +50% em dinheiro, fora do saldo, do banco e das extras.
  const dayIndemnity = counted ? counted.indemnityMinutes : calc.indemnityMinutes
  // Limite mínimo de hora extra (1.0.27): extra descartado pelo limite,
  // para a notinha abaixo dos cartões do dia.
  const dayDiscarded = counted ? counted.discardedOvertime : calc.discardedOvertime
  const nextType = nextPunchType(dayPunches)
  /** Batida que o usuário pediu para apagar: abre o diálogo de confirmação
   * "Tem certeza que deseja apagar essa batida?" (1.0.22). Antes era em
   * dois toques ("Toque de novo para apagar"). */
  const [deleteTarget, setDeleteTarget] = useState<Punch | null>(null)
  const [viewPhoto, setViewPhoto] = useState<Punch | null>(null)
  const [attachTarget, setAttachTarget] = useState<string | null>(null)
  /** Confirmação para remover a marcação do dia (C4). */
  const [confirmRemoveMark, setConfirmRemoveMark] = useState(false)

  /** Aviso único da carga 12x36 (1.0.24): com carga 12:00 e intervalo de
   * 60 min, o máximo trabalhado é 11:00 e todo plantão fica -1:00. A carga
   * não é alterada sem o usuário pedir — o botão ajusta com um toque e o
   * aviso some (também some ao dispensar). */
  const [cargaNoticeDismissed, setCargaNoticeDismissed] = useState(() => {
    try { return localStorage.getItem(CARGA_NOTICE_KEY) === '1' } catch { return false }
  })
  const maxWorkedCarga = toMinutes(settings.expectedOut) - toMinutes(settings.expectedIn) - settings.breakMinutes
  // m12: o aviso vale para qualquer déficit da 12x36 (não só o caso exato
  // 12:00/60 min/11:00) — o botão ajusta para o máximo trabalhado real.
  const showCargaNotice = !cargaNoticeDismissed && settings.scale === '12x36' && settings.workdayMinutes > 0 && maxWorkedCarga >= 0 && maxWorkedCarga !== settings.workdayMinutes
  function dismissCargaNotice() {
    try { localStorage.setItem(CARGA_NOTICE_KEY, '1') } catch { /* ignora */ }
    setCargaNoticeDismissed(true)
  }

  // Botão voltar do Android: fecha o diálogo de apagar batida, o
  // visualizador de foto e a janela de origem da foto antes de qualquer
  // outra volta (o App volta de aba/tela quando este manipulador devolve
  // false).
  useEffect(() => registerAndroidBackHandler(() => {
    if (confirmRemoveMark) { setConfirmRemoveMark(false); return true }
    if (deleteTarget) { setDeleteTarget(null); return true }
    if (viewPhoto) { setViewPhoto(null); return true }
    if (attachTarget) { setAttachTarget(null); return true }
    return false
  }), [viewPhoto, attachTarget, deleteTarget, confirmRemoveMark])

  // Banco de horas (M5/M7): saldo inicial + soma dos saldos contados de
  // "Contagem começa em" (ou do registro mais antigo) até hoje — a mesma
  // regra do mês e do relatório: dia sem batida debita a carga, trabalho
  // em folga soma como extra, período aberto vale 0 até fechar. A
  // indenização de intervalo (1.0.31) NÃO entra no banco: é paga em
  // dinheiro, à parte.
  const bank = useMemo(() => {
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate())
    const from = bankStartDate(punches, marks, settings)
    return settings.initialBalanceMinutes + sumRange(punches, marks, settings, from, today, today, directBreakDays).balance
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [punches, marks, settings, directBreakDays, dateKey(now)])

  const subParts = [`Carga esperada hoje: ${fmtMinutes(expected)}`]
  if (beforeCount && settings.countFrom) {
    const [y, m, d] = settings.countFrom.split('-')
    subParts.push(`Dia antes do início da contagem (a contagem começa em ${d}/${m}/${y}): carga 0 e não entra no saldo.`)
  }
  if (folga && !mark && !beforeCount) subParts.push('folga automática da escala')
  if (!calc.complete && dayPunches.length > 0) subParts.push('período em andamento')
  if (mark) subParts.push(`dia marcado como ${MARK_LABEL[mark.kind]}`)
  if (directBreakDays.includes(viewedKey)) subParts.push('trabalhou direto sem intervalo')

  const moveDay = (delta: number) => setViewedKey(dateKey(addDays(viewed, delta)))

  return (
    <div>
      <div className="datenav">
        <button className="iconbtn" aria-label="Dia anterior" onClick={() => moveDay(-1)}>‹</button>
        <h2>{fmtDayNav(viewed)}</h2>
        <button className="iconbtn" aria-label="Próximo dia" onClick={() => moveDay(1)}>›</button>
      </div>
      {showCargaNotice && (
        <div className="card notice" role="note">
          <b>Sua carga horária não fecha</b>
          <p className="muted">Com entrada {settings.expectedIn}, intervalo de {settings.breakMinutes} min e saída {settings.expectedOut}, o máximo trabalhado é {fmtMinutes(maxWorkedCarga)} — mas a carga é {fmtMinutes(settings.workdayMinutes)}, então todo plantão fica {fmtMinutes(maxWorkedCarga - settings.workdayMinutes)}. Na escala 12x36, o intervalo fica dentro das 12h do plantão.</p>
          <button className="btn primary block" style={{ textAlign: 'center' }} onClick={() => { onSaveSettings({ ...settings, workdayMinutes: maxWorkedCarga, workdaySpanMinutes: maxWorkedCarga + settings.breakMinutes, customLoad: true }); dismissCargaNotice() }}>Ajustar carga para {fmtMinutes(maxWorkedCarga)}</button>
          <button className="btn block" style={{ textAlign: 'center' }} onClick={dismissCargaNotice}>Dispensar</button>
        </div>
      )}
      <div className="card center">
        <div className="small" style={{ letterSpacing: '.1em', color: '#0B5ED7', fontWeight: 700 }}>AGORA</div>
        <div className="clock">{pad(now.getHours())}:{pad(now.getMinutes())}:{pad(now.getSeconds())}</div>
        {/* O botão amarelo só aparece no dia de hoje: ele registra a hora
            atual. Em outros dias, o registro é manual, pelo botão "+". */}
        {isToday && (
          <button className="punchbtn" onClick={() => onOpenForm({ type: nextType, date: viewedKey })}>
            <FingerprintIcon size={24} /> Bater ponto · {PUNCH_LABEL[nextType]}
          </button>
        )}
        {calc.invalidSequence && (
          <p className="warn">Sequência de batidas fora do padrão. Corrija as batidas para o dia voltar a contar.</p>
        )}
        {mark && (
          <p className="muted">Dia marcado como {MARK_LABEL[mark.kind]}. <button className="linkbtn" type="button" onClick={() => setConfirmRemoveMark(true)}>Remover marcação</button></p>
        )}
        {confirmRemoveMark && mark && (
          <div className="sheet center" role="dialog" aria-label="Remover marcação">
            <div className="sheetcard">
              <h3 style={{ margin: '0 0 8px' }}>Remover a marcação deste dia?</h3>
              <p className="muted">O dia volta a contar as batidas normalmente.</p>
              <button className="btn danger block" onClick={() => { onRemoveMark(viewedKey); setConfirmRemoveMark(false) }}>Sim, remover</button>
              <button className="btn primary block" onClick={() => setConfirmRemoveMark(false)}>Não, manter</button>
            </div>
          </div>
        )}
      </div>

      <div className="tiles">
        <div className="tile"><div className="label">Trabalhado{calc.provisional ? ' · provisório' : ''}</div><div className="value">{fmtMinutes(calc.worked)}</div></div>
        <div className="tile"><div className="label">Saldo do dia</div><div className={`value${dayBalance < 0 ? ' red' : dayBalance > 0 ? ' green' : ''}`}>{dayBalance > 0 ? `+${fmtMinutes(dayBalance)}` : fmtMinutes(dayBalance)}</div></div>
        <div className="tile"><div className="label">Saldo total</div><div className={`value${bank < 0 ? ' red' : bank > 0 ? ' green' : ''}`}>{fmtMinutes(bank)}</div></div>
        <div className="tile"><div className="label">Horas extras</div><div className="value">{fmtMinutes(dayOvertime)}</div></div>
        {dayIndemnity > 0 && (
          <div className="tile"><div className="label">Indenização de intervalo (art. 71, § 4º)</div><div className="value">{fmtMinutes(dayIndemnity)}</div><div className="muted small">+50% em dinheiro, fora do banco</div></div>
        )}
      </div>
      {calc.provisional && (
        <p className="center muted">Trabalhado provisório — saldo do dia e hora extra só valem após a saída.</p>
      )}
      {calc.missingBreak && calc.complete && (
        <p className="center muted">Intervalo não batido — os {settings.breakMinutes} min foram descontados automaticamente do trabalhado, como se o intervalo tivesse sido tirado.</p>
      )}
      {calc.missingBreak && !calc.complete && dayPunches.length > 0 && (
        <p className="center muted">Intervalo ainda não batido — será descontado automaticamente ao fechar o dia.</p>
      )}
      {calc.breakStatus === 'worked-direct' && calc.complete && (
        <p className="center muted">Trabalhou direto sem intervalo — {fmtMinutes(calc.breakSuppressedMinutes)} suprimidos viram indenização (+50% em dinheiro), fora do banco e das horas extras.</p>
      )}
      {!mark && dayPunches.length > 0 && calc.breakStatus !== 'none' && (
        <p className="center"><button className="linkbtn" type="button" onClick={() => onToggleDirectBreak(viewedKey)}>{directBreakDays.includes(viewedKey) ? 'Desmarcar "trabalhei direto sem intervalo"' : 'Trabalhei direto sem intervalo'}</button></p>
      )}
      <p className="center muted">{subParts.join(' · ')}</p>
      {dayDiscarded > 0 && (
        <p className="center muted">{dayDiscarded} min de extra não contados (abaixo do limite de {settings.minOvertimeMinutes ?? 0} min)</p>
      )}

      <h3 style={{ margin: '8px 16px' }}>Batidas do dia</h3>

      {dayPunches.length === 0 && <p className="muted" style={{ margin: '0 16px 12px' }}>{isToday ? 'Nenhuma batida hoje ainda.' : 'Nenhuma batida neste dia.'}</p>}
      {dayPunches.map((p) => (
        <div key={p.id} className="punchrow">
          {p.photo ? (
            <button type="button" className="thumbbtn" aria-label="Ver foto da batida" onClick={() => setViewPhoto(p)}>
              <img className="thumb" src={p.photo} alt="" />
            </button>
          ) : <span className="nophoto" aria-hidden="true"><ClockIcon size={28} /></span>}
          <div className="info">
            <div><span className="time">{p.time}</span> <span className="type">{PUNCH_LABEL[p.type]}</span></div>
            {p.tag && <span className="tag">{p.tag}</span>}
            {p.note && <div className="muted small">{p.note}</div>}
            {p.location && <div className="muted small locline"><MapPinIcon size={14} /> {p.location}</div>}
          </div>
          <button className="iconbtn" aria-label={p.photo ? 'Ver foto' : 'Adicionar foto à batida'} onClick={() => {
            if (p.photo) setViewPhoto(p)
            else setAttachTarget(p.id)
          }}><CameraIcon size={20} /></button>
          <button className="iconbtn" aria-label="Editar batida" onClick={() => onEditPunch(p)}><PencilIcon size={20} /></button>
          <Menu label="Mais opções da batida" items={[
            { label: 'Apagar batida', danger: true, onClick: () => setDeleteTarget(p) },
          ]} />
        </div>
      ))}
      {deleteTarget && (
        <div className="sheet center" role="dialog" aria-label="Apagar batida" onClick={() => setDeleteTarget(null)}>
          <div className="sheetcard" onClick={(e) => e.stopPropagation()}>
            <h3 style={{ margin: '0 0 8px' }}>Tem certeza que deseja apagar essa batida?</h3>
            <p className="muted">{deleteTarget.time} · {PUNCH_LABEL[deleteTarget.type]}{deleteTarget.tag ? ` · ${deleteTarget.tag}` : ''}</p>
            <button className="btn danger block" onClick={() => { onDeletePunch(deleteTarget.id); setDeleteTarget(null) }}>Sim</button>
            <button className="btn primary block" onClick={() => setDeleteTarget(null)}>Não</button>
          </div>
        </div>
      )}
      {attachTarget && (
        <PhotoSourceSheet
          onPick={(f) => { const id = attachTarget; setAttachTarget(null); void downscalePhoto(f).then((url) => onAttachPhoto(id, url)) }}
          onClose={() => setAttachTarget(null)}
        />
      )}
      {viewPhoto && viewPhoto.photo && (
        <PhotoViewer
          photo={viewPhoto.photo}
          fileName={`ponto_${viewPhoto.type}_${viewPhoto.date}_${viewPhoto.time.replace(':', '')}.jpg`}
          onClose={() => setViewPhoto(null)}
          onRemove={() => { onRemovePhoto(viewPhoto.id); setViewPhoto(null) }}
        />
      )}
      {/* O "+" aparece na tela de qualquer dia (hoje, passado ou futuro),
          desde que não haja marcação de dia inteiro: abre o Novo registro
          já com a data do dia exibido, para o registro manual. Antes só
          aparecia no dia de hoje — e, vindo do calendário, não havia como
          registrar uma batida num dia passado. */}
      {!mark && (
        <button className="fab" aria-label="Bater ponto" onClick={() => onOpenForm({ type: nextType, date: viewedKey })}>+</button>
      )}
    </div>
  )
}

// ---------------------------------------------------------------------------
// Calendário mensal
// ---------------------------------------------------------------------------
function CalendarioScreen({ store, onOpenDay }: { store: Store; onOpenDay: (date: string) => void }) {
  const { settings, punches, marks, directBreakDays } = store
  const today = new Date()
  const [ym, setYm] = useState({ y: today.getFullYear(), m: today.getMonth() })
  const touchStart = useRef<{ x: number; y: number } | null>(null)
  // m16: depois de um deslize, o toque que o iniciou não abre o dia.
  const suppressClickRef = useRef(false)
  const swipeTimerRef = useRef<number | null>(null)

  const first = new Date(ym.y, ym.m, 1)
  const daysInMonth = new Date(ym.y, ym.m + 1, 0).getDate()
  const startDow = first.getDay()
  const cells: (Date | null)[] = [...Array<null>(startDow).fill(null)]
  for (let d = 1; d <= daysInMonth; d++) cells.push(new Date(ym.y, ym.m, d))

  // Totais do mês (M5/M7): a mesma regra do banco de horas e do relatório.
  const monthStart = new Date(ym.y, ym.m, 1)
  const monthEnd = new Date(ym.y, ym.m, daysInMonth)
  const todayDay = new Date(today.getFullYear(), today.getMonth(), today.getDate())
  const monthTotals = sumRange(punches, marks, settings, monthStart, monthEnd < todayDay ? monthEnd : todayDay, todayDay, directBreakDays)
  const monthWorked = monthTotals.worked
  const monthBalance = monthTotals.balance
  const monthOvertime = monthTotals.overtime
  // Indenização de intervalo no mês (1.0.31, art. 71, § 4º): total à parte,
  // +50% em dinheiro, nunca somado ao saldo nem às extras.
  const monthIndemnity = monthTotals.indemnity
  // "Dezembro 2026" — capitaliza só o mês (capitalize no CSS geraria "Dezembro De 2026").
  const monthName = `${first.toLocaleDateString('pt-BR', { month: 'long' }).replace(/^\w/, (c) => c.toUpperCase())} ${ym.y}`

  return (
    <div
      onTouchStart={(e) => { touchStart.current = { x: e.touches[0].clientX, y: e.touches[0].clientY }; suppressClickRef.current = false }}
      onTouchEnd={(e) => {
        const start = touchStart.current
        touchStart.current = null
        if (!start) return
        const dx = e.changedTouches[0].clientX - start.x
        const dy = e.changedTouches[0].clientY - start.y
        // m16: o deslize tem de ser mais horizontal que vertical — rolagem
        // com deriva para o lado não troca mais o mês sem querer. Depois
        // do deslize, o toque não abre o dia.
        if (Math.abs(dx) > 56 && Math.abs(dx) > Math.abs(dy)) {
          suppressClickRef.current = true
          if (swipeTimerRef.current) window.clearTimeout(swipeTimerRef.current)
          swipeTimerRef.current = window.setTimeout(() => { suppressClickRef.current = false }, 300)
          setYm((p) => {
            const d = new Date(p.y, p.m + (dx < 0 ? 1 : -1), 1)
            return { y: d.getFullYear(), m: d.getMonth() }
          })
        }
      }}
    >
      <div className="row between" style={{ margin: '0 16px 4px' }}>
        <button className="iconbtn" aria-label="Mês anterior" onClick={() => setYm((p) => { const d = new Date(p.y, p.m - 1, 1); return { y: d.getFullYear(), m: d.getMonth() } })}>‹</button>
        <h2 style={{ textTransform: 'capitalize', margin: 0 }}>{monthName}</h2>
        <button className="iconbtn" aria-label="Próximo mês" onClick={() => setYm((p) => { const d = new Date(p.y, p.m + 1, 1); return { y: d.getFullYear(), m: d.getMonth() } })}>›</button>
      </div>
      <p className="center muted small">Deslize para os lados para trocar de mês · toque num dia para ver as batidas</p>
      <div className="calendar">
        {WEEKDAYS_SHORT.map((w) => <div key={w} className="calhead">{w}</div>)}
        {cells.map((dt, i) => {
          if (!dt) return <div key={`e${i}`} />
          const key = dateKey(dt)
          const isToday = key === dateKey(today)
          const mark = marks.find((x) => x.date === key)
          const dayP = punches.filter((p) => p.date === key)
          const folga = isFolga(dt, settings)
          // Dia antes do início da contagem: apagado, sem bolinha, sem rótulo
          // de marcação e sem tempo trabalhado exibido — mas o selo "Folga"
          // continua aparecendo (apagado junto com o dia, pela opacidade da
          // classe .before), só para conferir as folgas da escala. Não conta
          // nada: dot continua 'nenhuma' e o calc já zera antes da contagem.
          const beforeCount = isBeforeCountStart(key, settings)
          const dot = beforeCount ? 'nenhuma' : dotColor(dt, today, settings, punches, mark, directBreakDays)
          const calc = calcDayForDate(punches, key, expectedMinutes(dt, settings), settings.toleranceMinutes, mark, undefined, beforeCount, minOvertimeOf(settings), settings.breakMinutes, directBreakDays.includes(key))
          const todayAbonado = isToday && mark && mark.kind !== 'falta' && !beforeCount
          // Folga automática sem batida: só o selo "Folga" — inclusive nos
          // dias antes da contagem (apagado). Com batida, mostra o
          // trabalhado e a bolinha, como na plataforma.
          const showFolgaBadge = folga && !mark && dayP.length === 0
          return (
            <button key={key} className={`daycell${isToday && !todayAbonado ? ' today' : ''}${todayAbonado ? ' todayAbonado' : ''}${beforeCount ? ' before' : ''}`} onClick={() => { if (suppressClickRef.current) return; onOpenDay(key) }}>
              <span>{dt.getDate()}</span>
              {showFolgaBadge ? (
                <span className="folga"><BedIcon size={11} /> Folga</span>
              ) : beforeCount ? null : mark ? (
                <span className="marklabel">{MARK_LABEL[mark.kind]}</span>
              ) : (
                <span className="worked">{dayP.length ? fmtMinutes(calc.worked) : ''}</span>
              )}
              {dot !== 'nenhuma' && (
                <span className="dot" style={{ background: dot === 'verde' ? 'var(--green)' : dot === 'vermelha' ? 'var(--red)' : dot === 'roxa' ? (isToday ? '#fff' : 'var(--purple-soft)') : '#1c1a17' }} />
              )}
            </button>
          )
        })}
      </div>

      <div className="tiles" style={{ marginTop: 12 }}>
        <div className="tile"><div className="label">Trabalhado no mês</div><div className="value">{fmtMinutes(monthWorked)}</div></div>
        <div className="tile"><div className="label">Saldo do mês</div><div className={`value${monthBalance < 0 ? ' red' : ''}`}>{fmtMinutes(monthBalance)}</div></div>
        <div className="tile"><div className="label">Extras no mês</div><div className="value">{fmtMinutes(monthOvertime)}</div></div>
        {monthIndemnity > 0 && (
          <div className="tile"><div className="label">Indenização de intervalo no mês (art. 71, § 4º)</div><div className="value">{fmtMinutes(monthIndemnity)}</div><div className="muted small">+50% em dinheiro, fora do banco</div></div>
        )}
      </div>
      <p className="muted small" style={{ margin: '0 16px' }}>
        Legenda: ponto verde = dia registrado corretamente, mesmo com saldo negativo (o saldo negativo é débito, não erro);
        vermelho = sequência inválida, período aberto em dia passado, falta ou falta de batida;
        preto = dia ainda sem batida; roxo = dia abonado (atestado, folga, férias ou feriado);
        “Folga” com ícone de cama = folga automática da escala, conforme a carga horária configurada — não conta como falta nem entra no saldo.
        Dias apagados, sem bolinha = antes do início da contagem (Contagem começa em), com carga 0 e fora do saldo.
      </p>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Relatório (espelho do mês + gráfico + CSV/Excel)
// ---------------------------------------------------------------------------
/** Escapa um valor para o CSV (separador ;): envolve em aspas quando tem
 * ;, aspas ou quebra de linha, e dobra as aspas (m20). */
function csvCell(v: string | number): string {
  const s = String(v)
  return /[;"\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
}

/** Exporta o relatório do mês em Excel (m20): sempre 3 abas (Batidas,
 * Marcações, Resumo) e nome datado — o mesmo no Relatório e em Ajustes.
 * A "Carga prevista" da aba Batidas é 0 antes do início da contagem. */
function exportReportExcel(store: Store, ym: { y: number; m: number }) {
  const { settings, punches, marks, directBreakDays } = store
  const today = new Date()
  const daysInMonth = new Date(ym.y, ym.m + 1, 0).getDate()
  const batidas = punches.map((p) => ({
    Data: p.date, 'Dia da semana': WEEKDAYS[parseDateKey(p.date).getDay()],
    'Tipo de batida': PUNCH_LABEL[p.type], Hora: p.time,
    'Carga prevista': fmtMinutes(isBeforeCountStart(p.date, settings) ? 0 : expectedMinutes(parseDateKey(p.date), settings)),
    Tag: p.tag || '', Localização: p.location || '', Descrição: p.note || '',
  }))
  const marcacoes = marks.map((m) => ({ Data: m.date, Marcação: MARK_LABEL[m.kind], Observação: m.note || '' }))
  const resumo: { Data: string; 'Dia da semana': string; Trabalhado: string; 'Carga prevista': string; 'Saldo do dia': string; 'Indenização de intervalo (art. 71, § 4º)': string; Marcação: string }[] = []
  for (let d = 1; d <= daysInMonth; d++) {
    const dt = new Date(ym.y, ym.m, d)
    const key = dateKey(dt)
    const mark = marks.find((x) => x.date === key)
    const c = countedDay(punches, key, settings, today, mark, directBreakDays)
    resumo.push({
      Data: key, 'Dia da semana': WEEKDAYS[dt.getDay()],
      Trabalhado: fmtMinutes(c.worked), 'Carga prevista': fmtMinutes(c.expected),
      'Saldo do dia': fmtMinutes(c.balance), 'Indenização de intervalo (art. 71, § 4º)': fmtMinutes(c.indemnityMinutes), Marcação: isBeforeCountStart(key, settings) ? 'Fora da contagem' : mark ? MARK_LABEL[mark.kind] : '',
    })
  }
  const wb = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(batidas), 'Batidas')
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(marcacoes), 'Marcações')
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(resumo), 'Resumo')
  XLSX.writeFile(wb, `orbita-relatorio-${ym.y}-${pad(ym.m + 1)}.xlsx`)
}

function RelatorioScreen({ store }: { store: Store }) {
  const { settings, punches, marks, directBreakDays } = store
  const today = new Date()
  const [ym, setYm] = useState({ y: today.getFullYear(), m: today.getMonth() })
  const daysInMonth = new Date(ym.y, ym.m + 1, 0).getDate()
  const rows: { key: string; label: string; worked: number; balance: number; expected: number; indemnity: number; mark: DayMark | undefined; punches: Punch[]; before: boolean }[] = []
  let daysWorked = 0, daysFolga = 0
  for (let d = 1; d <= daysInMonth; d++) {
    const dt = new Date(ym.y, ym.m, d)
    const key = dateKey(dt)
    const mark = marks.find((x) => x.date === key)
    const dayP = punches.filter((p) => p.date === key)
    const before = isBeforeCountStart(key, settings)
    // Linhas com o saldo CONTADO (M5/M7): o mesmo que entra nos totais.
    const c = countedDay(punches, key, settings, today, mark, directBreakDays)
    if (!before && diffDays(dt, today) <= 0 && c.expected === 0) daysFolga++
    if (dayP.length > 0) daysWorked++
    rows.push({ key, label: fmtShortDate(key), worked: c.worked, balance: c.balance, expected: c.expected, indemnity: c.indemnityMinutes, mark, punches: dayP, before })
  }
  // Totais (M5/M7): a mesma regra do banco de horas e do mês.
  const monthStart = new Date(ym.y, ym.m, 1)
  const monthEnd = new Date(ym.y, ym.m, daysInMonth)
  const todayDay = new Date(today.getFullYear(), today.getMonth(), today.getDate())
  const totals = sumRange(punches, marks, settings, monthStart, monthEnd < todayDay ? monthEnd : todayDay, todayDay, directBreakDays)
  const totWorked = totals.worked
  const totBalance = totals.balance
  const totOver = totals.overtime
  // Indenização de intervalo no mês (1.0.31, art. 71, § 4º): total à parte,
  // +50% em dinheiro, nunca somado ao saldo nem às extras.
  const totIndemnity = totals.indemnity
  const maxWorked = Math.max(60, ...rows.map((r) => r.worked))

  function exportExcel() {
    exportReportExcel(store, ym)
  }

  function exportCsv() {
    const head = 'Data;Dia da semana;Trabalhado;Carga prevista;Saldo do dia;Indenização de intervalo (art. 71, § 4º);Marcação;Batidas\n'
    const body = rows.map((r) => [
      r.key, WEEKDAYS[parseDateKey(r.key).getDay()], fmtMinutes(r.worked), fmtMinutes(r.expected),
      fmtMinutes(r.balance), fmtMinutes(r.indemnity), r.before ? 'Fora da contagem' : r.mark ? MARK_LABEL[r.mark.kind] : '',
      r.punches.map((p) => `${p.time} ${PUNCH_LABEL[p.type]}`).join(' | '),
    ].map(csvCell).join(';')).join('\n')
    download(`orbita-relatorio-${ym.y}-${pad(ym.m + 1)}.csv`, `\uFEFF${head}${body}`, 'text/csv;charset=utf-8')
  }

  return (
    <div>
      <div className="row between" style={{ margin: '0 16px 8px' }}>
        <button className="iconbtn" aria-label="Mês anterior" onClick={() => setYm((p) => { const d = new Date(p.y, p.m - 1, 1); return { y: d.getFullYear(), m: d.getMonth() } })}>‹</button>
        <h2 style={{ margin: 0 }}>{`${new Date(ym.y, ym.m, 1).toLocaleDateString('pt-BR', { month: 'long' }).replace(/^\w/, (c) => c.toUpperCase())} ${ym.y}`}</h2>
        <button className="iconbtn" aria-label="Próximo mês" onClick={() => setYm((p) => { const d = new Date(p.y, p.m + 1, 1); return { y: d.getFullYear(), m: d.getMonth() } })}>›</button>
      </div>
      <div className="tiles">
        <div className="tile"><div className="label">Trabalhado</div><div className="value">{fmtMinutes(totWorked)}</div></div>
        <div className="tile"><div className="label">Saldo</div><div className={`value${totBalance < 0 ? ' red' : ''}`}>{fmtMinutes(totBalance)}</div></div>
        <div className="tile"><div className="label">Extras</div><div className="value">{fmtMinutes(totOver)}</div></div>
        {totIndemnity > 0 && (
          <div className="tile"><div className="label">Indenização de intervalo (art. 71, § 4º)</div><div className="value">{fmtMinutes(totIndemnity)}</div><div className="muted small">+50% em dinheiro, fora do banco</div></div>
        )}
        <div className="tile"><div className="label">Empresa</div><div className="value" style={{ fontSize: 16 }}>{settings.companyName || '—'}</div></div>
        <div className="tile"><div className="label">Dias com batida</div><div className="value">{daysWorked}</div></div>
        <div className="tile"><div className="label">Dias de folga</div><div className="value">{daysFolga}</div></div>
      </div>
      <div className="card">
        <h3 style={{ marginTop: 0 }}>Horas por dia</h3>
        {rows.filter((r) => r.worked > 0).map((r) => (
          <div key={r.key} className="row" style={{ marginBottom: 6 }}>
            <span style={{ width: 34, fontSize: 12 }}>{r.key.slice(8)}/{r.key.slice(5, 7)}</span>
            <div style={{ flex: 1, background: 'var(--surface-muted)', borderRadius: 999, overflow: 'hidden' }}>
              <div className="bar" style={{ width: `${Math.round((r.worked / maxWorked) * 100)}%` }} />
            </div>
            <span style={{ width: 52, textAlign: 'right', fontSize: 13 }}>{fmtMinutes(r.worked)}</span>
          </div>
        ))}
        {rows.every((r) => r.worked === 0) && <p className="muted">Sem horas registradas neste mês.</p>}
      </div>
      <div className="card">
        <h3 style={{ marginTop: 0 }}>Espelho do mês</h3>
        <table className="report">
          <thead><tr><th>Dia</th><th>Trabalhado</th><th>Saldo</th><th>Indenização</th><th>Obs.</th></tr></thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.key}>
                <td>{r.label}</td>
                <td>{r.before ? '—' : fmtMinutes(r.worked)}</td>
                <td>{r.before ? '—' : fmtMinutes(r.balance)}</td>
                <td>{r.before ? '—' : fmtMinutes(r.indemnity)}</td>
                <td>{r.before ? 'Fora da contagem' : r.mark ? MARK_LABEL[r.mark.kind] : r.punches.map((p) => `${p.time} ${PUNCH_LABEL[p.type]}`).join(' · ')}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <button className="btn purple" style={{ marginTop: 12, width: '100%' }} onClick={exportCsv}>Exportar CSV do mês</button>
        <button className="btn" style={{ marginTop: 8, width: '100%' }} onClick={exportExcel}>Exportar relatório em Excel (.xlsx)</button>
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Ajustes — só 3 botões, em cartões com ícone, como na plataforma
// ---------------------------------------------------------------------------
function AjustesScreen({
  store, onEditSettings, onClearAll, onExportJson, onImportJson, onExportExcel, onAbout, onBack,
  onBuildBackupText, onApplyBackupText, onSettingsChange, onBackupDone, onAutoBackupCheck, requestedPanel, onRequestedPanelConsumed,
}: {
  store: Store
  onEditSettings: () => void
  onClearAll: () => void
  onExportJson: () => Promise<{ mode: string; fileName: string }>
  onImportJson: (file: File) => void
  onExportExcel: () => void
  onAbout: () => void
  onBack: () => void
  /** Monta o texto do backup JSON (mesmo do export local). */
  onBuildBackupText: () => Promise<string>
  /** Valida e aplica um texto de backup JSON, com confirmação. Na primeira
   * abertura a confirmação é pulada (opts.skipConfirm) — não há dados a perder. */
  onApplyBackupText: (text: string, opts?: { skipConfirm?: boolean }) => Promise<'applied' | 'cancelled' | 'invalid'>
  /** Troca as configurações (ex.: opção do backup automático). */
  onSettingsChange: (s: Settings) => void
  /** O usuário conectou ao Drive ou salvou um backup: zera o contador do
   * lembrete de backup (o App decide o que fazer com isso). */
  onBackupDone?: () => void
  /** O painel Backup abriu: o App verifica se o backup automático está
   * vencido e, se estiver, faz o upload sozinho. */
  onAutoBackupCheck?: () => void
  /** O App pediu para abrir um painel (ex.: o lembrete "Ir ao backup"). */
  requestedPanel?: 'backup' | null
  /** O painel pedido já foi aberto: o App pode limpar o pedido. */
  onRequestedPanelConsumed?: () => void
}) {
  const [panel, setPanel] = useState<'none' | 'backup' | 'apagar' | 'tutorial'>('none')
  const [confirmClear, setConfirmClear] = useState(false)
  const [exportMsg, setExportMsg] = useState('')
  const [exporting, setExporting] = useState(false)
  const fileRef = useRef<HTMLInputElement>(null)
  // Backup na nuvem: o e-mail vem da sessão em memória (drive.ts); a data
  // do último backup vem do que ficou guardado no aparelho. Ao fechar o
  // app a sessão some e é preciso conectar de novo — só e-mail e data
  // ficam guardados, nunca o token.
  const [cloudEmail, setCloudEmail] = useState<string | null>(() => getDriveEmail())
  const [cloudLastBackup, setCloudLastBackup] = useState<string | null>(() => loadDriveMeta().lastBackupAt)
  const [cloudMsg, setCloudMsg] = useState('')
  const [cloudBusy, setCloudBusy] = useState<'connect' | 'save' | 'restore' | 'disconnect' | null>(null)
  // Última conta Google que já conectou neste aparelho (guardada no
  // aparelho): mostrada quando a sessão não está ativa, para a pessoa
  // saber qual conta reconectar com um toque.
  const [lastDriveEmail, setLastDriveEmail] = useState<string | null>(() => loadDriveMeta().email)
  const [cloudReconnecting, setCloudReconnecting] = useState(false)
  // Popup "Backup interno": mostra o conteúdo da antiga seção "Backup dos
  // dados" (exportar/importar JSON) sem ocupar a tela principal do Backup.
  const [showLocalBackup, setShowLocalBackup] = useState(false)

  // O App pediu para abrir um painel (ex.: o lembrete "Ir ao backup"):
  // abre e avisa que o pedido foi atendido, para não abrir de novo.
  useEffect(() => {
    if (requestedPanel) { setPanel(requestedPanel); onRequestedPanelConsumed?.() }
  }, [requestedPanel]) // eslint-disable-line react-hooks/exhaustive-deps

  // Ao abrir o painel Backup, tenta reconectar ao Drive em silêncio (sem
  // abrir o seletor de contas): quem já conectou antes volta conectado.
  // Depois, o App verifica se o backup automático está vencido.
  const autoBackupCheckRef = useRef(onAutoBackupCheck)
  autoBackupCheckRef.current = onAutoBackupCheck
  useEffect(() => {
    if (panel !== 'backup') return
    let cancelled = false
    setLastDriveEmail(loadDriveMeta().email)
    setCloudLastBackup(loadDriveMeta().lastBackupAt)
    // M17: o backup automático precisa ser verificado mesmo quando a
    // sessão já está ativa — antes, o `return` mais abaixo pulava a
    // verificação, então ligar o automático com o Drive já conectado não
    // disparava nada até fechar e abrir o painel de novo. O efeito também
    // roda quando a configuração do automático muda durante a sessão.
    autoBackupCheckRef.current?.()
    if (getDriveEmail()) return
    setCloudReconnecting(true)
    void tryRestoreDriveSession().then((ok) => {
      if (cancelled) return
      setCloudReconnecting(false)
      if (ok) {
        setCloudEmail(getDriveEmail())
        setCloudLastBackup(loadDriveMeta().lastBackupAt)
      }
    })
    return () => { cancelled = true }
  }, [panel, store.settings.autoBackup, store.settings.lastAutoBackupAt]) // eslint-disable-line react-hooks/exhaustive-deps

  // Botão voltar do Android: fecha o popup "Backup interno" e depois volta
  // do painel aberto para a lista de Ajustes (o App volta para Hoje quando
  // este manipulador devolve false, com painel 'none').
  useEffect(() => registerAndroidBackHandler(() => {
    if (showLocalBackup) { setShowLocalBackup(false); return true }
    if (panel !== 'none') { setPanel('none'); return true }
    return false
  }), [showLocalBackup, panel])

  async function doExportJson() {
    setExporting(true)
    setExportMsg('')
    try {
      const r = await onExportJson()
      setExportMsg(r.mode === 'pasta'
        ? `Backup salvo como ${r.fileName}, dentro da subpasta Backup_Orbita da pasta que você escolheu — com tudo, incluindo as fotos.`
        : r.mode === 'compartilhar'
          ? `Backup salvo em Documentos/Backup_Orbita/${r.fileName}, com tudo, incluindo as fotos — use Compartilhar para guardar ou enviar o arquivo.`
          : `Backup JSON exportado como ${r.fileName}, com tudo, incluindo as fotos.`)
      onBackupDone?.()
    } catch (e) {
      // Cancelar o seletor / fechar o compartilhar não é erro.
      setExportMsg(isExportCancelled(e)
        ? 'Exportação cancelada — nenhum arquivo foi salvo.'
        : 'Não foi possível exportar o backup JSON.')
    } finally {
      setExporting(false)
    }
  }

  /** Data/hora do último backup na nuvem, no formato do aparelho. Se a
   * data vier inválida (o Drive não devolveu modifiedTime), mostra a
   * hora atual em vez de "Invalid Date". */
  function fmtCloudDate(iso: string): string {
    const d = new Date(iso)
    const ok = !Number.isNaN(d.getTime()) ? d : new Date()
    return ok.toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' })
  }

  function cloudErrorMessage(e: unknown): string {
    return e instanceof Error ? e.message : 'Não foi possível concluir. Tente de novo.'
  }

  async function doCloudConnect() {
    setCloudBusy('connect')
    setCloudMsg('')
    try {
      const email = await signInDrive()
      setCloudEmail(email)
      setLastDriveEmail(email)
      saveDriveMeta({ email, lastBackupAt: loadDriveMeta().lastBackupAt })
      setCloudMsg(`Conta Google conectada: ${email}.`)
      onBackupDone?.()
    } catch (e) {
      setCloudMsg(cloudErrorMessage(e))
    } finally {
      setCloudBusy(null)
    }
  }

  async function doCloudSave() {
    setCloudBusy('save')
    setCloudMsg('')
    try {
      // m19: um só upload por vez — o automático ou o menu não disputam o
      // mesmo envio com o botão manual.
      const result = await tryDriveUpload(async () => {
        if (!isDriveSignedIn()) throw new Error('Conecte sua conta Google primeiro.')
        const text = await onBuildBackupText()
        return uploadBackupToDrive(cloudBackupFileName(), text)
      })
      if (!result.ok) {
        setCloudMsg('Já há um backup em andamento. Aguarde concluir.')
        return
      }
      const r = result.value
      const savedAt = r.modifiedTime || new Date().toISOString()
      setCloudLastBackup(savedAt)
      const meta = loadDriveMeta()
      saveDriveMeta({ ...meta, lastBackupAt: savedAt })
      setCloudMsg(`Backup salvo no Google Drive em ${fmtCloudDate(r.modifiedTime)}.`)
      onBackupDone?.()
    } catch (e) {
      setCloudMsg(cloudErrorMessage(e))
    } finally {
      setCloudBusy(null)
    }
  }

  async function doCloudRestore() {
    setCloudBusy('restore')
    setCloudMsg('')
    try {
      if (!isDriveSignedIn()) {
        setCloudMsg('Conecte sua conta Google primeiro.')
        return
      }
      const found = await downloadLatestBackupFromDrive()
      if (!found) {
        setCloudMsg('Nenhum backup encontrado no Google Drive.')
        return
      }
      const result = await onApplyBackupText(found.text)
      if (result === 'applied') setCloudMsg(`Backup do Google Drive restaurado (de ${fmtCloudDate(found.modifiedTime)}).`)
      else if (result === 'cancelled') setCloudMsg('Restauração cancelada — nada foi alterado.')
      else setCloudMsg('O backup do Google Drive está inválido. Não foi restaurado.')
    } catch (e) {
      setCloudMsg(cloudErrorMessage(e))
    } finally {
      setCloudBusy(null)
    }
  }

  async function doCloudDisconnect() {
    setCloudBusy('disconnect')
    setCloudMsg('')
    try {
      await signOutDrive()
      setCloudEmail(null)
      const meta = loadDriveMeta()
      saveDriveMeta({ email: null, lastBackupAt: meta.lastBackupAt })
      setCloudMsg('Conta Google desconectada.')
    } finally {
      // Sem este reset (faltava até a 1.0.23), cloudBusy ficava preso em
      // 'disconnect' e o botão "Conectar conta Google" — que é
      // disabled={cloudBusy !== null} — não respondia mais até a tela remontar.
      setCloudBusy(null)
    }
  }

  if (panel === 'tutorial') {
    return (
      <div>
        <div className="topbar">
          <button className="iconbtn" aria-label="Voltar para o Backup" onClick={() => setPanel('backup')}><ArrowLeftIcon size={20} /></button>
          <h1>Como usar o backup</h1>
          <span style={{ width: 44 }} />
        </div>
        <div className="card">
          <h3 style={{ marginTop: 0 }}>1. O que o backup guarda</h3>
          <p className="muted">O backup em JSON guarda tudo: as configurações da empresa e da carga horária, todas as batidas (data, hora, tipo, tag, localização e descrição), as fotos das batidas e todas as marcações do dia. Ao importar, volta tudo exatamente como estava.</p>
          <h3>2. Backup na nuvem (Google Drive)</h3>
          <p className="muted">Em Ajustes → Backup, na seção “Backup na nuvem (Google Drive)”, toque em “Conectar conta Google” e escolha uma das contas Google do aparelho — é a mesma janelinha do WhatsApp, sem digitar e-mail nem senha. Na primeira vez, o Google pede para autorizar o acesso à pasta do Drive. Depois, “Salvar no Google Drive” guarda o backup na pasta reservada ao Órbita no seu Drive, e “Restaurar do Google Drive” traz de volta o backup mais recente — o aplicativo pede confirmação antes de substituir os dados. Cada pessoa usa o próprio Drive: o backup é seu, não do desenvolvedor. Quando você abre o aplicativo, ele reconecta sozinho à sua conta, sem pedir o login de novo; desconectar não apaga o backup que já está no seu Drive.</p>
          <h3>3. Backup interno (exportar e importar JSON)</h3>
          <p className="muted">Em Ajustes → Backup, toque em “Backup interno”. Para fazer o backup, toque em “Exportar backup JSON”: no aplicativo, o backup é salvo na pasta Documentos/Backup_Orbita do aparelho, com um nome como orbita-backup-2026-12-09.json, e abre a opção de compartilhar para você guardar ou enviar o arquivo. No navegador, abre um seletor para você escolher a pasta onde salvar: dentro dela, o Órbita cria sozinho uma subpasta chamada Backup_Orbita e guarda o arquivo lá. Se o seletor não aparecer, o arquivo é baixado com esse mesmo nome. Para restaurar, toque em “Importar backup JSON” e escolha o arquivo do backup. Importar substitui todos os dados atuais — o aplicativo pede confirmação antes — e restaura tudo, incluindo as fotos.</p>
          <h3>4. Backup automático</h3>
          <p className="muted">Em Ajustes → Backup, na seção “Backup automático”, escolha Desativado, Diariamente, Semanalmente ou Mensalmente. Com o aplicativo aberto, o Órbita salva o backup no Google Drive sozinho, no intervalo escolhido, sem você precisar tocar em nada. Precisa da conta Google conectada — se ela não estiver, o backup automático não acontece. Quando o backup automático termina, aparece um aviso no topo da tela, ao lado do logo do Órbita, confirmando que foi feito.</p>
          <h3>5. Quando fazer backup</h3>
          <p className="muted">Faça backup sempre antes de apagar os registros, antes de trocar de aparelho e de tempos em tempos, para não perder os seus registros. Guarde o arquivo num lugar seguro, como o Google Drive. Se o backup do Drive e o backup automático estiverem desativados, o Órbita mostra um lembrete algumas vezes por semana pedindo para você fazer backup.</p>
          <h3>6. Backup não é relatório</h3>
          <p className="muted">O Excel (.xlsx) é só um relatório para abrir e conferir — ele não serve como backup e não restaura os seus dados. Só o arquivo JSON restaura tudo.</p>
          <button className="btn" style={{ width: '100%' }} onClick={() => setPanel('backup')}>Voltar para o Backup</button>
        </div>
      </div>
    )
  }

  if (panel === 'backup') {
    const photoCount = store.punches.filter((p) => p.photo).length
    return (
      <div>
        <div className="topbar">
          <button className="iconbtn" aria-label="Voltar para os ajustes" onClick={() => setPanel('none')}><ArrowLeftIcon size={20} /></button>
          <h1>Backup</h1>
          <span style={{ width: 44 }} />
        </div>
        <div className="tiles stats3">
          <div className="tile"><div className="label">Batidas</div><div className="value">{store.punches.length}</div></div>
          <div className="tile"><div className="label">Marcações</div><div className="value">{store.marks.length}</div></div>
          <div className="tile"><div className="label">Fotos</div><div className="value">{photoCount}</div></div>
        </div>
        <p className="sectionlabel">Ajuda</p>
        <div className="card">
          <button className="btn block" onClick={() => setPanel('tutorial')}>Como usar o backup<small>Passo a passo de exportar, importar, backup automático e quando fazer backup.</small></button>
        </div>
        <p className="sectionlabel">Backup na nuvem (Google Drive)</p>
        <div className="card">
          <p className="muted">Salve o backup na pasta reservada ao Órbita no seu Google Drive e restaure em outro aparelho com a sua conta. Cada pessoa usa o próprio Drive — o backup é seu, não do desenvolvedor.</p>
          <p className="muted">{cloudEmail ? `Conectado como ${cloudEmail}.` : lastDriveEmail ? `Última conta: ${lastDriveEmail} — toque em Conectar para continuar.` : 'Nenhuma conta conectada.'}</p>
          {cloudReconnecting && <p className="muted">Reconectando à conta Google…</p>}
          {cloudLastBackup && <p className="muted">Último backup na nuvem: {fmtCloudDate(cloudLastBackup)}</p>}
          {cloudEmail && (
            <>
              <button className="btn purple block" onClick={() => void doCloudSave()} disabled={!cloudEmail || cloudBusy !== null}>{cloudBusy === 'save' ? <><span className="spinner small inline" />Salvando…</> : 'Salvar no Google Drive'}<small>Envia o backup JSON para a sua pasta do Drive.</small></button>
              <button className="btn block" onClick={() => void doCloudRestore()} disabled={!cloudEmail || cloudBusy !== null}>{cloudBusy === 'restore' ? <><span className="spinner small inline" />Restaurando…</> : 'Restaurar do Google Drive'}<small>Baixa o backup mais recente — pede confirmação.</small></button>
            </>
          )}
          {cloudEmail ? (
            <button className="btn block" onClick={() => void doCloudDisconnect()} disabled={cloudBusy !== null}>{cloudBusy === 'disconnect' ? <><span className="spinner small inline" />Desconectando…</> : 'Desconectar'}</button>
          ) : (
            <button className="btn purple block" onClick={() => void doCloudConnect()} disabled={cloudBusy !== null}>{cloudBusy === 'connect' ? <><span className="spinner small inline" />Conectando…</> : 'Conectar conta Google'}<small>Mostra as contas Google do aparelho para escolher.</small></button>
          )}
          {cloudMsg && <p className="muted">{cloudMsg}</p>}
        </div>
        <p className="sectionlabel">Backup automático</p>
        <div className="card">
          <p className="muted">Com o aplicativo aberto, o Órbita salva o backup no Google Drive sozinho, no intervalo escolhido. Precisa da conta Google conectada.</p>
          {([
            ['off', 'Desativado', 'Nenhum backup automático.'],
            ['daily', 'Diariamente', 'Salva sozinho uma vez por dia.'],
            ['weekly', 'Semanalmente', 'Salva sozinho uma vez por semana.'],
            ['monthly', 'Mensalmente', 'Salva sozinho uma vez por mês.'],
          ] as const).map(([v, t, d]) => (
            <button key={v} type="button" className={`radio-row${store.settings.autoBackup === v ? ' active' : ''}`} onClick={() => onSettingsChange({ ...store.settings, autoBackup: v })}>
              <span className="radio-circle">{store.settings.autoBackup === v && <span className="radio-dot" />}</span>
              <span>{t}<small>{d}</small></span>
            </button>
          ))}
          {store.settings.autoBackup !== 'off' && (
            <p className="muted">{store.settings.lastAutoBackupAt ? `Último backup automático: ${fmtCloudDate(store.settings.lastAutoBackupAt)}` : 'Ainda não foi feito nenhum backup automático.'}</p>
          )}
        </div>
        <p className="sectionlabel">Backup interno</p>
        <div className="card">
          <button className="btn block" onClick={() => setShowLocalBackup(true)}>Backup interno<small>Salvar e restaurar o backup no aparelho.</small></button>
        </div>
        <p className="sectionlabel">Relatório</p>
        <div className="card">
          <p className="muted">O Excel (.xlsx) é só um relatório para abrir e conferir — ele não serve como backup e não restaura os seus dados.</p>
          <button className="btn block" onClick={onExportExcel}>Exportar relatório em Excel (.xlsx)<small>Só para abrir e conferir — não é backup.</small></button>
        </div>
        {showLocalBackup && (
          <div className="sheet" role="dialog" aria-label="Backup interno" onClick={() => setShowLocalBackup(false)}>
            <div className="sheetcard" onClick={(e) => e.stopPropagation()}>
              <h3 style={{ margin: '0 0 8px' }}>Backup interno</h3>
              <p className="muted">Guarde uma cópia dos seus registros ou traga um backup de volta. O backup em JSON guarda tudo:</p>
              <ul className="muted" style={{ marginTop: 0, paddingLeft: 20 }}>
                <li>Configurações da empresa e da carga horária</li>
                <li>Todas as batidas (data, hora, tipo, tag, localização e descrição)</li>
                <li>As fotos das batidas</li>
                <li>Todas as marcações do dia</li>
              </ul>
              <p className="muted">Ao importar, volta tudo exatamente como estava.</p>
              <button className="btn purple block" onClick={() => void doExportJson()} disabled={exporting}>{exporting ? 'Exportando…' : 'Exportar backup JSON'}<small>Arquivo completo do banco de dados, incluindo fotos.</small></button>
              {exportMsg && <p className="muted">{exportMsg}</p>}
              <button className="btn block" onClick={() => fileRef.current?.click()}>Importar backup JSON<small>Substitui os dados atuais — pede confirmação.</small></button>
              <input ref={fileRef} type="file" accept="application/json,.json" hidden onChange={(e) => { const f = e.target.files?.[0]; if (f) void onImportJson(f); e.target.value = '' }} />
              <button className="btn" style={{ width: '100%', marginTop: 4 }} onClick={() => setShowLocalBackup(false)}>Fechar</button>
            </div>
          </div>
        )}
      </div>
    )
  }

  if (panel === 'apagar') {
    return (
      <div>
        <div className="topbar">
          <button className="iconbtn" aria-label="Voltar para os ajustes" onClick={() => setPanel('none')}><ArrowLeftIcon size={20} /></button>
          <h1>Apagar registros</h1>
          <span style={{ width: 44 }} />
        </div>
        <div className="card">
          <p><b>Apagar zera o aplicativo e não tem volta.</b> Apaga <b>tudo</b>: batidas, marcações e fotos <b>e também a configuração da empresa e da carga horária</b> (nome, cargo, escala, carga, horários previstos, tolerância, saldo inicial e “Contagem começa em”). Depois de apagar, o app volta para a tela inicial de configuração, como na primeira abertura.</p>
          <p className="warn"><b>Faça um backup antes de apagar, pois os dados apagados não podem ser recuperados.</b> Dá para fazer backup em JSON no aparelho ou no Google Drive.</p>
          <p className="muted">{store.punches.length} batida(s) · {store.marks.length} marcação(ões) guardadas.</p>
          <button className="btn primary block" onClick={() => setPanel('backup')}>Fazer backup<small>Abre a tela de Backup (JSON no aparelho ou Google Drive).</small></button>
          <button className="btn danger block" onClick={() => {
            if (confirmClear) { onClearAll(); setConfirmClear(false) }
            else setConfirmClear(true)
          }}>
            {confirmClear ? 'Toque de novo para apagar tudo' : 'Apagar todos os registros'}
          </button>
        </div>
      </div>
    )
  }

  // Tela principal dos Ajustes: barra própria com seta de voltar para Hoje,
  // como nos painéis (Backup, Apagar) — a barra inferior não tem mais Ajustes,
  // então a volta é por aqui.
  return (
    <div>
      <div className="topbar">
        <button className="iconbtn" aria-label="Voltar para Hoje" onClick={onBack}><ArrowLeftIcon size={20} /></button>
        <h1>Ajustes</h1>
        <span style={{ width: 44 }} />
      </div>
      <button className="ajrow" onClick={onEditSettings}>
        <span className="ajicon purple"><ClockIcon size={20} /></span>
        <span className="ajinfo"><b>Configurar carga horária</b><span>{store.settings.companyName ? `${store.settings.companyName} · Escala ${store.settings.scale} · ${store.settings.scale === 'manual' ? `${fmtMinutes(Math.min(...store.settings.weeklyMinutes))} a ${fmtMinutes(Math.max(...store.settings.weeklyMinutes))} por dia da semana` : `${fmtMinutes(store.settings.workdayMinutes)} por dia trabalhado`}` : 'Nome, cargo, escala e carga horária.'}</span></span>
        <span className="ajchev"><ChevronRightIcon size={20} /></span>
      </button>
      <button className="ajrow" onClick={() => setPanel('backup')}>
        <span className="ajicon purple"><DownloadIcon size={20} /></span>
        <span className="ajinfo"><b>Backup</b><span>Backup JSON completo (com fotos), backup no Google Drive e relatório em Excel</span></span>
        <span className="ajchev"><ChevronRightIcon size={20} /></span>
      </button>
      <button className="ajrow" onClick={() => setPanel('apagar')}>
        <span className="ajicon purple"><EraserIcon size={20} /></span>
        <span className="ajinfo"><b>Apagar registros</b><span>Apaga batidas, marcações, fotos e as configurações; volta para a tela inicial</span></span>
        <span className="ajchev"><ChevronRightIcon size={20} /></span>
      </button>
      <button className="ajrow" onClick={onAbout}>
        <span className="ajicon purple"><ClockIcon size={20} /></span>
        <span className="ajinfo"><b>Sobre o Órbita</b><span>Contato, política de privacidade e quem desenvolveu</span></span>
        <span className="ajchev"><ChevronRightIcon size={20} /></span>
      </button>
      <p className="center muted">{store.punches.length} batidas e {store.marks.length} marcações guardadas neste aparelho.</p>
    </div>
  )
}

/** Status do backup automático (1.0.21). */
type AutoBackupStatusValue = { kind: 'running' | 'done' | 'error'; text: string; detail?: string }

/** Indicador do backup automático na barra superior: fica ENTRE o logo e o
 * nome "Órbita" (esquerda) e o botão do menu (direita), como um elemento
 * inline da barra — não é popup flutuante e não cobre nada. Girando +
 * "Fazendo backup…" enquanto carrega; ✔ verde num círculo só com contorno
 * (sem fundo) + confirmação quando terminar; X vermelho + "Falha no
 * backup" + ℹ redondo clicável quando der erro. Tudo em SVG inline — nada
 * de emoji. */
function AutoBackupStatus({ status, onInfo, onDismiss }: {
  status: AutoBackupStatusValue
  onInfo: () => void
  onDismiss: () => void
}) {
  return (
    <div className="topbar-status" role="status">
      {status.kind === 'running' && (
        <>
          <span className="toast-icon"><span className="spinner small" /></span>
          <span className="toast-text">Fazendo backup…</span>
        </>
      )}
      {status.kind === 'done' && (
        <>
          <span className="status-ring small"><CheckIcon size={14} /></span>
          <span className="toast-text">{status.text}</span>
        </>
      )}
      {status.kind === 'error' && (
        <>
          <span className="status-ring small err"><XIcon size={14} /></span>
          <span className="toast-text">Falha no backup</span>
          <button className="toast-info" aria-label="O que aconteceu" onClick={onInfo}><InfoIcon size={20} /></button>
          <button className="toast-x" aria-label="Dispensar" onClick={onDismiss}><XIcon size={14} /></button>
        </>
      )}
    </div>
  )
}

// ---------------------------------------------------------------------------
// App principal — Órbita
// ---------------------------------------------------------------------------
type Tab = 'hoje' | 'calendario' | 'relatorio' | 'ajustes'

export default function App() {
  const [store, setStore] = useState<Store>(loadStore)
  const [tab, setTab] = useState<Tab>('hoje')
  const [editingSettings, setEditingSettings] = useState(false)
  /** Boas-vindas: só na primeira abertura (sem empresa configurada), antes do
   * formulário "Sua empresa". Depois de "Começar configuração" não volta a
   * aparecer; editar a empresa em Ajustes abre o formulário direto. */
  const [showWelcome, setShowWelcome] = useState(true)
  /** Primeira abertura: depois das boas-vindas vem a tela de restauração
   * ("Restaurar um backup?") antes do formulário "Sua empresa". Depois de
   * "Apagar registros" ela aparece de novo (o onClearAll reseta este
   * estado); editar a empresa em Ajustes nunca passa por ela. */
  const [showRestore, setShowRestore] = useState(true)
  /** Resumo do backup restaurado na primeira abertura: enquanto não for
   * null, mostra a tela "Backup restaurado" (etapa 3) em vez do app. */
  const [restoredSummary, setRestoredSummary] = useState<RestoredSummary | null>(null)
  /** Status do backup automático na barra superior (entre o logo e o menu).
   * Só aparece por causa do backup automático — os salvamentos manuais
   * mantêm as mensagens atuais da tela de Backup. */
  const [autoStatus, setAutoStatus] = useState<AutoBackupStatusValue | null>(null)
  const [autoStatusInfoOpen, setAutoStatusInfoOpen] = useState(false)
  const autoStatusTimerRef = useRef<number | null>(null)
  /** Lembrete de backup 3x por semana, na tela Hoje. */
  const [reminderVisible, setReminderVisible] = useState(false)
  /** O lembrete pediu para abrir o painel Backup dentro de Ajustes. */
  const [ajustesPanelRequest, setAjustesPanelRequest] = useState<'backup' | null>(null)
  const [screen, setScreen] = useState<'none' | 'sobre' | 'privacidade'>('none')
  const [form, setForm] = useState<{ date: string; time: string; type: PunchType; editing?: Punch | null; initialTab?: 'trabalho' | MarkKind } | null>(null)
  /** Dia que a tela Hoje está mostrando (null = hoje). Guardado aqui, no App,
   * para não se perder quando o formulário de registro abre e fecha: ao salvar
   * uma batida ou marcação num dia selecionado, a tela volta naquele dia. */
  const [viewedDay, setViewedDay] = useState<string | null>(null)
  useEffect(() => { saveStore(store) }, [store])

  // Botão voltar do Android (sistema): um único ouvinte, registrado uma
  // vez, que percorre a pilha de manipuladores (telas e popups) e, se
  // ninguém tratou o toque, aplica a volta padrão do App. O ref guarda
  // sempre a versão mais recente, para o ouvinte não enxergar estado
  // velho. Sem ouvinte, o Android sairia do app em qualquer tela.
  const androidBackRef = useRef<() => void>(() => {})
  androidBackRef.current = () => {
    for (let i = androidBackHandlers.length - 1; i >= 0; i--) {
      if (androidBackHandlers[i]()) return
    }
    // Nenhuma tela/popup tratou: volta padrão do App.
    if (form) { setForm(null); return }
    if (screen === 'privacidade') { setScreen('sobre'); return }
    if (screen === 'sobre') { setScreen('none'); return }
    if (editingSettings) { setEditingSettings(false); return }
    if (!configured) {
      // Primeira abertura: volta uma etapa (empresa → restaurar →
      // boas-vindas); nas boas-vindas, sai do app.
      if (!showWelcome && !showRestore) { setShowRestore(true); return }
      if (!showWelcome && showRestore) { setShowWelcome(true); return }
      void CapacitorApp.exitApp()
      return
    }
    if (tab === 'ajustes' || tab === 'calendario' || tab === 'relatorio') { setTab('hoje'); return }
    // Já em Hoje, sem nada aberto: comportamento padrão — sair do app.
    void CapacitorApp.exitApp()
  }
  useEffect(() => {
    if (!Capacitor.isNativePlatform()) return
    let handle: PluginListenerHandle | undefined
    let cancelled = false
    void CapacitorApp.addListener('backButton', () => { androidBackRef.current() }).then((h) => { if (!cancelled) handle = h })
    return () => { cancelled = true; handle?.remove() }
  }, [])

  // Botão voltar do Android: fecha o lembrete de backup e o diálogo de
  // informação do backup automático antes de qualquer outra volta.
  useEffect(() => registerAndroidBackHandler(() => {
    if (autoStatusInfoOpen) { setAutoStatusInfoOpen(false); setAutoStatus(null); return true }
    if (reminderVisible) { setReminderVisible(false); return true }
    return false
  }), [autoStatusInfoOpen, reminderVisible])

  /** Mostra o status do backup automático na barra superior. No sucesso,
   * some sozinho ~5 s depois (não na mesma hora); no erro, fica até o
   * usuário dispensar. */
  function showAutoStatus(s: AutoBackupStatusValue | null) {
    if (autoStatusTimerRef.current) { window.clearTimeout(autoStatusTimerRef.current); autoStatusTimerRef.current = null }
    setAutoStatus(s)
    if (s?.kind === 'done') {
      autoStatusTimerRef.current = window.setTimeout(() => setAutoStatus(null), 5000)
    }
  }

  /** Envia o backup ao Drive agora e mostra o status na barra superior
   * (Fazendo backup… → Backup feito às HH:MM / Falha no backup com ℹ).
   * Usado pelo backup automático (markAuto=true) e pelo "Fazer backup" do
   * menu (markAuto=false — não marca a data como backup automático, só
   * atualiza o último backup na nuvem). Devolve 'no-account' quando não há
   * conta nem a reconexão silenciosa conseguiu entrar, e 'busy' se já
   * houver um backup em andamento. */
  async function runDriveBackupNow(markAuto: boolean): Promise<'done' | 'error' | 'no-account' | 'busy'> {
    try {
      // m19: um só upload por vez — o botão manual de Ajustes não disputa
      // o mesmo envio com o automático ou o menu.
      const result = await tryDriveUpload(async () => {
        if (!isDriveSignedIn()) {
          const ok = await tryRestoreDriveSession()
          if (!ok) return 'no-account' as const
        }
        showAutoStatus({ kind: 'running', text: 'Fazendo backup…' })
        const text = await buildBackupJsonText()
        const r = await uploadBackupToDrive(cloudBackupFileName(), text)
        const savedAt = r.modifiedTime || new Date().toISOString()
        if (markAuto) {
          update((prev) => ({ ...prev, settings: { ...prev.settings, lastAutoBackupAt: savedAt } }))
        }
        const meta = loadDriveMeta()
        saveDriveMeta({ ...meta, lastBackupAt: savedAt })
        resetBackupReminder()
        const d = new Date(savedAt)
        showAutoStatus({ kind: 'done', text: `Backup feito às ${pad(d.getHours())}:${pad(d.getMinutes())}` })
        return 'done' as const
      })
      if (!result.ok) return 'busy'
      return result.value
    } catch (e) {
      const detail = e instanceof Error ? e.message : 'Não foi possível concluir. Tente de novo.'
      showAutoStatus({ kind: 'error', text: 'Falha no backup', detail })
      return 'error'
    }
  }

  /** Backup automático (1.0.21): só com o app aberto. Verifica se o
   * intervalo escolhido passou desde o último backup e, se passou e a
   * conta estiver conectada (após a reconexão silenciosa), salva sozinho
   * no Drive e mostra o status na barra superior. Nunca roda na primeira
   * abertura nem durante uma restauração. */
  async function runAutoBackupIfDue(): Promise<void> {
    if (!configured) return
    const mode = store.settings.autoBackup || 'off'
    if (mode === 'off') return
    const last = store.settings.lastAutoBackupAt || loadDriveMeta().lastBackupAt
    const intervalMs = mode === 'daily' ? 24 * 60 * 60 * 1000 : mode === 'weekly' ? 7 * 24 * 60 * 60 * 1000 : 30 * 24 * 60 * 60 * 1000
    if (last && Date.now() - new Date(last).getTime() < intervalMs) return
    await runDriveBackupNow(true)
  }

  /** "Fazer backup" do menu de 3 traços (1.0.22): faz o backup no Drive na
   * hora e mostra o status na barra superior. Sem conta (nem a reconexão
   * silenciosa conseguiu), vai para Ajustes → Backup para conectar. */
  async function runMenuBackup(): Promise<void> {
    if (!configured) return
    const result = await runDriveBackupNow(false)
    if (result === 'no-account') {
      setTab('ajustes')
      setAjustesPanelRequest('backup')
    }
  }

  /** Lembrete de backup (1.0.21): popup na tela Hoje, no máximo 3 vezes
   * por semana, quando o Drive não está conectado e o automático está
   * desligado. Nunca se o último backup do Drive tiver menos de 2 dias. */
  function maybeShowBackupReminder() {
    if (!configured || store.settings.autoBackup !== 'off') return
    if (isDriveSignedIn()) return
    const last = loadDriveMeta().lastBackupAt
    if (last && Date.now() - new Date(last).getTime() < 2 * 24 * 60 * 60 * 1000) return
    const today = dateKey(new Date())
    const rem = loadBackupReminder()
    if (rem.count >= 3 || rem.lastShownDate === today) return
    saveBackupReminder({ ...rem, count: rem.count + 1, lastShownDate: today })
    setReminderVisible(true)
  }

  // Abertura do app (1.0.21): tenta reconectar ao Drive em silêncio; depois
  // verifica o backup automático e agenda o lembrete de backup. Só no nativo
  // e só quando já configurado — na primeira abertura não há conta nem
  // automático para verificar.
  useEffect(() => {
    if (!Capacitor.isNativePlatform() || !configured) return
    let cancelled = false
    let reminderTimer: number | undefined
    void (async () => {
      await tryRestoreDriveSession()
      if (cancelled) return
      await runAutoBackupIfDue()
      if (cancelled) return
      reminderTimer = window.setTimeout(() => { if (!cancelled) maybeShowBackupReminder() }, 1500)
    })()
    return () => { cancelled = true; if (reminderTimer) window.clearTimeout(reminderTimer) }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const configured = store.settings.companyName.trim() !== ''

  function update(fn: (s: Store) => Store) { setStore((prev) => fn(prev)) }

  /** Monta o texto do backup JSON (o mesmo do backup local) e verifica que
   * é JSON válido antes de devolver. Usado pelo export local e pelo envio
   * ao Google Drive — é sempre o mesmo formato. */
  async function buildBackupJsonText(): Promise<string> {
    // Normaliza as fotos antes de montar o JSON: foto guardada como URL é
    // lida (fetch, com fallback via canvas) e vira base64; foto que não pode
    // ser lida segue com o valor original — nunca derruba a exportação.
    const punches = await Promise.all(store.punches.map(async (p) => (
      p.photo ? { ...p, photo: await photoToExportDataUrl(p.photo) } : p
    )))
    const payload = { app: 'orbita', version: 3, exportedAt: new Date().toISOString(), settings: store.settings, punches, marks: store.marks, directBreakDays: store.directBreakDays ?? [] }
    const text = JSON.stringify(payload, null, 2)
    // Verificação: o export só sai se o JSON gerado for válido.
    const check = JSON.parse(text) as { app?: string; version?: number; settings?: unknown; punches?: unknown[]; marks?: unknown[]; directBreakDays?: unknown[] }
    if (check.app !== 'orbita' || check.version !== 3 || !check.settings || !Array.isArray(check.punches) || !Array.isArray(check.marks) || !Array.isArray(check.directBreakDays)) {
      throw new Error('backup inválido')
    }
    return text
  }

  /** Exporta o backup JSON e verifica que ele é JSON válido antes de salvar:
   * monta {app: 'orbita', version: 3, exportedAt, settings, punches, marks, directBreakDays}
   * com as fotos em base64 e faz JSON.parse do texto gerado. O salvamento
   * em si é saveBackupText(): no app nativo grava em
   * Documentos/Backup_Orbita e abre o compartilhar (Filesystem + Share);
   * na web, seletor de pasta/arquivo e, por último, download comum.
   * Cancelar o seletor / o compartilhar não é erro (ExportCancelledError).
   * O modo usado é devolvido para a tela mostrar ao usuário. */
  async function exportJson(): Promise<{ mode: string; fileName: string }> {
    const text = await buildBackupJsonText()
    return saveBackupText(backupFileName(), text)
  }

  /** Valida um texto de backup JSON e, com confirmação, substitui os dados
   * atuais por ele. Usado pelo import local e pela restauração do Google
   * Drive — a confirmação é a mesma nos dois. Devolve 'applied' quando
   * aplicou, 'cancelled' quando o usuário desistiu na confirmação e
   * 'invalid' quando o texto não é um backup do Órbita. Na primeira
   * abertura (skipConfirm), não há confirmação: não há dados a perder. */
  async function applyBackupJsonText(text: string, opts?: { skipConfirm?: boolean }): Promise<'applied' | 'cancelled' | 'invalid'> {
    try {
      const raw = JSON.parse(text) as Record<string, unknown>
      if (!raw || typeof raw !== 'object') return 'invalid'
      // C2: o backup inteiro é validado antes de aplicar — uma batida
      // com hora inválida, uma marcação desconhecida ou uma escala
      // inválida não pode entrar e quebrar o app na próxima abertura.
      const data = validateBackupData(raw)
      if (!data) return 'invalid'
      if (!opts?.skipConfirm && !window.confirm('Importar este backup substitui todos os dados atuais. Continuar?')) return 'cancelled'
      setStore({
        settings: normalizeSettings(data.settings),
        punches: data.punches,
        marks: data.marks,
        directBreakDays: data.directBreakDays,
      })
      setTab('hoje')
      return 'applied'
    } catch {
      return 'invalid'
    }
  }

  async function importJson(file: File) {
    const result = await applyBackupJsonText(await file.text())
    if (result === 'applied') { resetBackupReminder(); alert('Backup JSON importado com tudo, incluindo as fotos.') }
    else if (result === 'invalid') alert('Não foi possível importar este arquivo. Verifique se é um backup JSON do Órbita.')
  }

  function exportExcelReport() {
    // m20: o mesmo relatório do mês da tela Relatório (3 abas, nome datado).
    const n = new Date()
    exportReportExcel(store, { y: n.getFullYear(), m: n.getMonth() })
  }

  // Backup restaurado na primeira abertura (etapa 3): o backup já foi
  // aplicado e o app está configurado, mas a confirmação aparece antes
  // de entrar em Hoje. Vem antes do bloco da primeira abertura para
  // aparecer mesmo que o backup não traga nome de empresa.
  if (restoredSummary) {
    return <RestoredScreen summary={restoredSummary} onDone={() => setRestoredSummary(null)} />
  }

  if (!configured || editingSettings) {
    if (!configured && showWelcome) {
      return <WelcomeScreen onStart={() => setShowWelcome(false)} />
    }
    if (!configured && showRestore) {
      return (
        <RestoreScreen
          onNew={() => setShowRestore(false)}
          onRestored={(s) => setRestoredSummary(s)}
          onApplyBackupText={applyBackupJsonText}
          onBack={() => setShowWelcome(true)}
        />
      )
    }
    return (
      <EmpresaScreen
        settings={store.settings}
        firstRun={!configured}
        onSave={(s) => { update((prev) => ({ ...prev, settings: s })); setEditingSettings(false) }}
        onBack={() => { if (!configured) setShowRestore(true); else setEditingSettings(false) }}
      />
    )
  }

  if (form) {
    return (
      <NovoRegistro
        settings={store.settings}
        initial={form}
        editing={form.editing}
        initialTab={form.initialTab}
        onCancel={() => setForm(null)}
        onSave={(p) => {
          update((prev) => ({
            ...prev,
            punches: form.editing
              ? prev.punches.map((x) => (x.id === p.id ? p : x))
              : [...prev.punches, p],
          }))
          // Volta para a tela do dia daquele registro — não para o dia de hoje.
          setViewedDay(p.date)
          setTab('hoje')
          setForm(null)
        }}
        onSaveMark={(m) => {
          update((prev) => ({ ...prev, marks: [...prev.marks.filter((x) => x.date !== m.date), m] }))
          setViewedDay(m.date)
          setTab('hoje')
          setForm(null)
        }}
        findMarkOnDate={(date) => store.marks.find((x) => x.date === date) ?? null}
        onRemoveMark={(date) => update((prev) => ({ ...prev, marks: prev.marks.filter((x) => x.date !== date) }))}
        countPunchesOnDate={(date) => store.punches.filter((p) => p.date === date).length}
      />
    )
  }

  const openForm = (preset?: { type?: PunchType; date?: string }) => {
    const n = new Date()
    const date = preset?.date || dateKey(n)
    const todayP = store.punches.filter((p) => p.date === date)
    setForm({
      date,
      time: date === dateKey(n) ? `${pad(n.getHours())}:${pad(n.getMinutes())}` : '08:00',
      type: preset?.type ?? nextPunchType(todayP),
    })
  }

  if (screen === 'sobre') {
    return <SobreScreen onOpenPrivacy={() => setScreen('privacidade')} onBack={() => setScreen('none')} />
  }
  if (screen === 'privacidade') {
    return <PoliticaPrivacidade onBack={() => setScreen('sobre')} />
  }

  // Com os Ajustes abertos, esconde a barra superior global e a navegação
  // inferior: a tela de Ajustes (e os painéis Backup, Apagar e tutorial)
  // tem a sua própria barra com seta de voltar e é a única no topo — igual
  // a Sobre e a Configurar carga horária. Antes, as duas barras sticky se
  // sobrepunham ao rolar e cortavam o botão.
  const inAjPanel = tab === 'ajustes'

  return (
    <div className="app">
      {!inAjPanel && <TopBar onAbout={() => setScreen('sobre')} onAjustes={() => setTab('ajustes')} onBackup={() => void runMenuBackup()} status={autoStatus ? <AutoBackupStatus status={autoStatus} onInfo={() => setAutoStatusInfoOpen(true)} onDismiss={() => { setAutoStatus(null); setAutoStatusInfoOpen(false) }} /> : undefined} />}

      {tab === 'hoje' && (
        <HojeScreen
          store={store}
          viewedKey={viewedDay || dateKey(new Date())}
          onViewedKeyChange={setViewedDay}
          onDeletePunch={(id) => update((prev) => ({ ...prev, punches: prev.punches.filter((p) => p.id !== id) }))}
          onOpenForm={openForm}
          onEditPunch={(p) => setForm({ date: p.date, time: p.time, type: p.type, editing: p })}
          onRemovePhoto={(id) => update((prev) => ({ ...prev, punches: prev.punches.map((p) => (p.id === id ? { ...p, photo: undefined } : p)) }))}
          onAttachPhoto={(id, photo) => update((prev) => ({ ...prev, punches: prev.punches.map((p) => (p.id === id ? { ...p, photo } : p)) }))}
          onSaveSettings={(s) => update((prev) => ({ ...prev, settings: s }))}
          onRemoveMark={(date) => update((prev) => ({ ...prev, marks: prev.marks.filter((x) => x.date !== date) }))}
          onToggleDirectBreak={(date) => update((prev) => {
            // 1.0.31: marca/desmarca o dia como "Trabalhei direto sem
            // intervalo" — só uma exceção por dia, editável; o padrão
            // continua sendo o desconto automático do intervalo.
            const days = prev.directBreakDays ?? []
            return { ...prev, directBreakDays: days.includes(date) ? days.filter((x) => x !== date) : [...days, date] }
          })}
        />
      )}
      {tab === 'calendario' && <CalendarioScreen store={store} onOpenDay={(date) => { setViewedDay(date); setTab('hoje') }} />}
      {tab === 'relatorio' && <RelatorioScreen store={store} />}
      {tab === 'ajustes' && (
        <AjustesScreen
          store={store}
          onEditSettings={() => setEditingSettings(true)}
          onClearAll={() => {
            // m22: apagar tudo zera o app — dia exibido, boas-vindas e os
            // metas do Drive, do lembrete e do aviso de carga voltam ao
            // zero, e a conta do Drive é desconectada.
            update(() => ({ settings: { ...DEFAULT_SETTINGS }, punches: [], marks: [], directBreakDays: [] }))
            setEditingSettings(false)
            setTab('hoje')
            setViewedDay(null)
            setShowWelcome(true)
            setShowRestore(true)
            setRestoredSummary(null)
            setReminderVisible(false)
            setAutoStatus(null)
            try {
              localStorage.removeItem('orbita-drive-v1')
              localStorage.removeItem('orbita-backup-reminder-v1')
              localStorage.removeItem('orbita-carga-11-aviso-v1')
            } catch { /* ignora */ }
            void signOutDrive().catch(() => { /* ignora */ })
          }}
          onExportJson={exportJson}
          onImportJson={(f) => void importJson(f)}
          onExportExcel={exportExcelReport}
          onBuildBackupText={buildBackupJsonText}
          onApplyBackupText={applyBackupJsonText}
          onSettingsChange={(s) => update((prev) => ({ ...prev, settings: s }))}
          onBackupDone={() => resetBackupReminder()}
          onAutoBackupCheck={() => void runAutoBackupIfDue()}
          requestedPanel={ajustesPanelRequest}
          onRequestedPanelConsumed={() => setAjustesPanelRequest(null)}
          onAbout={() => setScreen('sobre')}
          onBack={() => setTab('hoje')}
        />
      )}

      {!inAjPanel && <nav className="nav">
        <button className={tab === 'hoje' ? 'active' : ''} onClick={() => setTab('hoje')}><span className="ic"><FingerprintIcon size={22} /></span>Hoje</button>
        <button className={tab === 'calendario' ? 'active' : ''} onClick={() => setTab('calendario')}><span className="ic"><CalendarIcon size={22} /></span>Calendário</button>
        <button className={tab === 'relatorio' ? 'active' : ''} onClick={() => setTab('relatorio')}><span className="ic"><BarChartIcon size={22} /></span>Relatório</button>
      </nav>}
      {autoStatusInfoOpen && autoStatus?.kind === 'error' && (
        <div className="sheet center" role="dialog" aria-label="Falha no backup automático" onClick={() => { setAutoStatusInfoOpen(false); setAutoStatus(null) }}>
          <div className="sheetcard" onClick={(e) => e.stopPropagation()}>
            <h3 style={{ margin: '0 0 8px' }}>Falha no backup</h3>
            <p className="muted">{autoStatus.detail || 'Não foi possível concluir o backup automático.'}</p>
            <button className="btn primary block" style={{ textAlign: 'center' }} onClick={() => { setAutoStatusInfoOpen(false); setAutoStatus(null) }}>Fechar</button>
          </div>
        </div>
      )}
      {reminderVisible && tab === 'hoje' && (
        <div className="sheet center" role="dialog" aria-label="Lembrete de backup" onClick={() => setReminderVisible(false)}>
          <div className="sheetcard" onClick={(e) => e.stopPropagation()}>
            <h3 style={{ margin: '0 0 8px' }}>Proteja seus registros</h3>
            <p className="muted">Seus registros só existem neste aparelho. Conecte ao Google Drive e faça backup para não perder suas informações ao trocar de aparelho.</p>
            <button className="btn primary block" style={{ textAlign: 'center' }} onClick={() => { setReminderVisible(false); setTab('ajustes'); setAjustesPanelRequest('backup') }}>Ir ao backup</button>
            <button className="btn block" style={{ textAlign: 'center' }} onClick={() => setReminderVisible(false)}>Cancelar</button>
          </div>
        </div>
      )}
    </div>
  )
}
