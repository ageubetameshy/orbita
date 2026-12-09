import { useEffect, useMemo, useRef, useState } from 'react'
import * as XLSX from 'xlsx'
import {
  addDays, calcDay, countsForBalance, dateKey, DEFAULT_SETTINGS, diffDays, dotColor,
  expectedMinutes, fmtHHMM, fmtLongDate, fmtMinutes, fmtShortDate, isBeforeCountStart, isFolga, MARK_LABEL,
  nextPunchType, pad, parseDateKey, PUNCH_LABEL, rtlMinutes, suggestions, toMinutes,
  uid, WEEKDAYS, WEEKDAYS_SHORT,
} from './ponto'
import type { DayMark, MarkKind, Punch, PunchType, Scale, Settings } from './ponto'

const LS_KEY = 'punch-in-v1'

interface Store {
  settings: Settings
  punches: Punch[]
  marks: DayMark[]
}

function loadStore(): Store {
  try {
    const raw = localStorage.getItem(LS_KEY)
    if (raw) {
      const p = JSON.parse(raw) as Store
      return { settings: { ...DEFAULT_SETTINGS, ...p.settings }, punches: p.punches || [], marks: p.marks || [] }
    }
  } catch { /* ignora backup corrompido e começa zerado */ }
  return { settings: { ...DEFAULT_SETTINGS }, punches: [], marks: [] }
}

function saveStore(s: Store) {
  localStorage.setItem(LS_KEY, JSON.stringify(s))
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

/** Campo de hora com digitação da direita para a esquerda (1 -> 0:01, 1200 -> 12:00). */
function RtlTimeField({ label, value, onChange, hint }: { label: string; value: number; onChange: (min: number) => void; hint?: string }) {
  return (
    <div className="field">
      <label>{label}</label>
      <input
        inputMode="numeric"
        value={fmtHHMM(value)}
        onChange={(e) => {
          onChange(rtlMinutes(e.target.value.replace(/\D/g, '')))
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
        <div className="pop">
          {items.map((it) => (
            <button key={it.label} style={it.danger ? { color: 'var(--red)' } : undefined} onClick={() => { setOpen(false); it.onClick() }}>
              {it.label}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

/** Barra superior da plataforma: hambúrguer à esquerda, avatar no centro, ⋯ à direita. */
function TopBar({ onSettings, onAbout }: { onSettings: () => void; onAbout: () => void }) {
  const [open, setOpen] = useState(false)
  return (
    <div className="topbar">
      <div className="menu">
        <button className="iconbtn" aria-label="Menu" onClick={() => setOpen((o) => !o)}>☰</button>
        {open && (
          <div className="pop" style={{ left: 0, right: 'auto' }}>
            <button onClick={() => { setOpen(false); onSettings() }}>Configurar carga horária</button>
            <button onClick={() => { setOpen(false); onAbout() }}>Sobre o Órbita</button>
          </div>
        )}
      </div>
      <h1>Órbita</h1>
      <Menu label="Mais opções" items={[
        { label: 'Configurar carga horária', onClick: onSettings },
        { label: 'Sobre o Órbita', onClick: onAbout },
      ]} />
    </div>
  )
}

/** Visualizador de foto em tela cheia, com Baixar e Remover imagem. */
function PhotoViewer({ photo, fileName, onClose, onRemove }: { photo: string; fileName: string; onClose: () => void; onRemove: () => void }) {
  const [confirmRemove, setConfirmRemove] = useState(false)
  return (
    <div className="photoviewer" role="dialog" aria-label="Visualização da foto">
      <button className="iconbtn pvclose" aria-label="Fechar" onClick={onClose}>✕</button>
      <img src={photo} alt="Foto do ponto" />
      <div className="pvbuttons">
        <button className="btn" onClick={() => downloadDataUrl(photo, fileName)}>⬇ Baixar</button>
        <button className="btn danger" onClick={() => {
          if (confirmRemove) { onRemove(); onClose() }
          else setConfirmRemove(true)
        }}>
          {confirmRemove ? 'Toque de novo para remover' : '🗑 Remover imagem'}
        </button>
        <button className="btn" onClick={onClose}>Fechar</button>
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Tela "Sua empresa" — configuração inicial e edição (Ajustes -> Carga horária)
// ---------------------------------------------------------------------------
function EmpresaScreen({ settings, onSave, firstRun }: { settings: Settings; onSave: (s: Settings) => void; firstRun?: boolean }) {
  const [s, setS] = useState<Settings>(settings)
  const [error, setError] = useState('')
  const set = <K extends keyof Settings>(k: K, v: Settings[K]) => setS((p) => ({ ...p, [k]: v }))
  const week = [...s.weeklyMinutes]
  const setWeek = (i: number, min: number) => { week[i] = min; set('weeklyMinutes', week) }

  function save() {
    if (!s.companyName.trim()) { setError('Informe o nome da empresa.'); return }
    // 6x1 e 12x36 precisam de um dia de referência para alternar trabalho/folga:
    // sem ele, todos os dias virariam dia de trabalho e a folga automática nunca apareceria.
    const anchor = (s.scale === '6x1' || s.scale === '12x36') && !s.anchorDate ? dateKey(new Date()) : s.anchorDate
    onSave({ ...s, companyName: s.companyName.trim(), anchorDate: anchor })
  }

  return (
    <div className="app">
      <div className="topbar">
        <span style={{ width: 44 }} />
        <h1>Órbita</h1>
        {!firstRun ? <Menu label="Mais opções" items={[{ label: 'Voltar para os ajustes', onClick: () => onSave(s) }]} /> : <span style={{ width: 44 }} />}
      </div>
      <div className="setup">
        <h2>Sua empresa</h2>
        <p className="muted">{firstRun ? 'Antes de começar, configure sua empresa e sua carga horária.' : 'Nome, cargo e carga horária desta empresa.'}</p>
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
              <button key={v} type="button" className={`scalecard${s.scale === v ? ' active' : ''}`} onClick={() => set('scale', v)}>
                <b>{t}</b><span>{d}</span>
              </button>
            ))}
          </div>
        </div>

        {s.scale === 'manual' ? (
          <>
            <h3>Carga horária por dia da semana</h3>
            <p className="muted">Digite no formato 8:00. Use 0:00 nos dias de folga.</p>
            {[1, 2, 3, 4, 5, 6, 0].map((dow) => (
              <RtlTimeField key={dow} label={WEEKDAYS[dow]} value={week[dow]} onChange={(m) => setWeek(dow, m)} />
            ))}
          </>
        ) : (
          <>
            <RtlTimeField label="Carga horária do dia de trabalho (H:MIN)" value={s.workdayMinutes} onChange={(m) => set('workdayMinutes', m)} hint={`Equivale a ${fmtMinutes(s.workdayMinutes)} por dia trabalhado.`} />
            {(s.scale === '6x1' || s.scale === '12x36') && (
              <div className="field">
                <label>Dia de trabalho de referência</label>
                <input type="date" value={s.anchorDate || dateKey(new Date())} onChange={(e) => set('anchorDate', e.target.value || null)} />
                <div className="muted small">A escala alterna a partir deste dia de trabalho. Se não escolher, vale o dia de hoje.</div>
              </div>
            )}
          </>
        )}

        <h3>Horários previstos</h3>
        <p className="muted">Aparecem como sugestões na tela do dia.</p>
        <div className="field">
          <label>Entrada prevista</label>
          <input type="time" value={s.expectedIn} onChange={(e) => set('expectedIn', e.target.value)} />
        </div>
        <div className="field">
          <label>Intervalo previsto</label>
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
        <div className="field">
          <label>Intervalo (min)</label>
          <input type="number" value={s.breakMinutes} onChange={(e) => set('breakMinutes', Number(e.target.value) || 0)} />
        </div>
        <div className="field">
          <label>Tolerância (min)</label>
          <input type="number" value={s.toleranceMinutes} onChange={(e) => set('toleranceMinutes', Number(e.target.value) || 0)} />
        </div>
        <p className="muted">Entrada prevista e intervalo geram as sugestões de batidas do dia. O saldo do dia é trabalhado menos a carga esperada; a tolerância fica registrada na configuração.</p>
        <RtlTimeField label="Saldo inicial do banco de horas (H:MIN, use - para negativo)" value={Math.abs(s.initialBalanceMinutes)} onChange={(m) => set('initialBalanceMinutes', s.initialBalanceMinutes < 0 ? -m : m)} />
        <div className="field">
          <label>Contagem começa em (opcional)</label>
          <div className="row">
            <input type="date" value={s.countFrom || ''} onChange={(e) => set('countFrom', e.target.value || null)} style={{ flex: 1 }} />
            {s.countFrom && <button className="btn" type="button" onClick={() => set('countFrom', null)}>Limpar</button>}
          </div>
          <div className="muted small">Dias antes desta data ficam com carga 0 e não entram no saldo.</div>
        </div>
        {error && <p className="warn">{error}</p>}
        <button className="punchbtn" onClick={save}>{firstRun ? 'Concluir' : 'Salvar'}</button>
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
  initial, editing, initialTab, onCancel, onSave, onSaveMark,
}: {
  settings: Settings
  initial: { date: string; time: string; type: PunchType }
  editing?: Punch | null
  initialTab?: 'trabalho' | MarkKind
  onCancel: () => void
  onSave: (p: Punch) => void
  onSaveMark: (m: DayMark) => void
}) {
  const [tab, setTab] = useState<'trabalho' | MarkKind>(initialTab || 'trabalho')
  const [date, setDate] = useState(editing?.date || initial.date)
  const [time, setTime] = useState(editing?.time || initial.time)
  const [type, setType] = useState<PunchType>(editing?.type || initial.type)
  const [nextDay, setNextDay] = useState(false)
  const [tag, setTag] = useState(editing?.tag || '')
  const [location, setLocation] = useState(editing?.location || '')
  const [coords, setCoords] = useState<{ lat: number; lng: number } | null>(
    editing?.lat != null && editing?.lng != null ? { lat: editing.lat, lng: editing.lng } : null,
  )
  const [locating, setLocating] = useState(false)
  const [note, setNote] = useState(editing?.note || '')
  const [photo, setPhoto] = useState<string | undefined>(editing?.photo)
  const [showTagInfo, setShowTagInfo] = useState(false)
  const [viewPhoto, setViewPhoto] = useState(false)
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

  async function getLocation() {
    if (!navigator.geolocation) return
    setLocating(true)
    navigator.geolocation.getCurrentPosition(
      (pos) => { setCoords({ lat: pos.coords.latitude, lng: pos.coords.longitude }); setLocating(false) },
      () => setLocating(false),
      { enableHighAccuracy: true, timeout: 10000 },
    )
  }

  async function onPhoto(file: File | undefined) {
    if (!file) return
    setPhoto(await fileToDataUrl(file))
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
        <button className="iconbtn" aria-label="Voltar" onClick={onCancel}>←</button>
        <h1>{editing ? 'Editar batida' : 'Novo registro'}</h1>
        <Menu label="Mais opções" items={[
          { label: 'Voltar', onClick: onCancel },
          { label: 'Restaurar valores', onClick: () => { setTime(initial.time); setDate(initial.date); setType(initial.type); setTag(''); setNote(''); setPhoto(editing?.photo) } },
        ]} />
      </div>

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
            <label className="btn" style={{ cursor: 'pointer' }}>
              {photo ? 'Trocar foto' : 'Anexar foto'}
              <input type="file" accept="image/*" capture="environment" hidden onChange={(e) => void onPhoto(e.target.files?.[0])} />
            </label>
          </div>
          {photo && (
            <div className="row" style={{ marginBottom: 12 }}>
              <button type="button" onClick={() => setViewPhoto(true)} style={{ border: 'none', background: 'none', padding: 0 }}>
                <img src={photo} alt="Foto do ponto — toque para ampliar" style={{ width: 64, height: 64, objectFit: 'cover', borderRadius: 12, display: 'block' }} />
              </button>
              <button className="btn" onClick={() => setPhoto(undefined)}>✕ Remover foto</button>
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
              <button className="iconbtn" aria-label="O que é uma tag?" onClick={() => setShowTagInfo((v) => !v)}>ⓘ</button>
            </div>
            {showTagInfo && <div className="muted small">A tag identifica o tipo de batida (ex.: Plantão) e aparece na lista do dia e no backup.</div>}
          </div>
          <button className="btn" onClick={getLocation} disabled={locating} style={{ width: '100%', marginBottom: 10 }}>
            📍 {locating ? 'Obtendo localização…' : coords ? `Localização obtida (${coords.lat.toFixed(5)}, ${coords.lng.toFixed(5)})` : 'Obter localização'}
          </button>
          <div className="field">
            <input value={location} onChange={(e) => setLocation(e.target.value)} placeholder="Nome do local (opcional) — ex.: Hospital, recepção" />
          </div>
          <div className="field">
            <label>Descrição</label>
            <textarea value={note} maxLength={200} onChange={(e) => setNote(e.target.value)} placeholder="Descrição" />
            <div className="muted small" style={{ textAlign: 'right' }}>{note.length}/200</div>
          </div>
          <div className="row">
            <button className="btn" style={{ flex: 1 }} onClick={onCancel}>Cancelar</button>
            <button className="btn primary" style={{ flex: 1 }} onClick={submit}>{editing ? 'Salvar' : 'Adicionar'}</button>
          </div>
        </div>
      ) : (
        <MarkForm kind={tab} date={date} onCancel={onCancel} onSave={onSaveMark} />
      )}
    </div>
  )
}

// Marcação de dia inteiro (falta, atestado, folga, férias, feriado)
function MarkForm({ kind, date, onCancel, onSave }: { kind: MarkKind; date: string; onCancel: () => void; onSave: (m: DayMark) => void }) {
  const [note, setNote] = useState('')
  const [d, setD] = useState(date)
  return (
    <div className="card">
      <h3 style={{ marginTop: 0 }}>{MARK_LABEL[kind]} — {fmtLongDate(d)}</h3>
      <div className="field">
        <label>Data</label>
        <input type="date" value={d} onChange={(e) => setD(e.target.value)} />
      </div>
      <div className="field">
        <label>Observação (opcional)</label>
        <textarea value={note} maxLength={200} onChange={(e) => setNote(e.target.value)} placeholder="Observação" />
      </div>
      <div className="row">
        <button className="btn" style={{ flex: 1 }} onClick={onCancel}>Cancelar</button>
        <button className="btn primary" style={{ flex: 1 }} onClick={() => onSave({ date: d, kind, note: note || undefined })}>Salvar marcação</button>
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Tela Hoje
// ---------------------------------------------------------------------------
function HojeScreen({
  store, onDeletePunch, onOpenForm, onOpenMarkDay, onEditPunch, onRemovePhoto, onAttachPhoto,
}: {
  store: Store
  onDeletePunch: (id: string) => void
  onOpenForm: (preset?: { type?: PunchType; date?: string }) => void
  onOpenMarkDay: (date: string) => void
  onEditPunch: (p: Punch) => void
  onRemovePhoto: (id: string) => void
  onAttachPhoto: (id: string, photo: string) => void
}) {
  const { settings, punches, marks } = store
  const [now, setNow] = useState(new Date())
  useEffect(() => {
    const t = setInterval(() => setNow(new Date()), 1000)
    return () => clearInterval(t)
  }, [])
  const [viewedKey, setViewedKey] = useState(dateKey(new Date()))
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
  const calc = calcDay(dayPunches, expected, settings.toleranceMinutes, mark, isToday && !beforeCount ? now.getHours() * 60 + now.getMinutes() : undefined, beforeCount)
  const nextType = nextPunchType(dayPunches)
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null)
  const [viewPhoto, setViewPhoto] = useState<Punch | null>(null)
  const attachRef = useRef<HTMLInputElement>(null)
  const [attachTarget, setAttachTarget] = useState<string | null>(null)

  // Banco de horas: saldo inicial + saldos dos dias de trabalho já fechados.
  // Dias de folga (carga 0) e períodos ainda em andamento não entram no banco —
  // é por isso que um dia de folga com entrada registrada mostra saldo do dia
  // positivo, mas o saldo total continua 0:00.
  const bank = useMemo(() => {
    let total = settings.initialBalanceMinutes
    const seen = new Set<string>()
    for (const p of punches) seen.add(p.date)
    for (const key of seen) {
      const d = parseDateKey(key)
      if (diffDays(d, now) > 0 || !countsForBalance(d, settings)) continue
      const exp = expectedMinutes(d, settings)
      if (exp === 0) continue // folga: não entra no banco
      const m = marks.find((x) => x.date === key)
      if (m && m.kind !== 'falta') continue
      const c = calcDay(punches.filter((p) => p.date === key), exp, settings.toleranceMinutes, m)
      if (!c.complete) continue // período em andamento: não entra no banco ainda
      total += c.balance
    }
    return total
  }, [punches, marks, settings, now])

  const subParts = [`Carga esperada hoje: ${fmtMinutes(expected)}`]
  if (beforeCount && settings.countFrom) {
    const [y, m, d] = settings.countFrom.split('-')
    subParts.push(`Dia antes do início da contagem (a contagem começa em ${d}/${m}/${y}): carga 0 e não entra no saldo.`)
  }
  if (folga && !mark && !beforeCount) subParts.push('folga automática da escala')
  if (!calc.complete && dayPunches.length > 0) subParts.push('período em andamento')
  if (mark) subParts.push(`dia marcado como ${MARK_LABEL[mark.kind]}`)

  const orderedSuggestions = suggestions(settings)
    .filter((sug) => !dayPunches.some((p) => p.type === sug.type))
    .sort((a, b) => (a.type === nextType ? -1 : 0) - (b.type === nextType ? -1 : 0))

  const moveDay = (delta: number) => setViewedKey(dateKey(addDays(viewed, delta)))

  return (
    <div>
      <div className="datenav">
        <button className="iconbtn" aria-label="Dia anterior" onClick={() => moveDay(-1)}>‹</button>
        <h2>{fmtDayNav(viewed)}</h2>
        <button className="iconbtn" aria-label="Próximo dia" onClick={() => moveDay(1)}>›</button>
      </div>
      <div className="card center">
        <div className="muted small" style={{ letterSpacing: '.1em' }}>AGORA</div>
        <div className="clock">{pad(now.getHours())}:{pad(now.getMinutes())}:{pad(now.getSeconds())}</div>
        <button className="punchbtn" onClick={() => onOpenForm({ type: nextType, date: viewedKey })}>
          <FingerprintIcon size={24} /> Bater ponto · {PUNCH_LABEL[nextType]}
        </button>
        {calc.invalidSequence && (
          <p className="warn">Sequência de batidas fora do padrão. Corrija as batidas para o dia voltar a contar.</p>
        )}
        {mark && <p className="muted">Dia marcado como {MARK_LABEL[mark.kind]}.</p>}
      </div>

      <div className="tiles">
        <div className="tile"><div className="label">Trabalhado</div><div className="value">{fmtMinutes(calc.worked)}</div></div>
        <div className="tile"><div className="label">Saldo do dia</div><div className={`value${calc.balance < 0 ? ' red' : calc.balance > 0 ? ' green' : ''}`}>{calc.balance > 0 ? `+${fmtMinutes(calc.balance)}` : fmtMinutes(calc.balance)}</div></div>
        <div className="tile"><div className="label">Saldo total</div><div className={`value${bank < 0 ? ' red' : bank > 0 ? ' green' : ''}`}>{fmtMinutes(bank)}</div></div>
        <div className="tile"><div className="label">Horas extras</div><div className="value">{fmtMinutes(calc.overtime)}</div></div>
      </div>
      <p className="center muted">{subParts.join(' · ')}</p>

      <p className="sectionlabel">Sugestões</p>
      <div className="chips">
        {orderedSuggestions.map((sug) => (
          <button key={sug.type} className="chip faded" onClick={() => onOpenForm({ type: sug.type, date: viewedKey })}>
            {PUNCH_LABEL[sug.type]} · {sug.time}
          </button>
        ))}
      </div>

      <div className="row between" style={{ margin: '8px 16px' }}>
        <h3 style={{ margin: 0 }}>Batidas do dia</h3>
        <div className="row">
          <button className="btn" onClick={() => onOpenMarkDay(viewedKey)}>Marcar dia</button>
          <button className="btn purple" onClick={() => onOpenForm({ date: viewedKey })}>+ Batida manual</button>
        </div>
      </div>

      {dayPunches.length === 0 && <p className="muted" style={{ margin: '0 16px 12px' }}>{isToday ? 'Nenhuma batida hoje ainda.' : 'Nenhuma batida neste dia.'}</p>}
      {dayPunches.map((p) => (
        <div key={p.id} className="punchrow">
          {p.photo ? (
            <button type="button" className="thumbbtn" aria-label="Ver foto da batida" onClick={() => setViewPhoto(p)}>
              <img className="thumb" src={p.photo} alt="" />
            </button>
          ) : <span style={{ fontSize: 28 }}>🕐</span>}
          <div className="info">
            <div><span className="time">{p.time}</span> <span className="type">{PUNCH_LABEL[p.type]}</span></div>
            {p.tag && <span className="tag">{p.tag}</span>}
            {p.note && <div className="muted small">{p.note}</div>}
            {p.location && <div className="muted small">📍 {p.location}</div>}
          </div>
          <button className="iconbtn" aria-label={p.photo ? 'Ver foto' : 'Anexar foto'} onClick={() => {
            if (p.photo) setViewPhoto(p)
            else { setAttachTarget(p.id); attachRef.current?.click() }
          }}>📷</button>
          <button className="iconbtn" aria-label="Editar batida" onClick={() => onEditPunch(p)}>✏️</button>
          <Menu label="Mais opções da batida" items={[
            { label: confirmDelete === p.id ? 'Toque de novo para apagar' : 'Apagar batida', danger: true, onClick: () => {
              if (confirmDelete === p.id) { onDeletePunch(p.id); setConfirmDelete(null) }
              else setConfirmDelete(p.id)
            } },
          ]} />
        </div>
      ))}
      <input ref={attachRef} type="file" accept="image/*" capture="environment" hidden onChange={(e) => {
        const f = e.target.files?.[0]
        if (f && attachTarget) void fileToDataUrl(f).then((url) => onAttachPhoto(attachTarget, url))
        e.target.value = ''
      }} />
      {viewPhoto && viewPhoto.photo && (
        <PhotoViewer
          photo={viewPhoto.photo}
          fileName={`ponto_${viewPhoto.type}_${viewPhoto.date}_${viewPhoto.time.replace(':', '')}.jpg`}
          onClose={() => setViewPhoto(null)}
          onRemove={() => { onRemovePhoto(viewPhoto.id); setViewPhoto(null) }}
        />
      )}
    </div>
  )
}

// ---------------------------------------------------------------------------
// Calendário mensal
// ---------------------------------------------------------------------------
function CalendarioScreen({ store, onOpenDay }: { store: Store; onOpenDay: (date: string) => void }) {
  const { settings, punches, marks } = store
  const today = new Date()
  const [ym, setYm] = useState({ y: today.getFullYear(), m: today.getMonth() })
  const touchX = useRef<number | null>(null)

  const first = new Date(ym.y, ym.m, 1)
  const daysInMonth = new Date(ym.y, ym.m + 1, 0).getDate()
  const startDow = first.getDay()
  const cells: (Date | null)[] = [...Array<null>(startDow).fill(null)]
  for (let d = 1; d <= daysInMonth; d++) cells.push(new Date(ym.y, ym.m, d))

  let monthWorked = 0
  let monthBalance = 0
  let monthOvertime = 0
  for (let d = 1; d <= daysInMonth; d++) {
    const dt = new Date(ym.y, ym.m, d)
    const key = dateKey(dt)
    // Dias futuros ainda não aconteceram: não entram nos totais do mês
    // (senão o saldo do mês ficaria negativo por dias que nem chegaram).
    if (diffDays(dt, today) > 0) continue
    if (!countsForBalance(dt, settings)) continue
    const exp = expectedMinutes(dt, settings)
    const mark = marks.find((x) => x.date === key)
    if (mark && mark.kind !== 'falta') continue
    const c = calcDay(punches.filter((p) => p.date === key), exp, settings.toleranceMinutes, mark)
    monthWorked += c.worked
    monthBalance += c.balance
    monthOvertime += c.overtime
  }
  // "Dezembro 2026" — capitaliza só o mês (capitalize no CSS geraria "Dezembro De 2026").
  const monthName = `${first.toLocaleDateString('pt-BR', { month: 'long' }).replace(/^\w/, (c) => c.toUpperCase())} ${ym.y}`

  return (
    <div
      onTouchStart={(e) => { touchX.current = e.touches[0].clientX }}
      onTouchEnd={(e) => {
        if (touchX.current === null) return
        const dx = e.changedTouches[0].clientX - touchX.current
        if (Math.abs(dx) > 56) setYm((p) => {
          const d = new Date(p.y, p.m + (dx < 0 ? 1 : -1), 1)
          return { y: d.getFullYear(), m: d.getMonth() }
        })
        touchX.current = null
      }}
    >
      <div className="row between" style={{ margin: '0 16px 4px' }}>
        <button className="iconbtn" aria-label="Mês anterior" onClick={() => setYm((p) => { const d = new Date(p.y, p.m - 1, 1); return { y: d.getFullYear(), m: d.getMonth() } })}>‹</button>
        <h2 style={{ textTransform: 'capitalize', margin: 0 }}>{monthName}</h2>
        <button className="iconbtn" aria-label="Próximo mês" onClick={() => setYm((p) => { const d = new Date(p.y, p.m + 1, 1); return { y: d.getFullYear(), m: d.getMonth() } })}>›</button>
      </div>
      <p className="center muted small">Deslize para os lados para trocar de mês · toque num dia para abrir</p>
      <div className="calendar">
        {WEEKDAYS_SHORT.map((w) => <div key={w} className="calhead">{w}</div>)}
        {cells.map((dt, i) => {
          if (!dt) return <div key={`e${i}`} />
          const key = dateKey(dt)
          const isToday = key === dateKey(today)
          const mark = marks.find((x) => x.date === key)
          const dayP = punches.filter((p) => p.date === key)
          const folga = isFolga(dt, settings)
          // Dia antes do início da contagem: apagado, sem bolinha, sem selo
          // "Folga", sem rótulo de marcação e sem tempo trabalhado exibido —
          // igual à plataforma (só o número do dia, apagado).
          const beforeCount = isBeforeCountStart(key, settings)
          const dot = beforeCount ? 'nenhuma' : dotColor(dt, today, settings, dayP, mark)
          const calc = calcDay(dayP, expectedMinutes(dt, settings), settings.toleranceMinutes, mark, undefined, beforeCount)
          const todayAbonado = isToday && mark && mark.kind !== 'falta' && !beforeCount
          // Folga automática sem batida: só o selo "Folga". Com batida, mostra
          // o trabalhado e a bolinha, como na plataforma.
          const showFolgaBadge = folga && !mark && dayP.length === 0 && !beforeCount
          return (
            <button key={key} className={`daycell${isToday && !todayAbonado ? ' today' : ''}${todayAbonado ? ' todayAbonado' : ''}${beforeCount ? ' before' : ''}`} onClick={() => onOpenDay(key)}>
              <span>{dt.getDate()}</span>
              {beforeCount ? null : showFolgaBadge ? (
                <span className="folga">🛏️ Folga</span>
              ) : mark ? (
                <span className="marklabel">{MARK_LABEL[mark.kind]}</span>
              ) : (
                <span className="worked">{dayP.length ? fmtMinutes(calc.worked) : ''}</span>
              )}
              {dot !== 'nenhuma' && (
                <span className="dot" style={{ background: dot === 'verde' ? 'var(--green)' : dot === 'vermelha' ? 'var(--red)' : dot === 'roxa' ? (isToday ? '#fff' : 'var(--purple)') : '#1c1a17' }} />
              )}
            </button>
          )
        })}
      </div>

      <div className="tiles" style={{ marginTop: 12 }}>
        <div className="tile"><div className="label">Trabalhado no mês</div><div className="value">{fmtMinutes(monthWorked)}</div></div>
        <div className="tile"><div className="label">Saldo do mês</div><div className={`value${monthBalance < 0 ? ' red' : ''}`}>{fmtMinutes(monthBalance)}</div></div>
        <div className="tile"><div className="label">Extras no mês</div><div className="value">{fmtMinutes(monthOvertime)}</div></div>
      </div>
      <p className="muted small" style={{ margin: '0 16px' }}>
        Legenda: ponto verde = dia com saldo positivo ou zerado; vermelho = saldo negativo, falta ou batidas fora do padrão;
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
function RelatorioScreen({ store }: { store: Store }) {
  const { settings, punches, marks } = store
  const today = new Date()
  const [ym, setYm] = useState({ y: today.getFullYear(), m: today.getMonth() })
  const daysInMonth = new Date(ym.y, ym.m + 1, 0).getDate()
  const rows: { key: string; label: string; worked: number; balance: number; expected: number; mark: DayMark | undefined; punches: Punch[]; before: boolean }[] = []
  let totWorked = 0, totBalance = 0, totOver = 0
  let daysWorked = 0, daysFolga = 0
  for (let d = 1; d <= daysInMonth; d++) {
    const dt = new Date(ym.y, ym.m, d)
    const key = dateKey(dt)
    const mark = marks.find((x) => x.date === key)
    const dayP = punches.filter((p) => p.date === key)
    if (!countsForBalance(dt, settings)) { rows.push({ key, label: fmtShortDate(key), worked: 0, balance: 0, expected: 0, mark, punches: dayP, before: true }); continue }
    // Dia futuro: aparece na lista com 0:00, mas não entra nos totais.
    if (diffDays(dt, today) > 0) { rows.push({ key, label: fmtShortDate(key), worked: 0, balance: 0, expected: 0, mark, punches: dayP, before: false }); continue }
    const exp = expectedMinutes(dt, settings)
    if (exp === 0) daysFolga++
    const c = calcDay(dayP, exp, settings.toleranceMinutes, mark)
    if (!(mark && mark.kind !== 'falta')) { totWorked += c.worked; totBalance += c.balance; totOver += c.overtime }
    if (dayP.length > 0) daysWorked++
    rows.push({ key, label: fmtShortDate(key), worked: c.worked, balance: c.balance, expected: exp, mark, punches: dayP, before: false })
  }
  const maxWorked = Math.max(60, ...rows.map((r) => r.worked))

  function exportExcel() {
    const batidas = punches.map((p) => ({
      Data: p.date, 'Dia da semana': WEEKDAYS[parseDateKey(p.date).getDay()],
      'Tipo de batida': PUNCH_LABEL[p.type], Hora: p.time,
      'Carga prevista': fmtMinutes(expectedMinutes(parseDateKey(p.date), settings)),
      Tag: p.tag || '', Localização: p.location || '', Descrição: p.note || '',
    }))
    const marcacoes = marks.map((m) => ({ Data: m.date, Marcação: MARK_LABEL[m.kind], Observação: m.note || '' }))
    const resumo = rows.map((r) => ({
      Data: r.key, 'Dia da semana': WEEKDAYS[parseDateKey(r.key).getDay()],
      Trabalhado: fmtMinutes(r.worked), 'Carga prevista': fmtMinutes(r.expected),
      'Saldo do dia': fmtMinutes(r.balance), Marcação: r.before ? 'Fora da contagem' : r.mark ? MARK_LABEL[r.mark.kind] : '',
    }))
    const wb = XLSX.utils.book_new()
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(batidas), 'Batidas')
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(marcacoes), 'Marcações')
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(resumo), 'Resumo')
    XLSX.writeFile(wb, `orbita-relatorio-${ym.y}-${pad(ym.m + 1)}.xlsx`)
  }

  function exportCsv() {
    const head = 'Data;Dia da semana;Trabalhado;Carga prevista;Saldo do dia;Marcação;Batidas\n'
    const body = rows.map((r) => [
      r.key, WEEKDAYS[parseDateKey(r.key).getDay()], fmtMinutes(r.worked), fmtMinutes(r.expected),
      fmtMinutes(r.balance), r.before ? 'Fora da contagem' : r.mark ? MARK_LABEL[r.mark.kind] : '',
      r.punches.map((p) => `${p.time} ${PUNCH_LABEL[p.type]}`).join(' | '),
    ].join(';')).join('\n')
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
          <thead><tr><th>Dia</th><th>Trabalhado</th><th>Saldo</th><th>Obs.</th></tr></thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.key}>
                <td>{r.label}</td>
                <td>{r.before ? '—' : fmtMinutes(r.worked)}</td>
                <td>{r.before ? '—' : fmtMinutes(r.balance)}</td>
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
  store, onEditSettings, onClearAll, onExportJson, onImportJson, onExportExcel,
}: {
  store: Store
  onEditSettings: () => void
  onClearAll: () => void
  onExportJson: () => void
  onImportJson: (file: File) => void
  onExportExcel: () => void
}) {
  const [panel, setPanel] = useState<'none' | 'backup' | 'apagar'>('none')
  const [confirmClear, setConfirmClear] = useState(false)
  const fileRef = useRef<HTMLInputElement>(null)

  if (panel === 'backup') {
    return (
      <div>
        <div className="topbar">
          <span style={{ width: 44 }} />
          <h1>Backup</h1>
          <Menu label="Mais opções" items={[{ label: 'Voltar para os ajustes', onClick: () => setPanel('none') }]} />
        </div>
        <div className="card">
          <p className="muted">O backup em JSON guarda tudo: empresa, escalas, batidas, marcações e fotos. Guarde o arquivo no Google Drive para restaurar em outro aparelho.</p>
          <button className="btn block" onClick={onExportJson}>Exportar backup JSON<small>Arquivo completo do banco de dados, incluindo fotos.</small></button>
          <button className="btn block" onClick={() => fileRef.current?.click()}>Importar backup JSON<small>Substitui os dados atuais — pede confirmação.</small></button>
          <input ref={fileRef} type="file" accept="application/json,.json" hidden onChange={(e) => { const f = e.target.files?.[0]; if (f) void onImportJson(f); e.target.value = '' }} />
          <button className="btn block" onClick={onExportExcel}>Exportar relatório em Excel (.xlsx)<small>Só para abrir e conferir — não é backup.</small></button>
        </div>
      </div>
    )
  }

  if (panel === 'apagar') {
    return (
      <div>
        <div className="topbar">
          <span style={{ width: 44 }} />
          <h1>Apagar registros</h1>
          <Menu label="Mais opções" items={[{ label: 'Voltar para os ajustes', onClick: () => setPanel('none') }]} />
        </div>
        <div className="card">
          <p>Apaga <b>tudo</b>: batidas, marcações e fotos <b>e também a configuração da empresa e da carga horária</b> (nome, cargo, escala, carga, horários previstos, tolerância, saldo inicial e “Contagem começa em”). Depois de apagar, o app volta para a tela inicial de configuração “Sua empresa”, como na primeira abertura. Faça um backup JSON antes, se quiser guardar.</p>
          <p className="muted">{store.punches.length} batida(s) · {store.marks.length} marcação(ões) guardadas.</p>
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

  return (
    <div>
      <button className="ajrow" onClick={onEditSettings}>
        <span className="ajicon yellow"><ClockIcon size={20} /></span>
        <span className="ajinfo"><b>Configurar carga horária</b><span>{store.settings.companyName ? `${store.settings.companyName} · Escala ${store.settings.scale} · ${fmtMinutes(store.settings.workdayMinutes)} por dia trabalhado` : 'Nome, cargo, escala e carga horária.'}</span></span>
        <span className="ajchev"><ChevronRightIcon size={20} /></span>
      </button>
      <button className="ajrow" onClick={() => setPanel('backup')}>
        <span className="ajicon purple"><DownloadIcon size={20} /></span>
        <span className="ajinfo"><b>Backup</b><span>Backup JSON completo (com fotos) e relatório em Excel</span></span>
        <span className="ajchev"><ChevronRightIcon size={20} /></span>
      </button>
      <button className="ajrow" onClick={() => setPanel('apagar')}>
        <span className="ajicon gray"><EraserIcon size={20} /></span>
        <span className="ajinfo"><b>Apagar registros</b><span>Apaga batidas, marcações, fotos e as configurações; volta para a tela inicial</span></span>
        <span className="ajchev"><ChevronRightIcon size={20} /></span>
      </button>
      <p className="center muted">{store.punches.length} batidas e {store.marks.length} marcações guardadas nesta plataforma.</p>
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
  const [form, setForm] = useState<{ date: string; time: string; type: PunchType; editing?: Punch | null; initialTab?: 'trabalho' | MarkKind } | null>(null)

  useEffect(() => { saveStore(store) }, [store])

  const configured = store.settings.companyName.trim() !== ''

  function update(fn: (s: Store) => Store) { setStore((prev) => fn(prev)) }

  function exportJson() {
    download('orbita-backup.json', JSON.stringify({ app: 'orbita', version: 1, exportedAt: new Date().toISOString(), ...store }, null, 2))
  }

  async function importJson(file: File) {
    try {
      const data = JSON.parse(await file.text()) as Store
      if (!data || typeof data !== 'object' || !Array.isArray(data.punches)) throw new Error('formato')
      if (!window.confirm('Importar este backup substitui todos os dados atuais. Continuar?')) return
      setStore({
        settings: { ...DEFAULT_SETTINGS, ...data.settings },
        punches: data.punches,
        marks: Array.isArray(data.marks) ? data.marks : [],
      })
      setTab('hoje')
      alert('Backup JSON importado com tudo, incluindo as fotos.')
    } catch {
      alert('Não foi possível importar este arquivo. Verifique se é um backup JSON do Órbita.')
    }
  }

  function exportExcelReport() {
    const batidas = store.punches.map((p) => ({
      Data: p.date, 'Dia da semana': WEEKDAYS[parseDateKey(p.date).getDay()],
      'Tipo de batida': PUNCH_LABEL[p.type], Hora: p.time, Tag: p.tag || '',
      Localização: p.location || '', Descrição: p.note || '',
    }))
    const wb = XLSX.utils.book_new()
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(batidas), 'Batidas')
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(store.marks.map((m) => ({ Data: m.date, Marcação: MARK_LABEL[m.kind], Observação: m.note || '' }))), 'Marcações')
    XLSX.writeFile(wb, 'orbita-relatorio.xlsx')
  }

  if (!configured || editingSettings) {
    return (
      <EmpresaScreen
        settings={store.settings}
        firstRun={!configured}
        onSave={(s) => { update((prev) => ({ ...prev, settings: s })); setEditingSettings(false) }}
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
          setForm(null)
        }}
        onSaveMark={(m) => {
          update((prev) => ({ ...prev, marks: [...prev.marks.filter((x) => x.date !== m.date), m] }))
          setForm(null)
        }}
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

  const about = () => alert('Órbita — controle de ponto. Dados salvos só neste navegador.')

  return (
    <div className="app">
      <TopBar onSettings={() => setEditingSettings(true)} onAbout={about} />

      {tab === 'hoje' && (
        <HojeScreen
          store={store}
          onDeletePunch={(id) => update((prev) => ({ ...prev, punches: prev.punches.filter((p) => p.id !== id) }))}
          onOpenForm={openForm}
          onOpenMarkDay={(date) => setForm({ date, time: '08:00', type: 'entrada', initialTab: 'falta' })}
          onEditPunch={(p) => setForm({ date: p.date, time: p.time, type: p.type, editing: p })}
          onRemovePhoto={(id) => update((prev) => ({ ...prev, punches: prev.punches.map((p) => (p.id === id ? { ...p, photo: undefined } : p)) }))}
          onAttachPhoto={(id, photo) => update((prev) => ({ ...prev, punches: prev.punches.map((p) => (p.id === id ? { ...p, photo } : p)) }))}
        />
      )}
      {tab === 'calendario' && <CalendarioScreen store={store} onOpenDay={(date) => { setForm({ date, time: '08:00', type: 'entrada' }) }} />}
      {tab === 'relatorio' && <RelatorioScreen store={store} />}
      {tab === 'ajustes' && (
        <AjustesScreen
          store={store}
          onEditSettings={() => setEditingSettings(true)}
          onClearAll={() => { update(() => ({ settings: { ...DEFAULT_SETTINGS }, punches: [], marks: [] })); setEditingSettings(false); setTab('hoje') }}
          onExportJson={exportJson}
          onImportJson={(f) => void importJson(f)}
          onExportExcel={exportExcelReport}
        />
      )}

      <nav className="nav">
        <button className={tab === 'hoje' ? 'active' : ''} onClick={() => setTab('hoje')}><span className="ic"><FingerprintIcon size={22} /></span>Hoje</button>
        <button className={tab === 'calendario' ? 'active' : ''} onClick={() => setTab('calendario')}><span className="ic"><CalendarIcon size={22} /></span>Calendário</button>
        <button className={tab === 'relatorio' ? 'active' : ''} onClick={() => setTab('relatorio')}><span className="ic"><BarChartIcon size={22} /></span>Relatório</button>
        <button className={tab === 'ajustes' ? 'active' : ''} onClick={() => setTab('ajustes')}><span className="ic"><SlidersHorizontalIcon size={22} /></span>Ajustes</button>
      </nav>
    </div>
  )
}
