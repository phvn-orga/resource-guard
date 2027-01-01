// What the mod knows without the engine: how to read what the system and the
// scripts print, which session each program belongs to, when memory or cores
// are short and who hears of it, and every word the agent reads. Sizes are in MiB.

import type { ResourceGuardCpu, ResourceGuardMemory, ResourceGuardProgram, ResourceGuardShortage, ResourceGuardShortages } from '../types'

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

// ---- The machine's processor ----

/** What the system has counted since it started: only what was added between two readings says something. */
export type CpuCounters = {
  /** When they were read (ms). */
  at: number
  cores: number
  /** Time of every core added together, in any unit. */
  busy: number
  total: number
  /** How long a program has waited for a core (ms); null where the system does not count it. */
  waited: number | null
  /** How many programs wait for a core right now. */
  queue: number
}

/** From `/proc/stat` and `/proc/pressure/cpu`, or from what machine.ps1 prints in the form of the first; null when the text says nothing of it. */
export const cpuCountersFrom = (stat: string, pressure: string | null, at: number): CpuCounters | null => {
  const times = /^cpu +(.*)$/m.exec(stat)?.[1]!.split(' ').slice(0, 8).map(Number)
  const cores = stat.match(/^cpu\d+/gm)?.length
  if (times === undefined || cores === undefined) return null
  const total = times.reduce((a, b) => a + b, 0)
  const field = (name: string) => Number(new RegExp(`^${name} ([\\d.]+)`, 'm').exec(stat)?.[1] ?? 0)
  const waited = pressure === null ? null : /^some .*total=(\d+)/m.exec(pressure)
  return {
    at,
    cores,
    // Without the time spent idle, waiting for a disk included.
    busy: total - times[3]! - (times[4] ?? 0),
    total,
    waited: waited ? Number(waited[1]) / 1000 : null,
    queue: Math.max(0, field('procs_running') - cores, field('procs_waiting')),
  }
}

/** The processor as the last reading leaves it, with the counters to compare the next one to. */
export type CpuReading = { counters: CpuCounters; cpu: ResourceGuardCpu | null }

const AVERAGE_MS = 60_000
const CLOSE_MS = 1_000

export const cpuAfter = (last: CpuReading | null, counters: CpuCounters): CpuReading => {
  if (last === null) return { counters, cpu: null }
  const passed = counters.at - last.counters.at
  const total = counters.total - last.counters.total
  // The computer slept, its clock was set or it started again: what was added in between says nothing.
  if (Math.abs(passed) > AVERAGE_MS || (total < 0 && passed > 0) || counters.cores !== last.counters.cores) return { counters, cpu: null }
  // The same reading again, an older one another session took, or one too close to tell anything.
  if (passed < CLOSE_MS || total <= 0) return last
  const busy = Math.min(1, Math.max(0, (counters.busy - last.counters.busy) / total))
  // The system counts it over the cores in use: two programs bound to the same one are no saturation.
  const waited =
    counters.waited === null || last.counters.waited === null
      ? counters.queue / counters.cores
      : (busy * Math.max(0, counters.waited - last.counters.waited)) / passed
  // Older readings fade, and the first ones are the whole average until others come.
  const weightOf = (ms: number) => 1 - Math.exp(-ms / AVERAGE_MS)
  const before = last.cpu ?? { waiting: 0, covered: 0 }
  const covered = before.covered + passed
  const waiting = before.waiting + (weightOf(passed) / weightOf(covered)) * (100 * Math.min(1, waited) - before.waiting)
  return { counters, cpu: { at: counters.at, cores: counters.cores, used: busy * counters.cores, waiting, covered } }
}

// ---- Shortages ----

/** What can be short, each with its own shortage. */
export const RESOURCES = ['memory', 'cpu'] as const
export type Resource = (typeof RESOURCES)[number]
export type PerResource<T> = Record<Resource, T>

/** The machine as last read; no `cpu` before the second reading. */
export type Machine = { memory: ResourceGuardMemory; cpu: ResourceGuardCpu | null }

export type Limits = {
  /** Memory available under which it is short, and from which there is room again. */
  low: number
  room: number
  /** The same for the processor, as the share of its cores on which programs wait. */
  saturated: number
  calm: number
}

const LOW_PERCENT = 10
const ROOM_FACTOR = 1.5
const SATURATED_PERCENT = 50

const percentFrom = (given: unknown, max: number, otherwise: number) => (Number(given) > 0 && Number(given) <= max ? Number(given) : otherwise)

export const limitsFrom = (options: Readonly<Record<string, unknown>>, total: number): Limits => {
  const low = (total * percentFrom(options.lowPercent, 50, LOW_PERCENT)) / 100
  const saturated = percentFrom(options.saturatedPercent, 100, SATURATED_PERCENT)
  return { low, room: low * ROOM_FACTOR, saturated, calm: saturated / 2 }
}

/**
 * How long there must be room before a shortage is over: what comes and goes is
 * one shortage, not several. The processor is already averaged over a minute.
 */
const ROOM_MS: PerResource<number> = { memory: 30_000, cpu: 0 }

/** How much of the minute the average must cover to start or end a shortage. */
const COVERED_MS = 45_000

const shortageAfter = (resource: Resource, held: ResourceGuardShortage | null, isLow: boolean, hasRoom: boolean, now: number): ResourceGuardShortage | null => {
  if (held === null) return isLow ? { since: now, told: null, isWaiting: false, roomSince: null } : null
  if (!hasRoom) return held.roomSince === null ? held : { ...held, roomSince: null }
  if (held.roomSince === null) return { ...held, roomSince: now }
  return now - held.roomSince >= ROOM_MS[resource] ? null : held
}

/** The shortages as the last reading leaves them; `held` itself when nothing changes. */
export const shortagesAfter = (held: ResourceGuardShortages, { memory, cpu }: Machine, limits: Limits, now: number): ResourceGuardShortages => {
  const after = {
    memory: shortageAfter('memory', held.memory, memory.available < limits.low, memory.available >= limits.room, now),
    cpu: cpu === null || cpu.covered < COVERED_MS ? held.cpu : shortageAfter('cpu', held.cpu, cpu.waiting >= limits.saturated, cpu.waiting < limits.calm, now),
  }
  // One is over while the other goes on: a session told to start nothing heavy,
  // or that waits, hears that there is room once both are.
  for (const [ended, left] of [['memory', 'cpu'], ['cpu', 'memory']] as const) {
    const over = held[ended]
    const s = after[left]
    if (over !== null && after[ended] === null && s !== null) after[left] = { ...s, told: s.told ?? (over.told === null ? null : 'wait'), isWaiting: s.isWaiting || over.isWaiting }
  }
  return after.memory === held.memory && after.cpu === held.cpu ? held : after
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

// ---- What programs take ----

/** Memory, and the cores kept busy. */
export type Take = { memory: number; cores: number }

const NOTHING: Take = { memory: 0, cores: 0 }

/** Where what is taken of a resource stands. */
const PART = { memory: 'memory', cpu: 'cores' } as const

const add = (a: Take, b: Take): Take => ({ memory: a.memory + b.memory, cores: a.cores + b.cores })
const sum = (takes: readonly Take[]) => takes.reduce(add, NOTHING)
const isNothing = (take: Take) => take.memory === 0 && take.cores === 0

/** What puts the programs that matter first, whichever resource they take: machines have a few GiB for each core. */
const weight = (take: Take) => take.memory / 1024 + take.cores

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

/** Under both, a program changes nothing: the shell of a command, a `tail`. */
const PROGRAM_MIN: Take = { memory: 10, cores: 0.1 }

/** The programs the sessions of the machine started. */
export type Programs = {
  /** When they were listed (ms). */
  at: number
  list: OwnedProgram[]
  /** The sessions started by another one's agent, each with that one: their programs count as its own. */
  nested: Record<Session, Session>
}

type Process = { pid: number; parent: number; age: number; commandLine: string; own: number; shared: number }
/** The time each process has had of the cores, in the unit of `total`, the time of every core added together. `hasEnded` when it includes that of the children it waited for. */
type Sample = { total: number; cores: number; hasEnded: boolean; times: Map<number, { parent: number; start: number; time: number }> }
type Origin = { session: Session; conversation: string; isProgram: boolean }

/** What programs.sh and machine.ps1 print, process by process. */
const read = (text: string) => {
  const processes = new Map<number, Process>()
  const origins = new Map<number, Origin>()
  const sizes = new Map<number, { own: number; shared: number }>()
  const samples: Sample[] = []
  for (const line of text.split(/\r?\n/)) {
    const variable = /^(\d+)\/environ:CLAUDE_(CODE_SESSION_ID|CODE_CHILD_SESSION|PID)=(.*)$/.exec(line)
    const size = variable ? null : /^m (\d+) (\d+) (\d+) (\d+)$/.exec(line)
    const process = variable || size ? null : /^p (\d+) +(\d+) +(\d+) (.*)$/.exec(line)
    const time = /^([sc]) ([\d ]+)$/.exec(line)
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
    } else if (time) {
      const [first, second, third, fourth] = time[2]!.split(' ').map(Number)
      if (time[1] === 's') samples.push({ total: first!, cores: second!, hasEnded: third === 1, times: new Map() })
      else samples.at(-1)?.times.set(first!, { parent: second!, start: third!, time: fourth! })
    }
  }
  for (const [pid, size] of sizes) Object.assign(processes.get(pid) ?? {}, size)
  return { processes, origins, used: coresUsed(samples) }
}

/**
 * The cores each process kept busy between the two samples, with those of the
 * processes it started that have ended since: a build runs many that live less
 * than a second. On Linux their whole time is added to their parent's as they
 * end, and what they had at the first sample is taken off.
 */
const coresUsed = ([before, after]: readonly Sample[]): ReadonlyMap<number, number> => {
  if (before === undefined || after === undefined || after.total <= before.total) return new Map()
  const isSame = (pid: number) => before.times.get(pid)?.start === after.times.get(pid)?.start
  const spent = new Map([...after.times].map(([pid, t]) => [pid, t.time - (isSame(pid) ? before.times.get(pid)!.time : 0)]))
  for (const [pid, t] of before.times) {
    if (!after.hasEnded || isSame(pid)) continue
    let parent = t.parent
    for (let i = 0; i < before.times.size && before.times.has(parent) && !isSame(parent); i++) parent = before.times.get(parent)!.parent
    if (isSame(parent)) spent.set(parent, spent.get(parent)! - t.time)
  }
  return new Map([...spent].map(([pid, time]) => [pid, (Math.max(0, time) * after.cores) / (after.total - before.total)]))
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
  const { processes, origins, used } = read(text)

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
      cores: group.reduce((sum, p) => sum + (used.get(p.pid) ?? 0), 0),
      startedAt: at - head.age * 1000,
      ...owners.get(pid)!,
    }
  })

  const spared = new Set<number>()
  for (const session of sessions) for (const p of ancestry(processes, session)) spared.add(p.pid)
  return {
    at,
    list: list.filter(p => p.memory >= PROGRAM_MIN.memory || p.cores >= PROGRAM_MIN.cores).sort((a, b) => weight(b) - weight(a)),
    nested,
    toCloseFirst: [...owners.keys()].filter(pid => !spared.has(pid)),
  }
}

// ---- Who takes what ----

/** The machine's programs as one session sees them. */
export type Shares = {
  /** The session these are for; the one whose agent started it, when there is one. */
  me: Session
  /** When the programs were listed (ms). */
  at: number
  /** What `me` takes in all, as the other sessions count it. */
  held: Take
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

/** From there, stopping what a session runs may help. On a saturated processor, a program that runs for nothing gets half a core. */
const HOLDS_MIN: PerResource<number> = { memory: 1024, cpu: 0.5 }
const HOLDS_MAX_SESSIONS = 3

/** What each other session that still runs takes. */
const totalsOf = (others: readonly OwnedProgram[]) => {
  const totals = new Map<Session, Take>()
  for (const p of others) totals.set(p.session, add(totals.get(p.session) ?? NOTHING, p))
  return totals
}

/** Whether the session is one of those that take the most of a resource, and enough for stopping its programs to help. */
export const holdsMuch = (resource: Resource, shares: Shares): boolean => {
  const part = PART[resource]
  const held = sum(shares.mine)[part]
  return held >= HOLDS_MIN[resource] && [...totalsOf(shares.others).values()].filter(total => total[part] > held).length < HOLDS_MAX_SESSIONS
}

// ---- Announced launches ----

/** What an agent said it is about to start. */
export type Launch = {
  session: Session
  what: string
  /** What it expects to take; null for what it did not say. */
  memory: number | null
  cores: number | null
  /** When it was announced (ms). */
  at: number
  /** What its session took then: what it takes since counts as the launch showing. Null when it was not known. */
  held: Take | null
}

/** How long a launch is counted when it does not show. */
export const LAUNCH_MS = 5 * 60_000

const expectedOf = ({ memory, cores }: Launch): Take => ({ memory: memory ?? 0, cores: cores ?? 0 })

/**
 * The launches still to come, and what they have yet to take; `shown` are those
 * that are in the figures for good. A session's launches show together, in what
 * it took since the first.
 */
export const launchesToCome = (launches: readonly Launch[], shares: Shares, now: number): { list: Launch[]; rest: Take; shown: Launch[] } => {
  const totals = totalsOf(shares.others).set(shares.me, shares.held)
  const live = launches.filter(l => now - l.at < LAUNCH_MS)
  const shown: Launch[] = []
  let rest = NOTHING
  const list = [...new Set(live.map(l => l.session))].flatMap(session => {
    const given = live.filter(l => l.session === session)
    const expected = given.map(expectedOf).reduce(add)
    const held = given.map(l => l.held).filter(h => h !== null)
    // Nothing is known of what it took when it was announced after the programs were listed.
    const isKnown = held.length === given.length && given.every(l => l.at <= shares.at)
    const toCome = (part: keyof Take) => {
      const taken = !isKnown ? 0 : Math.max(0, (totals.get(session) ?? NOTHING)[part] - Math.min(...held.map(h => h[part])))
      return Math.max(0, expected[part] - taken)
    }
    const own = { memory: toCome('memory'), cores: toCome('cores') }
    rest = add(rest, own)
    if (isNothing(expected) || !isNothing(own)) return given
    // Any short command keeps cores busy for a second: a launch that expects some may still be to come.
    if (expected.cores === 0) shown.push(...given)
    return []
  })
  return { list: list.sort((a, b) => a.at - b.at), rest, shown }
}

// ---- The tool ----

export const TOOL_FULL_NAME = 'mcp__resource-guard__check_machine'

export const TOOL = {
  name: 'check_machine',
  description: [
    'Tells what this machine can still take: the memory available, the cores in use, the programs this session still runs and since when, what the other sessions use and what they are about to start. Several sessions share the machine, and none sees what the others run.',
    'Call it before starting something heavy, every time, even if you checked a while ago: a game, a desktop application, a browser, a whole build or test suite, a decompiler, a container, a local model, several tools at once, anything you expect to take about 1 GiB or more, or to keep several cores busy for more than a minute. Ordinary commands do not need it.',
    'Say what you are about to start, the memory and the cores you expect it to take: the other sessions count it from then on. Nothing is refused, you decide. When memory or cores would run short, first stop what you started and no longer need, start less, with fewer parallel jobs, or start it later.',
    'Without arguments, it only answers. A subagent may call it.',
  ].join('\n'),
  inputSchema: {
    type: 'object',
    properties: {
      what: { type: 'string', description: 'What you are about to start, in a few words, for the other sessions to read.' },
      memoryGib: { type: 'number', description: 'The memory you expect it to take in all, in GiB. An estimate is enough.' },
      cores: { type: 'number', description: 'How many cores you expect it to keep busy. A build or a test suite takes as many as it has parallel jobs, which is often every core of the machine.' },
    },
    additionalProperties: false,
  },
}

const WHAT_MAX = 120

export const askFrom = (input: Readonly<Record<string, unknown>>): { what: string | null; memory: number | null; cores: number | null } | { error: string } => {
  const what = typeof input.what === 'string' ? input.what.replace(/[\s"]+/g, ' ').trim().slice(0, WHAT_MAX) : ''
  const given = { memoryGib: input.memoryGib ?? null, cores: input.cores ?? null }
  for (const [name, value] of Object.entries(given)) if (value !== null && !(Number(value) > 0)) return { error: `${name} must be a number above 0.` }
  const { memoryGib, cores } = given
  if (!what && (memoryGib !== null || cores !== null)) return { error: 'Say in `what` what you are about to start.' }
  return { what: what || null, memory: memoryGib === null ? null : Number(memoryGib) * 1024, cores: cores === null ? null : Number(cores) }
}

// ---- Words ----

const sizeText = (mib: number) => (mib >= 1000 ? `${(mib / 1024).toFixed(1)} GiB` : `${Math.round(mib)} MiB`)

const countText = (cores: number) => (cores >= 10 ? cores.toFixed(0) : cores.toFixed(1).replace(/\.0$/, ''))
const coresText = (cores: number) => `${countText(cores)} ${countText(cores) === '1' ? 'core' : 'cores'}`

/** What is taken, the cores left out when none is busy. */
const takeText = ({ memory, cores }: Take) => `${sizeText(memory)}${cores >= PROGRAM_MIN.cores ? ` and ${coresText(cores)}` : ''}`

const ageText = (ms: number) => {
  const minutes = Math.floor(ms / 60_000)
  if (minutes < 1) return `${Math.max(0, Math.round(ms / 1000))} s`
  if (minutes < 60) return `${minutes} min`
  const hours = Math.floor(minutes / 60)
  return hours < 48 ? `${hours} h ${minutes % 60} min` : `${Math.floor(hours / 24)} days`
}

const LISTED = 10

/** `first` puts those that take the most of a resource at the top. */
const programsText = (programs: readonly ResourceGuardProgram[], now: number, first?: Resource) => {
  const sorted = first === undefined ? programs : programs.toSorted((a, b) => b[PART[first]] - a[PART[first]])
  const rest = sorted.slice(LISTED)
  return [
    ...sorted.slice(0, LISTED).map(p => `- ${p.name}: ${takeText(p)}, process ${p.pid}, started ${ageText(now - p.startedAt)} ago`),
    ...(rest.length > 0 ? [`- ${rest.length} smaller: ${takeText(sum(rest))}`] : []),
  ].join('\n')
}

const NAMED_ELSEWHERE = 4

/** What programs of other sessions take, the largest by name. */
const heldText = (who: string, programs: readonly OwnedProgram[]) =>
  `${who} ${takeText(sum(programs))}: ${programs
    .slice(0, NAMED_ELSEWHERE)
    .map(p => `${p.name} ${takeText(p)}`)
    .join(', ')}${programs.length > NAMED_ELSEWHERE ? `, and ${programs.length - NAMED_ELSEWHERE} smaller` : ''}.`

const LAUNCHES_LISTED = 5

const memoryText = (m: ResourceGuardMemory) =>
  [
    `Available: ${sizeText(m.available)} of ${sizeText(m.total)}.`,
    ...(m.swapTotal > 0 ? [`Swap used: ${sizeText(m.swapUsed)} of ${sizeText(m.swapTotal)}.`] : []),
    ...(m.pressure !== null && m.pressure >= 1 ? [`Programs waited for memory ${Math.round(m.pressure)}% of the last ten seconds.`] : []),
  ].join(' ')

const WAITING_MIN = 10

const waitedText = (cpu: ResourceGuardCpu) => `programs waited for their turn on ${Math.round(cpu.waiting)}% of the cores over the last minute`

const cpuText = (cpu: ResourceGuardCpu) =>
  `Cores in use: ${countText(cpu.used)} of ${cpu.cores}.${cpu.waiting >= WAITING_MIN ? ` ${waitedText(cpu).replace(/^p/, 'P')}.` : ''}`

const isShortText: PerResource<string> = { memory: 'Memory is low.', cpu: 'The processor is saturated.' }

const expectedText = ({ memory, cores }: Launch) =>
  memory === null && cores === null ? 'size not given' : `${[...(memory === null ? [] : [sizeText(memory)]), ...(cores === null ? [] : [coresText(cores)])].join(' and ')} expected`

/** What would be left once the launches have started: a sentence for each resource they said something of. */
const forecastText = ({ memory, cpu }: Machine, launch: Launch | null, launches: { list: readonly Launch[]; rest: Take }, limits: Limits): string[] => {
  const own = launch === null ? NOTHING : expectedOf(launch)
  const toCome = add(launches.rest, own)
  const whose = (part: keyof Take) => (launch === null ? 'all of it' : launches.rest[part] > 0 ? 'yours and all of it' : 'yours')
  const first = launches.list.length > 0 && launch ? ' Between two launches announced together, the first goes first.' : ''
  const sentences: string[] = []
  if (toCome.memory > 0) {
    const left = memory.available - toCome.memory
    const size = left > 0 ? `about ${sizeText(left)} would be left` : `${sizeText(-left)} would be missing`
    sentences.push(
      `Once ${whose('memory')} has started, ${size}${left < limits.low ? `, and under ${sizeText(limits.low)} the machine is short of memory. Start less, start it later, or first stop what no longer serves.${first}` : '.'}`,
    )
  }
  if (toCome.cores > 0 && cpu !== null) {
    const left = cpu.cores - cpu.used - toCome.cores
    // A build rightly asks for every core, and something always uses a little of one.
    const isTight = -left > (cpu.cores * limits.calm) / 100
    sentences.push(
      !isTight
        ? `Once ${whose('cores')} has started, ${left >= 1 ? `about ${coresText(left)} would stay free` : 'every core would be busy'}.`
        : `Once ${whose('cores')} has started, about ${coresText(-left)} would be missing, and everything would slow down, your launch included. Give it fewer parallel jobs, start it later, or first stop what no longer serves.${first}`,
    )
  }
  return sentences
}

/** What the tool answers. `shares` is null when the programs could not be listed; `launch` is what the call announces, `launches` what the others did. */
export const answerText = (a: {
  machine: Machine
  shares: Shares | null
  launch: Launch | null
  launches: { list: Launch[]; rest: Take }
  limits: Limits
  short: readonly Resource[]
  /** The caller outlives its turn: it can be told later. A subagent does not. */
  canBeTold: boolean
  now: number
}): string => {
  const { machine, shares, launch, launches, now } = a
  const parts = [[memoryText(machine.memory), ...(machine.cpu === null ? [] : [cpuText(machine.cpu)])].join('\n')]
  if (a.short.length > 0)
    parts.push(
      `${a.short.map(r => isShortText[r]).join(' ')} Start nothing heavy now${launch === null ? '' : a.canBeTold ? ': you will be told when there is room again' : ': if the work cannot go on without it, end it there and report what was put off'}.`,
    )
  if (shares === null) parts.push('The programs could not be listed.')
  else {
    parts.push(shares.mine.length > 0 ? `This session's programs, ${takeText(sum(shares.mine))}:\n${programsText(shares.mine, now)}` : 'This session has no program running.')
    const sessions = totalsOf(shares.others).size
    parts.push(shares.others.length > 0 ? heldText(sessions === 1 ? 'Another session takes' : `${sessions} other sessions take`, shares.others) : 'The other sessions have no program running.')
    if (shares.left.length > 0) parts.push(heldText('Programs left running by sessions that have ended take', shares.left))
  }
  if (launches.list.length > 0) {
    const largest = launches.list.toSorted((a, b) => weight(expectedOf(b)) - weight(expectedOf(a)))
    const rest = largest.slice(LAUNCHES_LISTED)
    parts.push(
      [
        'Announced, and not fully counted above yet:',
        ...largest.slice(0, LAUNCHES_LISTED).map(l => {
          const order = launch === null ? '' : l.at <= launch.at ? ', before yours' : ', after yours'
          return `- "${l.what}", ${expectedText(l)}, by ${l.session === shares?.me ? 'this' : 'another'} session ${ageText(now - l.at)} ago${order}`
        }),
        ...(rest.length > 0 ? [`- ${rest.length} smaller: ${takeText(sum(rest.map(expectedOf)))} expected`] : []),
      ].join('\n'),
    )
  }
  parts.push(...forecastText(machine, launch, launches, a.limits))
  if (launch) parts.push(`Your launch is announced: the others count it until it shows, for ${LAUNCH_MS / 60_000} minutes at most.`)
  return parts.join('\n\n')
}

const FROM = 'From resource-guard, the mod that watches the memory and the processor of this machine. The person did not write this, and has not asked for anything to be stopped.'

const NOW = `These figures are those of the alert: ${TOOL_FULL_NAME} gives the present ones.`

const KEEP = 'Keep those that still serve, and those the person may be using, such as a game or an application opened for them: in doubt, keep the program and say so. Stop nothing that is not in this list.'

/** What is wrong, and what it leads to. */
const alertText: PerResource<(machine: Machine) => string> = {
  memory: ({ memory }) => `The machine is running out of memory: ${sizeText(memory.available)} left of ${sizeText(memory.total)}.`,
  cpu: ({ cpu }) => `The processor is saturated: ${waitedText(cpu!)}.`,
}
const thenText: PerResource<string> = {
  memory: 'Once none is left, the system closes programs, and the desktop may go with them.',
  cpu: 'Every session is slowed down, and the desktop with them.',
}
const mostText: PerResource<(shares: Shares) => string> = {
  memory: shares => `hold the most, ${sizeText(sum(shares.mine).memory)}`,
  cpu: shares => `use it the most, ${coresText(sum(shares.mine).cores)}`,
}
const stopText: PerResource<string> = {
  memory: 'Stop now the programs of this list that no longer serve.',
  cpu: 'Stop now the programs of this list that no longer serve, such as one left running for nothing. A build or a test suite whose result you need goes on; the next one can have fewer parallel jobs.',
}

/** To a session that takes much of the resource. */
export const holdsText = (resource: Resource, machine: Machine, shares: Shares, now: number): string =>
  [
    FROM,
    `${alertText[resource](machine)} ${thenText[resource]} This session is one of those that ${mostText[resource](shares)}:`,
    programsText(shares.mine, now, resource),
    `${stopText[resource]} ${KEEP}`,
    `Then go on with your work, without starting anything heavy until you are told that there is room again. ${NOW}`,
  ].join('\n\n')

/** To a session at work that takes little of it. */
export const waitText = (resource: Resource, machine: Machine): string =>
  [
    FROM,
    `${alertText[resource](machine)} This session takes little of it, and has nothing to stop. Go on with your work, but start nothing heavy (a game, a whole build, several tools at once) until you are told that there is room again.`,
    `If the work cannot go on without it, announce it with ${TOOL_FULL_NAME} and end your turn: you will be told then.`,
  ].join('\n\n')

/** To a subagent, which shares its session's programs with other agents. `shares` is null when the programs could not be listed. */
export const agentText = (resources: readonly Resource[], machine: Machine, shares: Shares | null, now: number): string => {
  const much = shares === null ? [] : resources.filter(resource => holdsMuch(resource, shares))
  const alerts = resources.map(resource => alertText[resource](machine)).join(' ')
  const WAIT = 'Start nothing heavy until you are told that there is room again.'
  if (shares === null || much.length === 0) return [FROM, `${alerts} ${WAIT}`].join('\n\n')
  return [
    FROM,
    `${alerts} The session you work for is one of those that ${much.map(resource => mostText[resource](shares)).join(', and that ')}:`,
    programsText(shares.mine, now, much[0]),
    `Stop now those you started and no longer need, and no other: they may serve the main conversation or another agent. ${WAIT}`,
  ].join('\n\n')
}

/** To those who were told of a shortage, once there is none. */
export const roomText = ({ memory, cpu }: Machine): string =>
  `From resource-guard, the mod that watches the memory and the processor of this machine: there is room again, ${sizeText(memory.available)} of memory available${cpu === null ? '' : ` and ${coresText(cpu.cores - cpu.used)} of ${cpu.cores} free`}. What was put off can start, after a call of ${TOOL_FULL_NAME} to announce it. If nothing was, go on.`

/** To the person, when a session that put a launch off is not woken to start it. */
export const RESUME_STATUS = 'There is room again: this session put a launch off, send it a message to go on'

/** To the person, under the prompt. `shares` is null when the programs could not be listed. */
export const statusText = (resources: readonly Resource[], { memory }: Machine, shares: Shares | null): string =>
  resources
    .map(resource => {
      const alert = resource === 'memory' ? `Memory low: ${sizeText(memory.available)} left` : 'Processor saturated'
      if (shares === null || !holdsMuch(resource, shares)) return alert
      const names = shares.mine.toSorted((a, b) => b[PART[resource]] - a[PART[resource]]).map(p => p.name)
      const taken = sum(shares.mine)[PART[resource]]
      return `${alert}, this session ${resource === 'memory' ? `holds ${sizeText(taken)}` : `uses ${coresText(taken)}`} (${names.slice(0, 2).join(', ')}${names.length > 2 ? '…' : ''})`
    })
    .join(' · ')
