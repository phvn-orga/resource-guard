// What the mod knows without the engine: how to read what the system and the
// scripts print, which session each program belongs to, when memory is low and
// who hears of it, and every word the agent reads. Sizes are in MiB.

import type { ResourceGuardMemory, ResourceGuardProgram, ResourceGuardShortage } from '../types'

// ---- The machine's memory ----

const KIB_PER_MIB = 1024

/**
 * From `/proc/meminfo` and `/proc/pressure/memory`, or from what machine.ps1
 * prints in the same form; null when the text says nothing of it.
 */
export const memoryFrom = (meminfo: string, pressure: string | null, at: number): ResourceGuardMemory | null => {
  const field = (name: string) => {
    const found = new RegExp(`^${name}:\\s*(\\d+)`, 'm').exec(meminfo)
    return found ? Number(found[1]) / KIB_PER_MIB : null
  }
  const total = field('MemTotal')
  const available = field('MemAvailable')
  if (!total || available === null) return null
  const swapTotal = field('SwapTotal') ?? 0
  const waited = pressure === null ? null : /^some avg10=([\d.]+)/m.exec(pressure)
  return {
    at,
    total,
    // Windows refuses memory past what it can commit, however much of it is free.
    available: Math.min(available, field('CommitFree') ?? Infinity),
    swapTotal,
    swapUsed: swapTotal - (field('SwapFree') ?? swapTotal),
    pressure: waited ? Number(waited[1]) : null,
  }
}

/** Under `low`, memory is short; from `room`, there is room again. */
export type Limits = { low: number; room: number }

const LOW_PERCENT = 10
const ROOM_FACTOR = 1.5

export const limitsFrom = (options: Readonly<Record<string, unknown>>, total: number): Limits => {
  const given = Number(options.lowPercent)
  const percent = given > 0 && given <= 50 ? given : LOW_PERCENT
  const low = (total * percent) / 100
  return { low, room: low * ROOM_FACTOR }
}

/** How long there must be room before a shortage is over: memory that comes and goes is one shortage, not several. */
const ROOM_MS = 30_000

/** The shortage as the last reading leaves it. */
export const shortageAfter = (held: ResourceGuardShortage | null, available: number, limits: Limits, now: number): ResourceGuardShortage | null => {
  if (held === null) return available < limits.low ? { since: now, told: null, isWaiting: false, roomSince: null } : null
  if (available < limits.room) return held.roomSince === null ? held : { ...held, roomSince: null }
  if (held.roomSince === null) return { ...held, roomSince: now }
  return now - held.roomSince >= ROOM_MS ? null : held
}

// ---- Names ----

/** A word of a command line that may be shown: anything else could hold a secret, or words meant for the agent that reads it. */
const named = (word: string | undefined) => (word !== undefined && /^[\w.@+-]{1,80}$/.test(word) ? word : null)

/** The last part of a path that names something: a folder named by a version, or `index.js`, says less than the one above. */
const lastName = (path: string, vague: RegExp) =>
  named(
    path
      .split(/[\\/]/)
      .reverse()
      .find(part => /[a-z]/i.test(part) && !vague.test(part)),
  )

const VAGUE_PROGRAM = /^versions$/i
const VAGUE_SCRIPT = /^((index|main|cli|server|app|start|run)(\.\w+)?|dist|build|out|src|lib|bin|scripts|\.+)$/i

// The options of `java` whose value is the next word.
const JAVA_VALUES = ['-cp', '-classpath', '--class-path', '-p', '--module-path', '--add-modules', '--add-opens', '--add-exports', '--add-reads']

const javaMain = (args: readonly string[]): string | null => {
  const jar = args.indexOf('-jar')
  if (jar >= 0) return lastName(args[jar + 1] ?? '', VAGUE_PROGRAM)
  const main = args.find((a, i) => !/^[-@]/.test(a) && !JAVA_VALUES.includes(args[i - 1] ?? ''))
  // A class in a package, or the module it is in.
  return main !== undefined && /^[\w$]+(\.[\w$]+)+(\/[\w$.]+)?$/.test(main) ? main.slice(0, 80) : null
}

const scriptMain = (args: readonly string[]): string | null => {
  const module = args.indexOf('-m')
  if (module === 0) return named(args[1])
  const script = args.find(a => !a.startsWith('-') && /\.([cm]?[jt]sx?|py|rb|php|dll)$|[\\/]node_modules[\\/]/.test(a))
  if (script === undefined) return null
  const inPackage = /.*[\\/]node_modules[\\/](?:\.bin[\\/])?((?:@[^\\/]+[\\/])?[^\\/]+)/.exec(script)?.[1]
  return inPackage === undefined ? lastName(script, VAGUE_SCRIPT) : inPackage.split(/[\\/]/).every(p => named(p)) ? inPackage.replace('\\', '/') : null
}

/** What a program is called, from its command line: its file's name, and for a language's runtime what it runs. */
export const nameOf = (commandLine: string): string => {
  const words = (commandLine.match(/"[^"]*"|\S+/g) ?? []).map(w => w.replaceAll('"', ''))
  const program = (lastName(words[0] ?? '', VAGUE_PROGRAM) ?? 'unnamed').replace(/\.exe$/i, '').replace(/^-/, '')
  const args = words.slice(1)
  const main = /^javaw?$/i.test(program) ? javaMain(args) : /^(node|bun|deno|tsx|python[\d.]*w?|ruby|php|dotnet)$/i.test(program) ? scriptMain(args) : null
  return main === null ? program : `${program} ${main}`
}

/** Claude Code itself, by its name: one that has started nothing yet is known by nothing else. */
const isClaudeCode = (name: string) => /^(claude|(node|bun) @anthropic-ai\/claude-code)$/i.test(name)

/** What only starts something else: the program it runs is the one worth naming. */
const isLauncher = (name: string) => /^(sh|bash|zsh|dash|fish|ksh|cmd|powershell|pwsh|conhost|env|timeout|nohup|setsid|nice|systemd-run|xvfb-run)$/i.test(name)

// ---- Which session each program belongs to ----

/** A session, by the process id of its Claude Code, which a /clear keeps. */
type Session = number

/** A program with the session it belongs to. */
export type OwnedProgram = ResourceGuardProgram & {
  session: Session
  /** The conversation that started it. */
  conversation: string
  /** That Claude Code has ended, and left it running. */
  isLeft: boolean
}

/** Under it, a program changes nothing: the shell of a command, a `tail`. */
const PROGRAM_MIN = 10

/** The programs the sessions of the machine started. */
export type Programs = {
  /** When they were listed (ms). */
  at: number
  list: OwnedProgram[]
  /** The sessions started by another one's agent, each with that one: their programs count as its own. */
  nested: Record<Session, Session>
}

type Process = { pid: number; parent: number; age: number; commandLine: string; own: number; shared: number }
type Origin = { session: Session; conversation: string; isProgram: boolean }

/** What programs.sh and machine.ps1 print, process by process. */
const read = (text: string) => {
  const processes = new Map<number, Process>()
  const origins = new Map<number, Origin>()
  const sizes = new Map<number, { own: number; shared: number }>()
  for (const line of text.split(/\r?\n/)) {
    const variable = /^(\d+)\/environ:CLAUDE_(CODE_SESSION_ID|CODE_CHILD_SESSION|PID)=(.*)$/.exec(line)
    const size = variable ? null : /^m (\d+) (\d+) (\d+) (\d+)$/.exec(line)
    const process = variable || size ? null : /^p (\d+) +(\d+) +(\d+) (.*)$/.exec(line)
    if (variable) {
      const pid = Number(variable[1])
      const origin = origins.get(pid) ?? { session: 0, conversation: '', isProgram: false }
      if (variable[2] === 'PID') origin.session = Number(variable[3]) || 0
      else if (variable[2] === 'CODE_SESSION_ID') origin.conversation = variable[3]!
      else origin.isProgram = true
      origins.set(pid, origin)
    } else if (size) {
      sizes.set(Number(size[1]), { own: (Number(size[2]) + Number(size[4])) / KIB_PER_MIB, shared: Number(size[3]) / KIB_PER_MIB })
    } else if (process) {
      const pid = Number(process[1])
      processes.set(pid, { pid, parent: Number(process[2]), age: Number(process[3]), commandLine: process[4]!, own: 0, shared: 0 })
    }
  }
  for (const [pid, size] of sizes) Object.assign(processes.get(pid) ?? {}, size)
  return { processes, origins }
}

/** Whether `process` was there when one of that age started. The system uses a process id again: a younger process is not its parent, nor its session. */
const isOlder = (process: Process | undefined, age: number): process is Process => process !== undefined && process.age >= age - 2

/** From a process up, as far as its parents still run. */
function* ancestry(processes: ReadonlyMap<number, Process>, from: number) {
  const seen = new Set<number>()
  let p = processes.get(from)
  while (p !== undefined && !seen.has(p.pid)) {
    seen.add(p.pid)
    yield p
    const parent = processes.get(p.parent)
    p = isOlder(parent, p.age) ? parent : undefined
  }
}

/**
 * The programs the sessions started, from what the script printed: a program
 * inherits its session's variables, which still tell it once it is detached.
 * One that dropped them belongs to the session of the program that started it.
 * What Claude Code starts for itself, such as an MCP server, has no
 * CLAUDE_CODE_CHILD_SESSION and is nobody's to stop.
 *
 * `toCloseFirst` is what the kernel should close before the rest: all of them,
 * but for the sessions themselves and what they run in.
 */
export const programsFrom = (text: string, at: number): Programs & { toCloseFirst: number[] } => {
  const { processes, origins } = read(text)

  const originOf = (pid: number): Origin | null => {
    for (const p of ancestry(processes, pid)) {
      const origin = origins.get(p.pid)
      if (origin) return origin.isProgram && origin.session > 0 ? origin : null
    }
    return null
  }
  const isRunning = (session: Session, age: number) => isOlder(processes.get(session), age)

  const nested: Programs['nested'] = {}
  const topOf = (session: Session): Session => {
    const seen = [session]
    for (;;) {
      const current = seen.at(-1)!
      const above = originOf(current)
      if (above === null || seen.includes(above.session) || !isRunning(above.session, processes.get(current)!.age)) return current
      seen.push(above.session)
    }
  }

  const owners = new Map<number, { session: Session; conversation: string; isLeft: boolean }>()
  for (const p of processes.values()) {
    const origin = originOf(p.pid)
    if (origin === null) continue
    const isLeft = !isRunning(origin.session, p.age)
    const session = isLeft ? origin.session : topOf(origin.session)
    if (session !== origin.session) nested[origin.session] = session
    owners.set(p.pid, { session, conversation: origin.conversation, isLeft })
  }

  const sessions = new Set([...origins.values()].map(o => o.session))
  for (const p of processes.values()) if (isClaudeCode(nameOf(p.commandLine))) sessions.add(p.pid)

  // One program: a process, and what it started in turn for the same session.
  // A session started by an agent is one by itself, apart from what it runs.
  const members = new Map<number, Process[]>()
  for (const [pid, owner] of owners) {
    const line: Process[] = []
    for (const p of ancestry(processes, pid)) {
      if (owners.get(p.pid)?.session !== owner.session || (sessions.has(p.pid) && p.pid !== pid)) break
      line.push(p)
      if (sessions.has(p.pid)) break
    }
    const head = line.findLast(p => !isLauncher(nameOf(p.commandLine))) ?? line.at(-1)!
    members.set(head.pid, [...(members.get(head.pid) ?? []), processes.get(pid)!])
  }

  const list = [...members].map(([pid, group]): OwnedProgram => {
    const head = processes.get(pid)!
    const size = (p: Process) => p.own + p.shared
    const largest = group.reduce((a, b) => (size(b) > size(a) ? b : a))
    const names = [nameOf(head.commandLine), nameOf(largest.commandLine)]
    return {
      pid,
      name: names[0] === names[1] ? names[0]! : `${names[0]} (mostly ${names[1]})`,
      // Memory shared within the group is there once.
      memory: group.reduce((sum, p) => sum + p.own, 0) + Math.max(...group.map(p => p.shared)),
      startedAt: at - head.age * 1000,
      ...owners.get(pid)!,
    }
  })

  const spared = new Set<number>()
  for (const session of sessions) for (const p of ancestry(processes, session)) spared.add(p.pid)
  return {
    at,
    list: list.filter(p => p.memory >= PROGRAM_MIN).sort((a, b) => b.memory - a.memory),
    nested,
    toCloseFirst: [...owners.keys()].filter(pid => !spared.has(pid)),
  }
}

// ---- Who holds what ----

const sum = (programs: readonly ResourceGuardProgram[]) => programs.reduce((total, p) => total + p.memory, 0)

/** The machine's programs as one session sees them. */
export type Shares = {
  /** The session these are for; the one whose agent started it, when there is one. */
  me: Session
  /** When the programs were listed (ms). */
  at: number
  /** What `me` holds in all, as the other sessions count it. */
  held: number
  mine: OwnedProgram[]
  others: OwnedProgram[]
  /** Left by sessions that have ended. */
  left: OwnedProgram[]
}

/** `session` is the process id of the session's Claude Code, `conversation` its id: a resumed conversation keeps what it left running. */
export const sharesOf = (programs: Programs, session: Session, conversation: string): Shares => {
  const me = programs.nested[session] ?? session
  // A session started by an agent is a program of that one's session, not its own.
  const list = programs.list.filter(p => p.pid !== session)
  const isMine = (p: OwnedProgram) => (p.isLeft ? p.conversation === conversation : p.session === me)
  const rest = list.filter(p => !isMine(p))
  const held = sum(programs.list.filter(p => !p.isLeft && p.session === me))
  return { me, at: programs.at, held, mine: list.filter(isMine), others: rest.filter(p => !p.isLeft), left: rest.filter(p => p.isLeft) }
}

const HOLDS_MIN = 1024
const HOLDS_MAX_SESSIONS = 3

/** What each other session that still runs holds. */
const totalsOf = (others: readonly OwnedProgram[]) => {
  const totals = new Map<Session, number>()
  for (const p of others) totals.set(p.session, (totals.get(p.session) ?? 0) + p.memory)
  return totals
}

/** Whether the session is one of those that hold the most, and enough for stopping its programs to help. */
export const holdsMuch = (shares: Shares): boolean => {
  const held = sum(shares.mine)
  return held >= HOLDS_MIN && [...totalsOf(shares.others).values()].filter(total => total > held).length < HOLDS_MAX_SESSIONS
}

// ---- Announced launches ----

/** What an agent said it is about to start. */
export type Launch = {
  session: Session
  what: string
  /** What it expects to take; null when it did not say. */
  memory: number | null
  /** When it was announced (ms). */
  at: number
  /** What its session held then: what it takes since counts as the launch showing. Null when it was not known. */
  held: number | null
}

/** How long a launch is counted when it does not show. */
export const LAUNCH_MS = 5 * 60_000

/**
 * The launches still to come, and the memory they have yet to take; `shown`
 * are those whose memory is all in the figures. A session's launches show
 * together, in what it took since the first.
 */
export const launchesToCome = (launches: readonly Launch[], shares: Shares, now: number): { list: Launch[]; memory: number; shown: Launch[] } => {
  const totals = totalsOf(shares.others).set(shares.me, shares.held)
  const live = launches.filter(l => now - l.at < LAUNCH_MS)
  const shown: Launch[] = []
  let memory = 0
  const list = [...new Set(live.map(l => l.session))].flatMap(session => {
    const given = live.filter(l => l.session === session)
    const expected = given.reduce((total, l) => total + (l.memory ?? 0), 0)
    const held = given.map(l => l.held).filter(h => h !== null)
    // Nothing is known of what it took when it was announced after the programs were listed.
    const isKnown = held.length === given.length && given.every(l => l.at <= shares.at)
    const taken = !isKnown ? 0 : Math.max(0, (totals.get(session) ?? 0) - Math.min(...held))
    const rest = Math.max(0, expected - taken)
    memory += rest
    if (expected === 0 || rest > 0) return given
    shown.push(...given)
    return []
  })
  return { list: list.sort((a, b) => a.at - b.at), memory, shown }
}

// ---- The tool ----

export const TOOL_FULL_NAME = 'mcp__resource-guard__check_machine'

export const TOOL = {
  name: 'check_machine',
  description: [
    'Tells what this machine can still take: the memory available, the programs this session still runs and since when, what the other sessions use and what they are about to start. Several sessions share the machine, and none sees what the others run.',
    'Call it before starting something heavy, every time, even if you checked a while ago: a game, a desktop application, a browser, a whole build or test suite, a decompiler, a container, a local model, several tools at once, anything you expect to take about 1 GiB or more. Ordinary commands do not need it.',
    'Say what you are about to start and the memory you expect it to take: the other sessions count it from then on. Nothing is refused, you decide. When memory would run short, first stop what you started and no longer need, start less, or start it later.',
    'Without arguments, it only answers. A subagent may call it.',
  ].join('\n'),
  inputSchema: {
    type: 'object',
    properties: {
      what: { type: 'string', description: 'What you are about to start, in a few words, for the other sessions to read.' },
      memoryGib: { type: 'number', description: 'The memory you expect it to take in all, in GiB. An estimate is enough.' },
    },
    additionalProperties: false,
  },
}

const WHAT_MAX = 120

export const askFrom = (input: Readonly<Record<string, unknown>>): { what: string | null; memory: number | null } | { error: string } => {
  const what = typeof input.what === 'string' ? input.what.replace(/[\s"]+/g, ' ').trim().slice(0, WHAT_MAX) : ''
  if (input.memoryGib === undefined || input.memoryGib === null) return { what: what || null, memory: null }
  const memory = Number(input.memoryGib)
  if (!(memory > 0)) return { error: 'memoryGib must be a number above 0, in GiB.' }
  if (!what) return { error: 'Say in `what` what you are about to start.' }
  return { what, memory: memory * 1024 }
}

// ---- Words ----

const sizeText = (mib: number) => (mib >= 1000 ? `${(mib / 1024).toFixed(1)} GiB` : `${Math.round(mib)} MiB`)

const ageText = (ms: number) => {
  const minutes = Math.floor(ms / 60_000)
  if (minutes < 1) return `${Math.max(0, Math.round(ms / 1000))} s`
  if (minutes < 60) return `${minutes} min`
  const hours = Math.floor(minutes / 60)
  return hours < 48 ? `${hours} h ${minutes % 60} min` : `${Math.floor(hours / 24)} days`
}

const LISTED = 10

const programsText = (programs: readonly ResourceGuardProgram[], now: number) => {
  const rest = programs.slice(LISTED)
  return [
    ...programs.slice(0, LISTED).map(p => `- ${p.name}: ${sizeText(p.memory)}, process ${p.pid}, started ${ageText(now - p.startedAt)} ago`),
    ...(rest.length > 0 ? [`- ${rest.length} smaller: ${sizeText(sum(rest))}`] : []),
  ].join('\n')
}

const NAMED_ELSEWHERE = 4

/** What programs of other sessions hold, the largest by name. */
const heldText = (who: string, programs: readonly OwnedProgram[]) =>
  `${who} ${sizeText(sum(programs))}: ${programs
    .slice(0, NAMED_ELSEWHERE)
    .map(p => `${p.name} ${sizeText(p.memory)}`)
    .join(', ')}${programs.length > NAMED_ELSEWHERE ? `, and ${programs.length - NAMED_ELSEWHERE} smaller` : ''}.`

const LAUNCHES_LISTED = 5

const memoryText = (m: ResourceGuardMemory) =>
  [
    `Available: ${sizeText(m.available)} of ${sizeText(m.total)}.`,
    ...(m.swapTotal > 0 ? [`Swap used: ${sizeText(m.swapUsed)} of ${sizeText(m.swapTotal)}.`] : []),
    ...(m.pressure !== null && m.pressure >= 1 ? [`Programs waited for memory ${Math.round(m.pressure)}% of the last ten seconds.`] : []),
  ].join(' ')

/** What the tool answers. `shares` is null when the programs could not be listed; `launch` is what the call announces, `launches` what the others did. */
export const answerText = (a: {
  memory: ResourceGuardMemory
  shares: Shares | null
  launch: Launch | null
  launches: { list: Launch[]; memory: number }
  limits: Limits
  isShort: boolean
  /** The caller outlives its turn: it can be told later. A subagent does not. */
  canBeTold: boolean
  now: number
}): string => {
  const { memory, shares, launch, launches, limits, now } = a
  const parts = [memoryText(memory)]
  if (a.isShort) parts.push(`Memory is low. Start nothing heavy now${launch === null ? '' : a.canBeTold ? ': you will be told when there is room again' : ': if the work cannot go on without it, end it there and report what was put off'}.`)
  if (shares === null) parts.push('The programs could not be listed.')
  else {
    parts.push(shares.mine.length > 0 ? `This session's programs, ${sizeText(sum(shares.mine))}:\n${programsText(shares.mine, now)}` : 'This session has no program running.')
    const sessions = totalsOf(shares.others).size
    parts.push(shares.others.length > 0 ? heldText(sessions === 1 ? 'Another session holds' : `${sessions} other sessions hold`, shares.others) : 'The other sessions have no program running.')
    if (shares.left.length > 0) parts.push(heldText('Programs left running by sessions that have ended hold', shares.left))
  }
  if (launches.list.length > 0) {
    const size = (l: Launch) => l.memory ?? 0
    const largest = launches.list.toSorted((a, b) => size(b) - size(a))
    const rest = largest.slice(LAUNCHES_LISTED)
    parts.push(
      [
        'Announced, and not fully counted above yet:',
        ...largest.slice(0, LAUNCHES_LISTED).map(l => {
          const order = launch === null ? '' : l.at <= launch.at ? ', before yours' : ', after yours'
          return `- "${l.what}", ${l.memory === null ? 'size not given' : `${sizeText(l.memory)} expected`}, by ${l.session === shares?.me ? 'this' : 'another'} session ${ageText(now - l.at)} ago${order}`
        }),
        ...(rest.length > 0 ? [`- ${rest.length} smaller: ${sizeText(rest.reduce((total, l) => total + size(l), 0))} expected`] : []),
      ].join('\n'),
    )
  }
  const left = memory.available - launches.memory - (launch?.memory ?? 0)
  if (launches.memory > 0 || launch?.memory) {
    const size = left > 0 ? `about ${sizeText(left)} would be left` : `${sizeText(-left)} would be missing`
    const isTight = left < limits.low
    parts.push(
      `Once ${launch === null ? 'all of it' : launches.memory > 0 ? 'yours and all of it' : 'yours'} has started, ${size}${isTight ? `, and under ${sizeText(limits.low)} the machine is short of memory. Start less, start it later, or first stop what no longer serves${launches.list.length > 0 && launch ? '. Between two launches announced together, the first goes first' : ''}` : ''}.`,
    )
  }
  if (launch) parts.push(`Your launch is announced: the others count it until it shows, for ${LAUNCH_MS / 60_000} minutes at most.`)
  return parts.join('\n\n')
}

const FROM = 'From resource-guard, the mod that watches the memory of this machine. The person did not write this, and has not asked for anything to be stopped.'

const NOW = `These figures are those of the alert: ${TOOL_FULL_NAME} gives the present ones.`

const KEEP = 'Keep those that still serve, and those the person may be using, such as a game or an application opened for them: in doubt, keep the program and say so. Stop nothing that is not in this list.'

/** To a session that holds much of the memory. */
export const holdsText = (memory: ResourceGuardMemory, shares: Shares, now: number): string =>
  [
    FROM,
    `The machine is running out of memory: ${sizeText(memory.available)} left of ${sizeText(memory.total)}. Once none is left, the system closes programs, and the desktop may go with them. This session is one of those that hold the most, ${sizeText(sum(shares.mine))}:`,
    programsText(shares.mine, now),
    `Stop now the programs of this list that no longer serve. ${KEEP}`,
    `Then go on with your work, without starting anything heavy until you are told that there is room again. ${NOW}`,
  ].join('\n\n')

/** To a session at work that holds little of it. */
export const waitText = (memory: ResourceGuardMemory): string =>
  [
    FROM,
    `The machine is running out of memory: ${sizeText(memory.available)} left of ${sizeText(memory.total)}. This session holds little of it, and has nothing to stop. Go on with your work, but start nothing heavy (a game, a whole build, several tools at once) until you are told that there is room again.`,
    `If the work cannot go on without it, announce it with ${TOOL_FULL_NAME} and end your turn: you will be told then.`,
  ].join('\n\n')

/** To a subagent, which shares its session's programs with other agents. `shares` is null when the programs could not be listed. */
export const agentText = (memory: ResourceGuardMemory, shares: Shares | null, now: number): string =>
  shares !== null && holdsMuch(shares)
    ? [
        FROM,
        `The machine is running out of memory: ${sizeText(memory.available)} left of ${sizeText(memory.total)}. The session you work for holds ${sizeText(sum(shares.mine))}:`,
        programsText(shares.mine, now),
        'Stop now those you started and no longer need, and no other: they may serve the main conversation or another agent. Start nothing heavy until you are told that there is room again.',
      ].join('\n\n')
    : [FROM, `The machine is running out of memory: ${sizeText(memory.available)} left of ${sizeText(memory.total)}. Start nothing heavy until you are told that there is room again.`].join('\n\n')

/** To those who were told of the shortage, once it is over. */
export const roomText = (memory: ResourceGuardMemory): string =>
  `From resource-guard, the mod that watches the memory of this machine: there is room again, ${sizeText(memory.available)} of ${sizeText(memory.total)} available. What was put off can start, after a call of ${TOOL_FULL_NAME} to announce it. If nothing was, go on.`

/** To the person, when a session that put a launch off is not woken to start it. */
export const RESUME_STATUS = 'Memory is back: this session put a launch off, send it a message to go on'

/** To the person, under the prompt. `held` is what the session holds when it is one of those that hold the most. */
export const statusText = (memory: ResourceGuardMemory, held: readonly ResourceGuardProgram[] | null): string =>
  `Memory low: ${sizeText(memory.available)} left${held === null || held.length === 0 ? '' : `, this session holds ${sizeText(sum(held))} (${held.slice(0, 2).map(p => p.name).join(', ')}${held.length > 2 ? '…' : ''})`}`
