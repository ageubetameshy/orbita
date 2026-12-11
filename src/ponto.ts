// ponto.ts — regras de cálculo do Órbita (sem servidor, sem login).
//
// Decisões do usuário, mantidas exatamente:
// - Intervalo e volta são OPCIONAIS. Só entrada + saída conta o período
//   inteiro como trabalhado, SEM desconto do intervalo.
// - Com as 4 batidas (entrada, intervalo, volta, saída), o intervalo
//   é descontado: (intervalo - entrada) + (saída - volta).
// - Saldo do dia = trabalhado - carga esperada; dentro da tolerância
//   (min) o saldo conta como zero. Horas extras = saldo positivo
//   além da carga. Banco de horas = saldo inicial + soma dos saldos.
// - Folga automática da escala não conta como falta nem entra no saldo.
// - 1.0.30 (A0): dia em andamento tem trabalhado PROVISÓRIO e saldo,
//   hora extra e descartado zerados até a saída ser batida.
// - 1.0.31: intervalo NÃO batido desconta AUTOMATICAMENTE a duração
//   configurada (breakMinutes) — o padrão é presumir o intervalo tirado,
//   sem perguntar todo dia. Só o dia marcado "Trabalhei direto sem
//   intervalo" não desconta nada: aí o período suprimido vira a rubrica
//   separada "Indenização de intervalo (art. 71, § 4º)" (+50% em dinheiro,
//   fora do banco — o app não calcula valor em R$). Intervalo parcial
//   batido: desconta só o que foi batido e indeniza só o que faltou
//   (tolerância de 5 min no total suprimido, Tema 14 TST). A extra/banco
//   nunca conta o minuto suprimido duas vezes: com marcação, ela só conta
//   o que passar da carga líquida + intervalo.

export type PunchType = 'entrada' | 'intervalo' | 'volta' | 'saida'
export type Scale = 'manual' | '5x2' | '6x1' | '12x36'
export type MarkKind = 'falta' | 'atestado' | 'folga' | 'ferias' | 'feriado'

export interface Settings {
  companyName: string
  role: string
  scale: Scale
  /** Carga por dia da semana (min), índice 0 = domingo. Só usada na Manual. */
  weeklyMinutes: number[]
  /** Carga do dia de trabalho (min) nas escalas 5x2, 6x1 e 12x36.
   * 1.0.30: é a carga LÍQUIDA — o trabalhado líquido (descontado o
   * intervalo batido) é comparado com ela. Na 12x36, o período do
   * plantão (12:00) fica em workdaySpanMinutes e a líquida é 11:00.
   * Nas escalas 5x2/6x1 a carga já era líquida (8:48, 7:20 etc.). */
  workdayMinutes: number
  /** Período do plantão (min) na 12x36 — ex.: 720 (12:00, das 06:00
   * às 18:00). A carga líquida é período − intervalo. Só usado na
   * 12x36; nas outras escalas fica ausente. Criado na 1.0.30 (A1). */
  workdaySpanMinutes?: number
  /** true quando o usuário digitou a carga manualmente (1.0.25): nesse caso
   * a carga digitada vale para todos os dias. Sem isso, 5x2 e 6x1 usam a
   * carga padrão em vigor na data do dia (EC 141/2026). Ausente em backups
   * antigos: a migração considera personalizada só se o valor não for
   * nenhum dos padrões da escala. */
  customLoad?: boolean
  expectedIn: string // "08:00"
  expectedBreakStart: string // "12:00"
  expectedBreakEnd: string // "13:00"
  expectedOut: string // "17:00"
  breakMinutes: number
  toleranceMinutes: number
  /** Limite mínimo de hora extra por dia (1.0.27): quando ligado, o
   * extra positivo do dia abaixo do limite vira zero. Ausente em
   * backups antigos: desligado. */
  minOvertimeEnabled?: boolean
  /** Limite mínimo de hora extra (min), 0–120. Padrão 0:00 (neutro) —
   * cada empresa digita o seu limite ao ligar a chavinha. */
  minOvertimeMinutes?: number
  initialBalanceMinutes: number
  /** Data de referência (AAAA-MM-DD) para 6x1 e 12x36. */
  anchorDate: string | null
  /** Dia a partir do qual a contagem começa (AAAA-MM-DD) ou null. */
  countFrom: string | null
  /** Backup automático no Google Drive: 'off' (desativado), 'daily'
   * (diariamente), 'weekly' (semanalmente) ou 'monthly' (mensalmente).
   * Só roda com o app aberto (1.0.21). Backup antigo sem o campo vale 'off'. */
  autoBackup: 'off' | 'daily' | 'weekly' | 'monthly'
  /** Data/hora ISO do último backup automático (ou null, se nunca houve). */
  lastAutoBackupAt: string | null
}

export interface Punch {
  id: string
  date: string // AAAA-MM-DD
  time: string // "HH:MM"
  type: PunchType
  tag?: string
  note?: string
  location?: string
  lat?: number | null
  lng?: number | null
  photo?: string // data URL (base64) — vai para o backup JSON
}

export interface DayMark {
  date: string
  kind: MarkKind
  note?: string
}

export const DEFAULT_SETTINGS: Settings = {
  companyName: '',
  role: '',
  scale: 'manual',
  weeklyMinutes: [0, 480, 480, 480, 480, 480, 0],
  workdayMinutes: 480,
  expectedIn: '08:00',
  expectedBreakStart: '12:00',
  expectedBreakEnd: '13:00',
  expectedOut: '17:00',
  breakMinutes: 60,
  toleranceMinutes: 10,
  minOvertimeEnabled: false,
  minOvertimeMinutes: 0,
  initialBalanceMinutes: 0,
  anchorDate: null,
  countFrom: null,
  autoBackup: 'off',
  lastAutoBackupAt: null,
}

export const PUNCH_LABEL: Record<PunchType, string> = {
  entrada: 'Entrada',
  intervalo: 'Intervalo',
  volta: 'Volta',
  saida: 'Saída',
}

export const MARK_LABEL: Record<MarkKind, string> = {
  falta: 'Falta',
  atestado: 'Atestado',
  folga: 'Folga',
  ferias: 'Férias',
  feriado: 'Feriado',
}

export const WEEKDAYS = ['Domingo', 'Segunda', 'Terça', 'Quarta', 'Quinta', 'Sexta', 'Sábado']
export const WEEKDAYS_SHORT = ['DOM', 'SEG', 'TER', 'QUA', 'QUI', 'SEX', 'SÁB']

export function pad(n: number): string {
  return String(n).padStart(2, '0')
}

export function dateKey(d: Date): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

export function parseDateKey(key: string): Date {
  const [y, m, d] = key.split('-').map(Number)
  return new Date(y, m - 1, d)
}

export function addDays(d: Date, n: number): Date {
  const c = new Date(d)
  c.setDate(c.getDate() + n)
  return c
}

export function diffDays(a: Date, b: Date): number {
  const x = new Date(a.getFullYear(), a.getMonth(), a.getDate()).getTime()
  const y = new Date(b.getFullYear(), b.getMonth(), b.getDate()).getTime()
  return Math.round((x - y) / 86400000)
}

/** "HH:MM" -> minutos desde 00:00. Valor inválido/ausente vale 0 (nunca
 * quebra: um registro corrompido sem hora não pode derrubar o app). */
export function toMinutes(t: string): number {
  if (typeof t !== 'string') return 0
  const [h, m] = t.split(':').map(Number)
  return (h || 0) * 60 + (m || 0)
}

/** minutos -> "H:MM" (com sinal, ex.: -1:30, 12:00, 0:00) */
export function fmtMinutes(min: number): string {
  const sign = min < 0 ? '-' : ''
  const abs = Math.abs(Math.round(min))
  return `${sign}${Math.floor(abs / 60)}:${pad(abs % 60)}`
}

/** minutos -> "HH:MM" para campos de hora (ex.: 480 -> "08:00") */
export function fmtHHMM(min: number): string {
  const v = Math.max(0, Math.round(min))
  return `${pad(Math.floor(v / 60))}:${pad(v % 60)}`
}

/**
 * Digitação da direita para a esquerda (como no Controle de Ponto):
 * só os dígitos entram, do fim para o começo. 1 -> 0:01, 12 -> 0:12,
 * 120 -> 1:20, 1200 -> 12:00. Devolve os minutos.
 */
export function rtlMinutes(digits: string): number {
  const d = digits.replace(/\D/g, '').slice(-4)
  if (!d) return 0
  const n = parseInt(d, 10)
  return Math.floor(n / 100) * 60 + (n % 100)
}

/** minutos -> dígitos "HHMM" de 4 posições (ex.: 528 -> "0848", 720 -> "1200"). */
export function toDigits(min: number): string {
  const v = Math.max(0, Math.round(min))
  return `${pad(Math.floor(v / 60))}${pad(v % 60)}`.slice(-4)
}

/**
 * Carga diária padrão (min) das escalas 5x2 e 6x1 conforme a data (EC 141/2026):
 * até 15/12/2026 valem 44h semanais; de 16/12/2026 a 15/12/2027, 42h;
 * a partir de 16/12/2027, 40h — sem redução salarial.
 * 5x2: 8:48 / 8:24 / 8:00 (semanal ÷ 5). 6x1: 7:20 / 7:00 / 6:40 (semanal ÷ 6).
 * Fonte: relatório de pesquisa carga-horaria-12x36-clt-intervalo-20261211-0207.
 * A redução nunca é retroativa: cada dia usa o padrão em vigor na sua data.
 */
export function standardLoad(scale: '5x2' | '6x1', date: Date): number {
  const key = dateKey(date)
  if (key <= '2026-12-15') return scale === '5x2' ? 528 : 440
  if (key <= '2027-12-15') return scale === '5x2' ? 504 : 420
  return scale === '5x2' ? 480 : 400
}

/** Carga padrão (min) ao trocar para uma escala fixa, na data de hoje.
 * 1.0.30: na 12x36 é a carga LÍQUIDA (11:00 = período 12:00 menos o
 * intervalo padrão de 60 min); o período fica em defaultSpanForScale. */
export function defaultLoadForScale(scale: Scale, date: Date): number {
  if (scale === '5x2' || scale === '6x1') return standardLoad(scale, date)
  if (scale === '12x36') return 660
  return 480 // manual: não usado (a carga é por dia da semana)
}

/** Período padrão do plantão (min) ao trocar para uma escala fixa.
 * Só a 12x36 tem período próprio: 12:00 (720 min). */
export function defaultSpanForScale(scale: Scale): number {
  return scale === '12x36' ? 720 : 0
}

/**
 * Normaliza configurações carregadas (1.0.25): completa com os padrões e
 * migra a flag customLoad nos dados antigos. Um valor antigo é considerado
 * personalizado só quando não é nenhum dos padrões da escala; se for um
 * padrão, o app passa a acompanhar a transição da EC 141 por data.
 * Para quem não personalizou, a carga guardada acompanha o padrão em vigor hoje.
 */
export function normalizeSettings(s: Settings): Settings {
  const out = { ...DEFAULT_SETTINGS, ...s }
  // Limite mínimo de hora extra (1.0.27): valores fora da faixa vindos
  // de dados antigos ou corrompidos voltam para o intervalo válido.
  out.minOvertimeEnabled = out.minOvertimeEnabled === true
  out.minOvertimeMinutes = typeof out.minOvertimeMinutes === 'number' && Number.isFinite(out.minOvertimeMinutes)
    ? Math.min(120, Math.max(0, Math.round(out.minOvertimeMinutes)))
    : 0
  if (out.scale === '5x2' || out.scale === '6x1') {
    const standards = out.scale === '5x2' ? [528, 504, 480] : [440, 420, 400]
    if (out.customLoad === undefined) out.customLoad = !standards.includes(out.workdayMinutes)
    if (!out.customLoad) out.workdayMinutes = standardLoad(out.scale, new Date())
  }
  if (out.scale === '12x36') {
    // Fase 1 (1.0.30, A1): workdayMinutes passa a ser a carga LÍQUIDA e
    // workdaySpanMinutes guarda o período. Migração dos dados antigos,
    // em que workdayMinutes guardava o período e era comparado com o
    // trabalhado líquido — todo plantão com intervalo batido debitava
    // −1:00. Regra: só o valor padrão 720 (nunca digitado, só o padrão
    // da escala) era o período; qualquer outro valor guardado já era a
    // carga líquida pretendida (ex.: 660 de quem tocou em "Ajustar
    // carga para 11:00", com customLoad=true, ou digitou 660).
    // Sem personalização, a líquida acompanha período − intervalo.
    const brk = out.breakMinutes
    if (out.workdaySpanMinutes === undefined) {
      if (out.workdayMinutes === 720 && !out.customLoad) {
        out.workdaySpanMinutes = 720
        out.workdayMinutes = Math.max(0, 720 - brk)
        out.customLoad = false
      } else {
        out.customLoad = true
        out.workdaySpanMinutes = out.workdayMinutes + brk
      }
    } else if (!out.customLoad) {
      out.workdayMinutes = Math.max(0, out.workdaySpanMinutes - brk)
      if (out.customLoad === undefined) out.customLoad = false
    }
    out.workdaySpanMinutes = Math.min(1440, Math.max(0, Math.round(out.workdaySpanMinutes)))
  }
  return out
}

export function fmtShortDate(key: string): string {
  const d = parseDateKey(key)
  return `${WEEKDAYS_SHORT[d.getDay()].toLowerCase().replace('dom', 'dom').replace('seg', 'seg')}, ${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${String(d.getFullYear()).slice(2)}`
}

export function fmtLongDate(key: string): string {
  const d = parseDateKey(key)
  return `${WEEKDAYS[d.getDay()]}, ${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()}`
}

/** Carga esperada (min) de um dia, conforme a escala configurada. */
export function expectedMinutes(date: Date, s: Settings): number {
  const dow = date.getDay()
  switch (s.scale) {
    case 'manual':
      return s.weeklyMinutes[dow] ?? 0
    case '5x2':
      if (dow === 0 || dow === 6) return 0
      // Sem carga personalizada, o dia usa o padrão em vigor na sua data
      // (EC 141/2026: 8:48 até 15/12/2026, 8:24 até 15/12/2027, 8:00 depois).
      return s.customLoad ? s.workdayMinutes : standardLoad('5x2', date)
    case '6x1': {
      // Sem carga personalizada, o dia usa o padrão em vigor na sua data
      // (EC 141/2026: 7:20 até 15/12/2026, 7:00 até 15/12/2027, 6:40 depois).
      const load = s.customLoad ? s.workdayMinutes : standardLoad('6x1', date)
      if (!s.anchorDate) return load
      const diff = diffDays(date, parseDateKey(s.anchorDate))
      // Módulo positivo: dias antes da âncora seguem o mesmo ciclo
      // (06/12 é dia de trabalho mesmo com âncora em 08/12).
      const mod = ((diff % 7) + 7) % 7
      return mod === 6 ? 0 : load
    }
    case '12x36': {
      if (!s.anchorDate) return s.workdayMinutes
      const diff = diffDays(date, parseDateKey(s.anchorDate))
      const mod = ((diff % 2) + 2) % 2
      return mod === 0 ? s.workdayMinutes : 0
    }
  }
}

export function isFolga(date: Date, s: Settings): boolean {
  return expectedMinutes(date, s) === 0
}

/** O dia conta para o saldo? Dias antes do início na empresa não contam. */
export function countsForBalance(date: Date, s: Settings): boolean {
  if (!s.countFrom) return true
  return diffDays(date, parseDateKey(s.countFrom)) >= 0
}

/** Igual à plataforma: o dia é anterior à "Contagem começa em". O próprio dia inicial conta normalmente. */
export function isBeforeCountStart(key: string, s: Settings): boolean {
  return s.countFrom != null && key < s.countFrom
}

export type DayStatus = 'ok' | 'invalido' | 'pendente' | 'abonado' | 'antes-inicio' | 'debito'

/** Como o intervalo do dia foi tratado (1.0.31):
 * - 'taken': batida(s) de intervalo registrada(s);
 * - 'worked-direct': dia marcado "Trabalhei direto sem intervalo";
 * - 'auto-deducted': sem batida e sem marcação — a duração configurada
 *   foi descontada automaticamente, como se o intervalo tivesse sido tirado;
 * - 'none': nenhum intervalo devido no dia (folga curta, sem batidas,
 *   falta/abonado, antes da contagem). */
export type BreakStatus = 'taken' | 'worked-direct' | 'auto-deducted' | 'none'

export interface DayCalc {
  worked: number
  expected: number
  balance: number
  overtime: number
  /** Extra positivo descartado pelo limite mínimo de hora extra (min).
   * 0 quando o limite está desligado ou o extra passou do limite. */
  discardedOvertime: number
  status: DayStatus
  /** true quando a sequência de batidas está fora do padrão esperado */
  invalidSequence: boolean
  complete: boolean
  /** true quando o dia está em andamento e `worked` foi calculado até
   * o horário atual (1.0.30, A0): o trabalhado é provisório e o saldo,
   * a hora extra e o descartado valem 0 até a saída ser batida. */
  provisional: boolean
  /** true quando é dia de trabalho com intervalo previsto e nenhuma
   * batida de intervalo foi registrada (1.0.30, mantido na 1.0.31): o
   * intervalo foi descontado automaticamente (ver breakStatus) — o dia
   * só é avisado. Falso quando o dia foi marcado "Trabalhei direto". */
  missingBreak: boolean
  /** Como o intervalo foi tratado no dia (1.0.31). */
  breakStatus: BreakStatus
  /** Minutos de intervalo efetivamente batidos (pares intervalo→volta). */
  breakTakenMinutes: number
  /** Minutos de intervalo suprimidos (devido − batido) quando há
   * marcação "Trabalhei direto" ou intervalo parcial batido; 0 quando
   * o desconto foi automático (o intervalo é presumido tirado). */
  breakSuppressedMinutes: number
  /** Indenização de intervalo (art. 71, § 4º) em minutos: o suprimido,
   * quando passa de 5 min (Tema 14 TST). É rubrica separada, +50% em
   * dinheiro, fora do banco e das horas extras — nunca soma a balance
   * nem a overtime. 0 em dia incompleto, inválido, marcado ou antes
   * da contagem. */
  indemnityMinutes: number
}

/**
 * Batidas do dia seguinte que fecham um período aberto no fim do dia
 * (C1 — plantão que passa da meia-noite): entrada 22:00 e saída 06:00
 * "do dia seguinte" formam um só plantão de 8:00. Sem isso, o dia
 * ficava pendente com saldo -carga e o dia seguinte, inválido.
 * Só emparelha quando o dia termina com período aberto E o dia seguinte
 * começa fechando o período (intervalo ou saída). Se o dia seguinte
 * começa com entrada, o período ficou aberto de verdade (pendente).
 * Devolve as batidas do dia seguinte até a primeira saída — o plantão
 * termina nela; quem chama soma 1440 min aos horários delas.
 */
export function overnightCarryPunches(dayPunches: Punch[], nextDayPunches: Punch[]): Punch[] {
  if (dayPunches.length === 0 || nextDayPunches.length === 0) return []
  const day = [...dayPunches].sort((a, b) => toMinutes(a.time) - toMinutes(b.time))
  const next = [...nextDayPunches].sort((a, b) => toMinutes(a.time) - toMinutes(b.time))
  let open: number | null = null
  for (const p of day) {
    const t = toMinutes(p.time)
    if (p.type === 'entrada' || p.type === 'volta') open = t
    else if (open !== null) open = null
  }
  if (open === null) return [] // dia fechado: nada a emparelhar no dia seguinte
  const first = next[0]
  if (first.type !== 'intervalo' && first.type !== 'saida') return []
  const out: Punch[] = []
  for (const p of next) {
    out.push(p)
    if (p.type === 'saida') break
  }
  return out
}

/** Batidas do dia que pertencem ao próprio dia: exclui as que o plantão
 * do dia anterior já consumiu (a saída da madrugada). */
export function remainingDayPunches(allPunches: Punch[], key: string): Punch[] {
  const dayP = allPunches.filter((p) => p.date === key)
  const prevKey = dateKey(addDays(parseDateKey(key), -1))
  const prevP = allPunches.filter((p) => p.date === prevKey)
  const consumed = new Set(overnightCarryPunches(prevP, dayP).map((p) => p.id))
  return dayP.filter((p) => !consumed.has(p.id))
}

/** Config do limite mínimo de hora extra a partir das configurações:
 * desligado (enabled=false, 0 min) quando o campo está ausente
 * (backup antigo) ou inválido. O padrão é 0:00 (neutro) — cada empresa
 * digita o seu limite ao ligar a chavinha. */
export function minOvertimeOf(s: Settings): { enabled: boolean; minutes: number } {
  return {
    enabled: s.minOvertimeEnabled === true,
    minutes: typeof s.minOvertimeMinutes === 'number' && Number.isFinite(s.minOvertimeMinutes)
      ? Math.min(120, Math.max(0, Math.round(s.minOvertimeMinutes)))
      : 0,
  }
}

/**
 * Emparelha as batidas por horário: entrada abre um período,
 * intervalo/saída fecham. Volta reabre. Duas entradas seguidas,
 * saída antes da entrada, etc. marcam o dia como inválido.
 * `nextDayPunches` (C1): batidas do dia seguinte que fecham um período
 * aberto neste dia — entram na linha do tempo com +24h.
 * `minOvertime` (1.0.27): limite mínimo de hora extra por dia.
 * `directBreak` (1.0.31): o dia foi marcado "Trabalhei direto sem
 * intervalo" — não se desconta nada e o suprimido vira indenização.
 */
export function calcDay(punches: Punch[], expected: number, tolerance: number, mark?: DayMark, asOfMinutes?: number, beforeCount = false, nextDayPunches?: Punch[], minOvertime?: { enabled: boolean; minutes: number }, breakMinutes = 0, directBreak = false): DayCalc {
  if (beforeCount) {
    // Dia antes do início da contagem (igual à plataforma): carga 0, saldo 0,
    // fora dos totais. As batidas antigas continuam listadas e o trabalhado
    // é calculado só para exibição — nunca entra no saldo.
    const sorted = [...punches].sort((a, b) => toMinutes(a.time) - toMinutes(b.time))
    let worked = 0
    let open: number | null = null
    for (const p of sorted) {
      const t = toMinutes(p.time)
      if (p.type === 'entrada' || p.type === 'volta') open = t
      else if (open !== null) { worked += Math.max(0, t - open); open = null }
    }
    return { worked, expected: 0, balance: 0, overtime: 0, discardedOvertime: 0, status: 'antes-inicio', invalidSequence: false, complete: true, provisional: false, missingBreak: false, breakStatus: 'none', breakTakenMinutes: 0, breakSuppressedMinutes: 0, indemnityMinutes: 0 }
  }
  // Falta marcada: as batidas do dia são desconsideradas (igual à
  // plataforma) — o dia debita a carga inteira. O aviso ao marcar um dia
  // com batidas (M2) evita que isso aconteça por engano.
  if (mark && mark.kind === 'falta') {
    return { worked: 0, expected, balance: -expected, overtime: 0, discardedOvertime: 0, status: 'invalido', invalidSequence: false, complete: true, provisional: false, missingBreak: false, breakStatus: 'none', breakTakenMinutes: 0, breakSuppressedMinutes: 0, indemnityMinutes: 0 }
  }
  if (mark && mark.kind !== 'falta') {
    return { worked: 0, expected: 0, balance: 0, overtime: 0, discardedOvertime: 0, status: 'abonado', invalidSequence: false, complete: true, provisional: false, missingBreak: false, breakStatus: 'none', breakTakenMinutes: 0, breakSuppressedMinutes: 0, indemnityMinutes: 0 }
  }
  const sorted = [...punches].sort((a, b) => toMinutes(a.time) - toMinutes(b.time))
  // Plantão que passa da meia-noite (C1): as batidas do dia seguinte que
  // fecham o período aberto entram na linha do tempo com +24h.
  const carry = nextDayPunches ? overnightCarryPunches(sorted, nextDayPunches) : []
  const timeline = [
    ...sorted.map((p) => ({ type: p.type, t: toMinutes(p.time) })),
    ...carry.map((p) => ({ type: p.type, t: toMinutes(p.time) + 1440 })),
  ]
  let worked = 0
  let open: number | null = null
  let invalid = false
  let complete = sorted.length > 0
  for (const { type, t } of timeline) {
    if (type === 'entrada' || type === 'volta') {
      if (open !== null) invalid = true
      open = t
    } else {
      // intervalo ou saída: fecha o período aberto
      if (open === null) {
        invalid = true
      } else {
        if (t < open) invalid = true
        else worked += t - open
        open = null
      }
    }
  }
  if (open !== null) {
    complete = false // período aberto (ex.: só entrada) — "em andamento", não inválido
    // 1.0.30 (A0): na tela Hoje, o período em aberto conta até o horário
    // atual (entrada 05:24 às 07:57 = 2:33 trabalhados) — mas esse
    // trabalhado é PROVISÓRIO: saldo, hora extra e descartado ficam em
    // zero até a saída ser batida. No calendário e no relatório, sem
    // "agora", o período aberto soma 0 — é por isso que o dia 09/12
    // mostra 0:00 no calendário e 2:33 no Hoje.
    if (asOfMinutes != null && asOfMinutes > open) worked += asOfMinutes - open
  }
  if (sorted.length === 0) complete = false
  // C3: o dia só está completo quando a última batida é a saída (ou há
  // marcação). Intervalo como última batida deixa o dia pendente — antes,
  // [entrada, intervalo] contava como dia fechado com -6:00 no banco.
  const lastType = timeline.length > 0 ? timeline[timeline.length - 1].type : null
  if (complete && lastType !== 'saida') complete = false
  // 1.0.30 (A0): dia incompleto não tem saldo nem hora extra — a mesma
  // regra do dia contado (countedDay) passa a valer aqui também, para
  // Hoje, calendário e relatório não divergirem no mesmo dia.
  const provisional = !complete && open !== null && asOfMinutes != null && asOfMinutes > open
  // 1.0.31 — intervalo não tirado (CLT art. 71, § 4º; versão simples).
  // due: o intervalo devido no dia — a duração configurada quando o dia
  // tem carga esperada; em folga trabalhada, só quando o turno passa de
  // 6h (art. 71, § 1º: até 6h o intervalo é de 15 min ou inexiste, e o
  // app não presume 1h num turno curto). Sem batidas, due é 0.
  // taken: minutos de intervalo efetivamente batidos (pares intervalo→
  // volta completos; intervalo aberto sem volta não conta — a duração é
  // desconhecida). intervalPunched: houve batida de intervalo, mesmo sem
  // volta (ex.: dia em andamento no intervalo, ou sequência inválida).
  const span = timeline.length > 0 ? timeline[timeline.length - 1].t - timeline[0].t : 0
  const due = sorted.length === 0 ? 0 : expected > 0 ? breakMinutes : span > 360 ? breakMinutes : 0
  let taken = 0
  let intervalPunched = false
  let breakOpen: number | null = null
  for (const { type, t } of timeline) {
    if (type === 'intervalo') {
      intervalPunched = true
      if (breakOpen === null) breakOpen = t
    } else if (type === 'volta') {
      if (breakOpen !== null) { taken += Math.max(0, t - breakOpen); breakOpen = null }
    } else if (type === 'saida') {
      breakOpen = null // intervalo sem volta: duração desconhecida
    }
  }
  const direct = directBreak === true
  // suppressed: o que faltou do intervalo devido. Só existe quando o dia
  // foi marcado "Trabalhei direto" (due − batido) ou quando o intervalo
  // batido foi parcial (taken > 0 e < due). Sem batida e sem marcação o
  // desconto é automático — presume-se o intervalo tirado e nada é
  // suprimido. Dia incompleto: 0 (nada é devido até fechar).
  const suppressed = !complete ? 0
    : direct ? Math.max(0, due - taken)
    : taken > 0 && taken < due ? due - taken : 0
  const breakStatus: BreakStatus = due <= 0 ? 'none'
    : direct ? 'worked-direct'
    : intervalPunched ? 'taken'
    : 'auto-deducted'
  // Desconto automático (só no dia completo): sem batida de intervalo e
  // sem marcação, o trabalhado perde a duração configurada — como se o
  // intervalo tivesse sido tirado. Com batida, o pareamento já excluiu o
  // que foi batido; com marcação, não se desconta nada. Dia incompleto:
  // o trabalhado provisório continua bruto (regra 1.0.30, A0).
  if (complete && !direct && !intervalPunched && due > 0) {
    worked = Math.max(0, worked - due)
  }
  // 1.0.31: intervalo previsto mas não batido — o aviso continua, agora
  // informando que o intervalo foi descontado automaticamente. Com a
  // marcação "Trabalhei direto" não há aviso: a ausência é explicada.
  const missingBreak = breakMinutes > 0 && expected > 0 && sorted.length > 0
    && !intervalPunched && !direct
  // Saldo: o suprimido NÃO entra no banco nem na extra — quando o saldo
  // bruto é positivo, ele é abatido antes da tolerância e do limite
  // mínimo (nunca contar o mesmo minuto duas vezes). Com marcação, a
  // extra só nasce do que passar da carga líquida + intervalo.
  const rawBalance = worked - expected
  let balance = rawBalance > 0 ? rawBalance - suppressed : rawBalance
  // Tolerância (M4): saldo do dia com |saldo| <= tolerância conta como
  // zero — é o que o formulário sempre prometeu ("Saldos dentro da
  // tolerância contam como zero"). Vale para saldo, banco e extras.
  balance = Math.abs(balance) <= tolerance ? 0 : balance
  let overtime = balance > 0 ? balance : 0
  // Limite mínimo de hora extra por dia (1.0.27): depois da tolerância,
  // o extra positivo do dia abaixo do limite vira zero. Vale para o
  // extra total do dia (entrada antecipada, saída tardia e trabalho em
  // folga somados), não por batida. Igual ou maior que o limite, conta
  // o valor cheio. Saldo negativo não muda. Desligado, ignora o limite.
  let discardedOvertime = 0
  if (minOvertime?.enabled && overtime > 0 && overtime < minOvertime.minutes) {
    discardedOvertime = overtime
    overtime = 0
    balance = 0
  }
  if (!complete) {
    // Dia em andamento ou sem registro: saldo, extra e descartado zerados
    // até fechar (A0). O trabalhado provisório continua em `worked`.
    balance = 0
    overtime = 0
    discardedOvertime = 0
  }
  // Indenização de intervalo (1.0.31): só o suprimido acima de 5 min
  // (Tema 14 TST — até 5 min no total, nada devido). Não passa pela
  // tolerância de 10 min nem pelo limite mínimo de hora extra, e nunca
  // soma ao saldo, ao banco ou às extras.
  const indemnityMinutes = suppressed > 5 ? suppressed : 0
  let status: DayStatus
  if (invalid) status = 'invalido'
  else if (!complete) status = 'pendente' // sem batida ou período em andamento
  // Saldo negativo NÃO é inconsistência (1.0.24): é débito de horas — a
  // sequência de batidas está correta, só se trabalhou menos que a carga.
  // 'invalido' fica só para sequência fora do padrão (duas entradas
  // seguidas, saída antes da entrada etc.).
  else if (balance < 0) status = 'debito'
  else status = 'ok'
  return { worked, expected, balance, overtime, discardedOvertime, status, invalidSequence: invalid, complete, provisional, missingBreak, breakStatus, breakTakenMinutes: taken, breakSuppressedMinutes: suppressed, indemnityMinutes }
}

/** Cálculo do dia com o pareamento da meia-noite (C1): recebe TODAS as
 * batidas e a data do dia; exclui as batidas que o dia anterior consumiu
 * (a saída da madrugada) e emparelha a saída do dia seguinte que fecha
 * o período aberto neste dia. */
export function calcDayForDate(allPunches: Punch[], key: string, expected: number, tolerance: number, mark?: DayMark, asOfMinutes?: number, beforeCount = false, minOvertime?: { enabled: boolean; minutes: number }, breakMinutes = 0, directBreak = false): DayCalc {
  const remaining = remainingDayPunches(allPunches, key)
  const nextKey = dateKey(addDays(parseDateKey(key), 1))
  const nextP = allPunches.filter((p) => p.date === nextKey)
  return calcDay(remaining, expected, tolerance, mark, asOfMinutes, beforeCount, nextP, minOvertime, breakMinutes, directBreak)
}

export interface CountedDay {
  worked: number
  expected: number
  balance: number
  overtime: number
  /** Extra positivo descartado pelo limite mínimo de hora extra (min). */
  discardedOvertime: number
  status: DayStatus
  complete: boolean
  invalidSequence: boolean
  /** true quando o dia não tem registro próprio (sem batidas restantes). */
  noRecord: boolean
  /** true quando o trabalhado é provisório (dia em andamento, 1.0.30). */
  provisional: boolean
  /** true quando o intervalo previsto não foi batido (1.0.30). */
  missingBreak: boolean
  /** Indenização de intervalo do dia (art. 71, § 4º), em minutos — rubrica
   * separada, nunca somada a balance/overtime (1.0.31). */
  indemnityMinutes: number
  /** Como o intervalo foi tratado no dia (1.0.31). */
  breakStatus: BreakStatus
  /** Minutos de intervalo efetivamente batidos. */
  breakTakenMinutes: number
  /** Minutos de intervalo suprimidos. */
  breakSuppressedMinutes: number
}

/**
 * Saldo CONTADO do dia (M5/M7 — regra única para Hoje, mês e relatório):
 * - antes da contagem ou futuro: 0 (neutro);
 * - marcação abonada: 0; falta: -carga;
 * - dia de trabalho passado sem batida: -carga (falta implícita);
 * - dia com batidas mas sem fechar (período aberto): 0 até fechar (C3);
 * - dia fechado: saldo calculado (com tolerância, M4);
 * - folga com trabalho: o trabalhado soma como extra positivo.
 * O dia de hoje nunca debita por falta implícita: enquanto o dia não
 * acabou, sem batida o saldo contado é 0.
 */
export function countedDay(allPunches: Punch[], key: string, s: Settings, today: Date, mark?: DayMark, directBreakDays: string[] = []): CountedDay {
  const date = parseDateKey(key)
  if (isBeforeCountStart(key, s)) {
    return { worked: 0, expected: 0, balance: 0, overtime: 0, discardedOvertime: 0, status: 'antes-inicio', complete: true, invalidSequence: false, noRecord: true, provisional: false, missingBreak: false, indemnityMinutes: 0, breakStatus: 'none', breakTakenMinutes: 0, breakSuppressedMinutes: 0 }
  }
  const expected = expectedMinutes(date, s)
  const isFuture = diffDays(date, today) > 0
  const isToday = dateKey(date) === dateKey(today)
  if (isFuture) {
    return { worked: 0, expected: 0, balance: 0, overtime: 0, discardedOvertime: 0, status: 'pendente', complete: false, invalidSequence: false, noRecord: true, provisional: false, missingBreak: false, indemnityMinutes: 0, breakStatus: 'none', breakTakenMinutes: 0, breakSuppressedMinutes: 0 }
  }
  if (mark && mark.kind !== 'falta') {
    return { worked: 0, expected: 0, balance: 0, overtime: 0, discardedOvertime: 0, status: 'abonado', complete: true, invalidSequence: false, noRecord: false, provisional: false, missingBreak: false, indemnityMinutes: 0, breakStatus: 'none', breakTakenMinutes: 0, breakSuppressedMinutes: 0 }
  }
  if (mark && mark.kind === 'falta') {
    return { worked: 0, expected, balance: -expected, overtime: 0, discardedOvertime: 0, status: 'invalido', complete: true, invalidSequence: false, noRecord: false, provisional: false, missingBreak: false, indemnityMinutes: 0, breakStatus: 'none', breakTakenMinutes: 0, breakSuppressedMinutes: 0 }
  }
  const remaining = remainingDayPunches(allPunches, key)
  if (remaining.length === 0) {
    // Sem registro próprio no dia.
    if (isToday || expected === 0) {
      return { worked: 0, expected, balance: 0, overtime: 0, discardedOvertime: 0, status: 'pendente', complete: false, invalidSequence: false, noRecord: true, provisional: false, missingBreak: false, indemnityMinutes: 0, breakStatus: 'none', breakTakenMinutes: 0, breakSuppressedMinutes: 0 }
    }
    // Dia de trabalho passado sem batida: falta implícita, debita a carga.
    return { worked: 0, expected, balance: -expected, overtime: 0, discardedOvertime: 0, status: 'pendente', complete: false, invalidSequence: false, noRecord: true, provisional: false, missingBreak: false, indemnityMinutes: 0, breakStatus: 'none', breakTakenMinutes: 0, breakSuppressedMinutes: 0 }
  }
  const direct = directBreakDays.includes(key)
  const calc = calcDayForDate(allPunches, key, expected, s.toleranceMinutes, mark, undefined, false, minOvertimeOf(s), s.breakMinutes, direct)
  if (!calc.complete) {
    // Período aberto: fora do saldo até fechar (C3).
    return { worked: calc.worked, expected, balance: 0, overtime: 0, discardedOvertime: 0, status: 'pendente', complete: false, invalidSequence: calc.invalidSequence, noRecord: false, provisional: calc.provisional, missingBreak: calc.missingBreak, indemnityMinutes: 0, breakStatus: calc.breakStatus, breakTakenMinutes: calc.breakTakenMinutes, breakSuppressedMinutes: 0 }
  }
  return { worked: calc.worked, expected, balance: calc.balance, overtime: calc.overtime, discardedOvertime: calc.discardedOvertime, status: calc.status, complete: true, invalidSequence: calc.invalidSequence, noRecord: false, provisional: false, missingBreak: calc.missingBreak, indemnityMinutes: calc.indemnityMinutes, breakStatus: calc.breakStatus, breakTakenMinutes: calc.breakTakenMinutes, breakSuppressedMinutes: calc.breakSuppressedMinutes }
}

/** Soma trabalhado/saldo/extras num intervalo de datas (M5/M7): a mesma
 * função alimenta o banco de horas (Hoje), os totais do mês (Calendário)
 * e os totais do relatório — um só "saldo total", sem divergência.
 * `indemnity` é o total da indenização de intervalo (art. 71, § 4º) no
 * período — rubrica separada, nunca somada a balance/overtime (1.0.31). */
export function sumRange(punches: Punch[], marks: DayMark[], s: Settings, from: Date, to: Date, today: Date, directBreakDays: string[] = []): { worked: number; balance: number; overtime: number; indemnity: number } {
  let worked = 0
  let balance = 0
  let overtime = 0
  let indemnity = 0
  for (let d = new Date(from); diffDays(d, to) <= 0; d = addDays(d, 1)) {
    const key = dateKey(d)
    const mark = marks.find((m) => m.date === key)
    const c = countedDay(punches, key, s, today, mark, directBreakDays)
    worked += c.worked
    balance += c.balance
    overtime += c.overtime
    indemnity += c.indemnityMinutes
  }
  return { worked, balance, overtime, indemnity }
}

/** Primeira data que entra no banco de horas: a "Contagem começa em",
 * ou a data do registro mais antigo quando não há contagem definida. */
export function bankStartDate(punches: Punch[], marks: DayMark[], s: Settings): Date {
  if (s.countFrom) return parseDateKey(s.countFrom)
  let earliest: string | null = null
  for (const p of punches) if (!earliest || p.date < earliest) earliest = p.date
  for (const m of marks) if (!earliest || m.date < earliest) earliest = m.date
  return earliest ? parseDateKey(earliest) : new Date()
}

/** Próximo tipo de batida sugerido, conforme as batidas que já existem. */
export function nextPunchType(punches: Punch[]): PunchType {
  if (punches.length === 0) return 'entrada'
  const sorted = [...punches].sort((a, b) => toMinutes(a.time) - toMinutes(b.time))
  const last = sorted[sorted.length - 1]
  switch (last.type) {
    case 'entrada':
      return 'saida' // intervalo é opcional: a próxima lógica é a saída
    case 'intervalo':
      return 'volta'
    case 'volta':
      return 'saida'
    case 'saida':
      return 'entrada'
  }
}

/** Horários sugeridos do dia (entrada, intervalo, volta, saída). */
export function suggestions(s: Settings): { type: PunchType; time: string }[] {
  return [
    { type: 'entrada', time: s.expectedIn },
    { type: 'intervalo', time: s.expectedBreakStart },
    { type: 'volta', time: s.expectedBreakEnd },
    { type: 'saida', time: s.expectedOut },
  ]
}

/** Cor da bolinha do calendário para um dia. Recebe TODAS as batidas:
 * o pareamento da meia-noite (C1) é considerado — a saída da madrugada
 * pertence ao plantão do dia anterior e não conta como registro do dia. */
export function dotColor(
  date: Date,
  today: Date,
  s: Settings,
  allPunches: Punch[],
  mark?: DayMark,
  directBreakDays: string[] = [],
): 'verde' | 'vermelha' | 'preta' | 'roxa' | 'nenhuma' {
  // Dia antes do início da contagem: apagado, sem bolinha de nenhuma cor.
  if (!countsForBalance(date, s)) return 'nenhuma'
  if (mark && mark.kind !== 'falta') return 'roxa'
  // Falta marcada: bolinha vermelha (M15) — antes, a falta só era checada
  // no status e o dot ficava verde quando havia batidas no dia.
  if (mark && mark.kind === 'falta') return 'vermelha'
  const key = dateKey(date)
  const remaining = remainingDayPunches(allPunches, key)
  const isFuture = diffDays(date, today) > 0
  const isToday = key === dateKey(today)
  if (remaining.length === 0) {
    // Folga automática sem batida: só o selo "Folga", sem bolinha.
    if (isFolga(date, s)) return 'nenhuma'
    if (isFuture || isToday) return 'preta' // ainda sem batida
    return 'vermelha' // dia de trabalho passado sem registro
  }
  const calc = calcDayForDate(allPunches, key, expectedMinutes(date, s), s.toleranceMinutes, mark, undefined, false, minOvertimeOf(s), s.breakMinutes, directBreakDays.includes(dateKey(date)))
  if (calc.invalidSequence) return 'vermelha'
  if (!calc.complete) {
    // Período em andamento: verde se é hoje/futuro, vermelho se ficou aberto num dia passado.
    return isFuture || isToday ? 'verde' : 'vermelha'
  }
  // Dia completo com sequência válida: bolinha verde mesmo com saldo
  // negativo (1.0.24). O saldo negativo é débito, não erro de registro —
  // o valor continua em vermelho na tela do dia, que é o sinal do débito.
  return 'verde'
}

export function uid(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}

// ---------------------------------------------------------------------------
// Validação de backup JSON (C2): um backup com batida sem time/type/date
// era aceito, salvo, e depois toda abertura do app quebrava em toMinutes.
// Agora a importação valida tudo antes de aplicar, e o store guardado é
// recuperado (o inválido é descartado) em vez de travar o app.
// ---------------------------------------------------------------------------
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/

function isValidDateKey(k: unknown): k is string {
  if (typeof k !== 'string' || !DATE_RE.test(k)) return false
  const d = parseDateKey(k)
  if (Number.isNaN(d.getTime())) return false
  // O construtor de Date normaliza mês/dia fora da faixa (13 → janeiro do
  // ano seguinte, dia 40 → mês seguinte): confere se a data montada bate
  // com o texto, senão "2026-13-40" passaria como válida.
  const [y, m, day] = k.split('-').map(Number)
  return d.getFullYear() === y && d.getMonth() === m - 1 && d.getDate() === day
}

export function isValidPunch(p: unknown): p is Punch {
  if (!p || typeof p !== 'object') return false
  const q = p as Record<string, unknown>
  return typeof q.id === 'string' && !!q.id
    && isValidDateKey(q.date)
    && typeof q.time === 'string' && TIME_RE.test(q.time)
    && typeof q.type === 'string' && q.type in PUNCH_LABEL
}

export function isValidMark(m: unknown): m is DayMark {
  if (!m || typeof m !== 'object') return false
  const q = m as Record<string, unknown>
  return isValidDateKey(q.date)
    && typeof q.kind === 'string' && q.kind in MARK_LABEL
}

function isNumInRange(v: unknown, min: number, max: number): boolean {
  return typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max
}

/** Valida as configurações de um backup (C2): campo presente com tipo
 * ou faixa errados invalida o backup; campo ausente (backup v1) vale o
 * padrão. Devolve as configurações normalizadas ou null. */
export function validateSettings(s: unknown): Settings | null {
  if (!s || typeof s !== 'object') return null
  const q = s as Record<string, unknown>
  if (q.scale !== undefined && q.scale !== 'manual' && q.scale !== '5x2' && q.scale !== '6x1' && q.scale !== '12x36') return null
  if (q.weeklyMinutes !== undefined) {
    if (!Array.isArray(q.weeklyMinutes) || q.weeklyMinutes.length !== 7 || (q.weeklyMinutes as unknown[]).some((n) => !isNumInRange(n, 0, 1440))) return null
  }
  if (q.workdayMinutes !== undefined && !isNumInRange(q.workdayMinutes, 0, 1440)) return null
  if (q.workdaySpanMinutes !== undefined && !isNumInRange(q.workdaySpanMinutes, 0, 1440)) return null
  if (q.breakMinutes !== undefined && !isNumInRange(q.breakMinutes, 0, 1440)) return null
  if (q.toleranceMinutes !== undefined && !isNumInRange(q.toleranceMinutes, 0, 1440)) return null
  if (q.minOvertimeEnabled !== undefined && typeof q.minOvertimeEnabled !== 'boolean') return null
  if (q.minOvertimeMinutes !== undefined && !isNumInRange(q.minOvertimeMinutes, 0, 120)) return null
  if (q.initialBalanceMinutes !== undefined && (typeof q.initialBalanceMinutes !== 'number' || !Number.isFinite(q.initialBalanceMinutes))) return null
  for (const k of ['expectedIn', 'expectedBreakStart', 'expectedBreakEnd', 'expectedOut'] as const) {
    if (q[k] !== undefined && (typeof q[k] !== 'string' || !TIME_RE.test(q[k]))) return null
  }
  if (q.companyName !== undefined && typeof q.companyName !== 'string') return null
  if (q.role !== undefined && typeof q.role !== 'string') return null
  if (q.anchorDate !== undefined && q.anchorDate !== null && !isValidDateKey(q.anchorDate)) return null
  if (q.countFrom !== undefined && q.countFrom !== null && !isValidDateKey(q.countFrom)) return null
  if (q.autoBackup !== undefined && q.autoBackup !== 'off' && q.autoBackup !== 'daily' && q.autoBackup !== 'weekly' && q.autoBackup !== 'monthly') return null
  if (q.lastAutoBackupAt !== undefined && q.lastAutoBackupAt !== null && typeof q.lastAutoBackupAt !== 'string') return null
  if (q.customLoad !== undefined && typeof q.customLoad !== 'boolean') return null
  const merged: Settings = {
    ...DEFAULT_SETTINGS,
    ...(typeof q.companyName === 'string' ? { companyName: q.companyName } : {}),
    ...(typeof q.role === 'string' ? { role: q.role } : {}),
    ...(typeof q.scale === 'string' ? { scale: q.scale as Scale } : {}),
    ...(Array.isArray(q.weeklyMinutes) ? { weeklyMinutes: [...(q.weeklyMinutes as number[])] } : {}),
    ...(typeof q.workdayMinutes === 'number' ? { workdayMinutes: q.workdayMinutes } : {}),
    ...(typeof q.workdaySpanMinutes === 'number' ? { workdaySpanMinutes: q.workdaySpanMinutes } : {}),
    ...(typeof q.customLoad === 'boolean' ? { customLoad: q.customLoad } : {}),
    ...(typeof q.expectedIn === 'string' ? { expectedIn: q.expectedIn } : {}),
    ...(typeof q.expectedBreakStart === 'string' ? { expectedBreakStart: q.expectedBreakStart } : {}),
    ...(typeof q.expectedBreakEnd === 'string' ? { expectedBreakEnd: q.expectedBreakEnd } : {}),
    ...(typeof q.expectedOut === 'string' ? { expectedOut: q.expectedOut } : {}),
    ...(typeof q.breakMinutes === 'number' ? { breakMinutes: q.breakMinutes } : {}),
    ...(typeof q.toleranceMinutes === 'number' ? { toleranceMinutes: q.toleranceMinutes } : {}),
    ...(typeof q.minOvertimeEnabled === 'boolean' ? { minOvertimeEnabled: q.minOvertimeEnabled } : {}),
    ...(typeof q.minOvertimeMinutes === 'number' ? { minOvertimeMinutes: q.minOvertimeMinutes } : {}),
    ...(typeof q.initialBalanceMinutes === 'number' ? { initialBalanceMinutes: q.initialBalanceMinutes } : {}),
    ...(q.anchorDate === null || typeof q.anchorDate === 'string' ? { anchorDate: q.anchorDate as string | null } : {}),
    ...(q.countFrom === null || typeof q.countFrom === 'string' ? { countFrom: q.countFrom as string | null } : {}),
    ...(typeof q.autoBackup === 'string' ? { autoBackup: q.autoBackup as Settings['autoBackup'] } : {}),
    ...(q.lastAutoBackupAt === null || typeof q.lastAutoBackupAt === 'string' ? { lastAutoBackupAt: q.lastAutoBackupAt as string | null } : {}),
  }
  return normalizeSettings(merged)
}

/** Valida um backup JSON inteiro (C2): cada batida, cada marcação e as
 * configurações. Devolve os dados normalizados ou null quando inválido —
 * nada é aplicado nesse caso. Aceita v1 (campos ausentes valem os padrões)
 * e v3 (campos app/version ignorados).
 * 1.0.31: valida também `directBreakDays` (dias marcados "Trabalhei
 * direto sem intervalo"): ausente em backup antigo vale lista vazia;
 * presente, tem de ser um array de datas válidas. */
export function validateBackupData(data: unknown): { settings: Settings; punches: Punch[]; marks: DayMark[]; directBreakDays: string[] } | null {
  if (!data || typeof data !== 'object') return null
  const d = data as Record<string, unknown>
  if (!Array.isArray(d.punches)) return null
  const punches: Punch[] = []
  for (const p of d.punches as unknown[]) {
    if (!isValidPunch(p)) return null
    punches.push({
      id: p.id, date: p.date, time: p.time, type: p.type,
      ...(typeof p.tag === 'string' ? { tag: p.tag } : {}),
      ...(typeof p.note === 'string' ? { note: p.note } : {}),
      ...(typeof p.location === 'string' ? { location: p.location } : {}),
      ...(typeof p.lat === 'number' ? { lat: p.lat } : {}),
      ...(typeof p.lng === 'number' ? { lng: p.lng } : {}),
      ...(typeof p.photo === 'string' ? { photo: p.photo } : {}),
    })
  }
  const marks: DayMark[] = []
  if (d.marks !== undefined) {
    if (!Array.isArray(d.marks)) return null
    for (const m of d.marks as unknown[]) {
      if (!isValidMark(m)) return null
      marks.push({ date: m.date, kind: m.kind, ...(typeof m.note === 'string' ? { note: m.note } : {}) })
    }
  }
  const directBreakDays: string[] = []
  if (d.directBreakDays !== undefined) {
    if (!Array.isArray(d.directBreakDays)) return null
    for (const k of d.directBreakDays as unknown[]) {
      if (!isValidDateKey(k)) return null
      directBreakDays.push(k)
    }
  }
  const settings = d.settings == null ? { ...DEFAULT_SETTINGS } : validateSettings(d.settings)
  if (!settings) return null
  return { settings, punches, marks, directBreakDays }
}

/** Recupera as configurações de um store guardado: aproveita os campos
 * válidos e ignora os inválidos (com limites) em vez de zerar tudo. */
function sanitizeSettings(s: unknown): Settings {
  if (!s || typeof s !== 'object') return { ...DEFAULT_SETTINGS }
  const q = s as Record<string, unknown>
  const out = { ...DEFAULT_SETTINGS }
  if (typeof q.companyName === 'string') out.companyName = q.companyName
  if (typeof q.role === 'string') out.role = q.role
  if (q.scale === 'manual' || q.scale === '5x2' || q.scale === '6x1' || q.scale === '12x36') out.scale = q.scale
  if (Array.isArray(q.weeklyMinutes) && q.weeklyMinutes.length === 7 && (q.weeklyMinutes as unknown[]).every((n) => typeof n === 'number' && Number.isFinite(n))) {
    out.weeklyMinutes = (q.weeklyMinutes as number[]).map((n) => Math.min(1440, Math.max(0, Math.round(n))))
  }
  if (typeof q.workdayMinutes === 'number' && Number.isFinite(q.workdayMinutes)) out.workdayMinutes = Math.min(1440, Math.max(0, Math.round(q.workdayMinutes)))
  if (typeof q.workdaySpanMinutes === 'number' && Number.isFinite(q.workdaySpanMinutes)) out.workdaySpanMinutes = Math.min(1440, Math.max(0, Math.round(q.workdaySpanMinutes)))
  if (typeof q.customLoad === 'boolean') out.customLoad = q.customLoad
  for (const k of ['expectedIn', 'expectedBreakStart', 'expectedBreakEnd', 'expectedOut'] as const) {
    if (typeof q[k] === 'string' && TIME_RE.test(q[k])) out[k] = q[k]
  }
  if (typeof q.breakMinutes === 'number' && Number.isFinite(q.breakMinutes)) out.breakMinutes = Math.min(1440, Math.max(0, Math.round(q.breakMinutes)))
  if (typeof q.toleranceMinutes === 'number' && Number.isFinite(q.toleranceMinutes)) out.toleranceMinutes = Math.min(1440, Math.max(0, Math.round(q.toleranceMinutes)))
  // Limite mínimo de hora extra (1.0.27): fora de 0–120 volta para a faixa.
  if (typeof q.minOvertimeEnabled === 'boolean') out.minOvertimeEnabled = q.minOvertimeEnabled
  if (typeof q.minOvertimeMinutes === 'number' && Number.isFinite(q.minOvertimeMinutes)) out.minOvertimeMinutes = Math.min(120, Math.max(0, Math.round(q.minOvertimeMinutes)))
  if (typeof q.initialBalanceMinutes === 'number' && Number.isFinite(q.initialBalanceMinutes)) out.initialBalanceMinutes = Math.round(q.initialBalanceMinutes)
  if (q.anchorDate === null || isValidDateKey(q.anchorDate)) out.anchorDate = q.anchorDate as string | null
  if (q.countFrom === null || isValidDateKey(q.countFrom)) out.countFrom = q.countFrom as string | null
  if (q.autoBackup === 'off' || q.autoBackup === 'daily' || q.autoBackup === 'weekly' || q.autoBackup === 'monthly') out.autoBackup = q.autoBackup
  if (q.lastAutoBackupAt === null || typeof q.lastAutoBackupAt === 'string') out.lastAutoBackupAt = q.lastAutoBackupAt as string | null
  // m25: se a carga foi limitada e deixou de ser um padrão da escala, ela
  // é personalizada — senão o normalizeSettings abaixo a reporia pelo
  // padrão (um workdayMinutes corrompido de 99999 viraria 528 em vez de 1440).
  if ((out.scale === '5x2' || out.scale === '6x1') && !out.customLoad) {
    const standards = out.scale === '5x2' ? [528, 504, 480] : [440, 420, 400]
    if (!standards.includes(out.workdayMinutes)) out.customLoad = true
  }
  return normalizeSettings(out)
}

/** Recupera um store guardado (C2): aproveita as batidas e marcações
 * válidas e as configurações válidas; o inválido é descartado em vez de
 * travar a abertura do app. 1.0.31: aproveita também os dias marcados
 * "Trabalhei direto" válidos; os inválidos são descartados. */
export function sanitizeStore(data: unknown): { settings: Settings; punches: Punch[]; marks: DayMark[]; directBreakDays: string[] } {
  const valid = validateBackupData(data)
  if (valid) return valid
  const d = (data && typeof data === 'object' ? data : {}) as Record<string, unknown>
  const punches = (Array.isArray(d.punches) ? d.punches : []).filter(isValidPunch)
  const marks = (Array.isArray(d.marks) ? d.marks : []).filter(isValidMark)
  const directBreakDays = (Array.isArray(d.directBreakDays) ? d.directBreakDays : []).filter(isValidDateKey)
  return { settings: sanitizeSettings(d.settings), punches, marks, directBreakDays }
}
