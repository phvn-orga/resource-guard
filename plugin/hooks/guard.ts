// What the mod does with the engine: reads the memory and the processor every
// few seconds, answers the agent's tool, and while one of them is short tells
// the sessions that take the most, those at work and their subagents, then that
// there is room again.
//
// Listing the programs costs more than the rest, and so does any
// reading on Windows: one session does it for all, through the store they share.
//
// register.ts wires the engine's events to the functions below.

import { atom, read, update } from 'claude-code'
import type { EngineInterface } from 'claude-code'

import type { ResourceGuardCpu, ResourceGuardMemory, ResourceGuardProgram, ResourceGuardShortages, ResourceGuardTold } from '../types'
import {
  LAUNCH_MS,
  RESOURCES,
  RESUME_STATUS,
  TOOL,
  agentText,
  answerText,
  askFrom,
  cpuAfter,
  cpuCountersFrom,
  holdsMuch,
  holdsText,
  launchesToCome,
  limitsFrom,
  memoryFrom,
  programsFrom,
  roomText,
  sharesOf,
  shortagesAfter,
  statusText,
  waitText,
} from './rules'
import type { CpuCounters, CpuReading, Launch, Machine, PerResource, Programs, Resource, Shares } from './rules'

type $ = EngineInterface

// Another mod's value, read without depending on it.
declare module 'claude-code' {
  interface PluginState {
    'auto-model': { picker: unknown }
  }
}

// Plain, with no shape tag: other mods show them.
const lastMemory = atom({ plugin: 'resource-guard', key: 'memory' } as const, null as ResourceGuardMemory | null)
const lastCpu = atom({ plugin: 'resource-guard', key: 'cpu' } as const, null as ResourceGuardCpu | null)
const lastPrograms = atom({ plugin: 'resource-guard', key: 'programs' } as const, [] as ResourceGuardProgram[])
// Change the tag when the fields change: a value an earlier version stored outlives a reload.
const shortages = atom({ plugin: 'resource-guard', key: 'shortages' } as const, { memory: null, cpu: null } as ResourceGuardShortages, { shape: 'shortages-1' })

let options: Readonly<Record<string, unknown>> = {}

export function readOptions(given: Readonly<Record<string, unknown>>) {
  options = given
}

// ---- What lives only as long as the module ----

let isWindows = false
// Somebody is at the prompt: the session outlives its turn, so it may be told something between two.
let isInteractive = false
/** The process id of this session's Claude Code. */
let session = 0
let isTurnRunning = false
let timer: { cancel: () => void } | undefined
let isTicking = false
// The processor at the last tick.
let cpuReading: CpuReading | null = null
// The programs during a shortage; null when they could not be listed.
let shares: Shares | null = null
// What is short, as of the last reading.
let short: readonly Resource[] = []
// The subagents told of a shortage, with when it started. The main thread stands here too, as '', in a session nobody is at.
const toldAgents = new Map<string, Partial<PerResource<number>>>()
// The last alert did not enter (a Stop, or the person ignored it): none is sent again until a turn runs.
let isRefused = false
// What the person is told once the shortage is over, until the next turn.
let notice: string | undefined
// What the line under the prompt says.
let shown: string | undefined

const TICK_MS = 5_000
/** How old what another session read may be, on Windows, where each reading starts PowerShell. */
const WINDOWS_MACHINE_MS = 15_000
/** How old the list of programs may be: for a call of the tool, and during a shortage. */
const ASKED_MS = 3_000
const SHORT_MS = 10_000
const WINDOWS_SHORT_MS = 30_000

/** `session.start`, a reload of the mod included. */
export async function start($: $, isAttended: boolean) {
  const { platform, state } = await $.session.info()
  isWindows = platform === 'windows'
  if (!isWindows && platform !== 'linux' && platform !== 'wsl') return
  isInteractive = isAttended
  isTurnRunning = state?.status === 'busy'
  session = Number((await $.process.hookEnv()).CLAUDE_PID)
  await $.tool.register({ ...TOOL, isDeferred: false })
  timer?.cancel()
  timer = $.clock.every(TICK_MS, () => void tick($))
  void tick($)
}

export function turnRuns(isRunning: boolean) {
  isTurnRunning = isRunning
  if (!isRunning) return
  notice = undefined
  isRefused = false
}

// ---- Readings ----

type Shared<T> = { at: number; value: T | null; takenUntil: number }

// PowerShell takes half a second to answer, and over ten when it starts for the first time.
const TAKEN_MS = 30_000
/** How long to wait for a reading another session takes, and how old the one given in its place may be. */
const WAIT_MS = 6_000
const STALE_MS = 60_000

/**
 * A reading the sessions share: the last one when it is recent enough, else a
 * new one, taken by a single session while the others wait for it. Null when
 * it failed, or takes too long.
 */
async function shared<T>($: $, key: string, maxAgeMs: number, measure: (at: number) => Promise<T>): Promise<T | null> {
  const askedAt = await $.clock.now()
  for (;;) {
    const now = await $.clock.now()
    const { value, version } = await $.store.get(key, { isVersioned: true })
    const held = value as Shared<T> | undefined
    if (held && Math.abs(now - held.at) <= maxAgeMs) return held.value
    const isTaken = held !== undefined && held.takenUntil > now && held.takenUntil <= now + TAKEN_MS
    if (isTaken) {
      if (now - askedAt >= WAIT_MS) return now - held.at <= STALE_MS ? held.value : null
      await $.clock.sleep(200)
      continue
    }
    const { isSet } = await $.store.set(key, { at: 0, value: null, ...held, takenUntil: now + TAKEN_MS }, { ifVersion: version })
    if (!isSet) continue
    const taken = await measure(now).catch(() => null)
    await $.store.set(key, { at: now, value: taken, takenUntil: 0 })
    return taken
  }
}

async function run($: $, argv: string[]): Promise<string> {
  const { exitCode, stdout } = await $.process.run(argv, { timeoutMs: TAKEN_MS })
  if (exitCode !== 0) throw new Error(`${argv[0]} ended with ${exitCode}`)
  return stdout
}

function powerShell($: $, flags: string[]) {
  return run($, ['powershell', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', `${$.plugin.root}\\scripts\\machine.ps1`, ...flags])
}

type Counted = { memory: ResourceGuardMemory | null; counters: CpuCounters | null }

/** From what PowerShell prints, one text for everything. */
const countedFrom = (text: string, at: number): Counted => ({ memory: memoryFrom(text, null, at), counters: cpuCountersFrom(text, null, at) })

async function count($: $): Promise<Counted | null> {
  if (isWindows) return shared($, 'machine', WINDOWS_MACHINE_MS, async at => countedFrom(await powerShell($, []), at))
  const [meminfo, memoryPressure, stat, cpuPressure, now] = await Promise.all([
    $.fs.read('/proc/meminfo').catch(() => ''),
    $.fs.read('/proc/pressure/memory').catch(() => null),
    $.fs.read('/proc/stat').catch(() => ''),
    $.fs.read('/proc/pressure/cpu').catch(() => null),
    $.clock.now(),
  ])
  return { memory: memoryFrom(meminfo, memoryPressure, now), counters: cpuCountersFrom(stat, cpuPressure, now) }
}

/** The machine now. Only a tick moves the point the next reading of the processor is compared to. */
async function readMachine($: $, isTick: boolean): Promise<Machine | null> {
  const counted = await count($)
  if (counted === null || counted.memory === null) return null
  const reading = counted.counters === null ? null : cpuAfter(cpuReading, counted.counters)
  if (isTick) cpuReading = reading
  return { memory: counted.memory, cpu: reading?.cpu ?? null }
}

async function listPrograms($: $, maxAgeMs: number): Promise<Shares | null> {
  const programs = await shared($, 'programs', maxAgeMs, async (at): Promise<Programs> => {
    const text = isWindows ? await powerShell($, ['-Programs']) : await run($, ['sh', `${$.plugin.root}/scripts/programs.sh`])
    // There, the same reading gives the rest.
    if (isWindows) await $.store.set('machine', { at, value: countedFrom(text, at), takenUntil: 0 } satisfies Shared<Counted>)
    const { toCloseFirst, ...programs } = programsFrom(text, at)
    // The last resort: should memory run out all the same, the kernel closes them before Orca and the desktop.
    if (!isWindows && toCloseFirst.length > 0) void run($, ['sh', `${$.plugin.root}/scripts/first-to-close.sh`, ...toCloseFirst.map(String)]).catch(() => undefined)
    return programs
  })
  if (programs === null) return null
  const found = sharesOf(programs, session, await $.session.id())
  await update($, lastPrograms, () => found.mine.map(({ pid, name, memory, cores, startedAt }) => ({ pid, name, memory, cores, startedAt })))
  return found
}

// ---- The tool ----

const LAUNCH = 'launch/'

/** Long enough for a launch announced at the same moment to reach the store. */
const TOGETHER_MS = 1_000

async function readLaunches($: $, now: number): Promise<Map<string, Launch>> {
  const keys = (await $.store.keys()).filter(key => key.startsWith(LAUNCH))
  const launches = new Map<string, Launch>()
  for (const key of keys) {
    const launch = (await $.store.get(key)) as Launch | undefined
    if (launch === undefined) continue
    if (now - launch.at < LAUNCH_MS) launches.set(key, launch)
    else await $.store.delete(key)
  }
  return launches
}

/** `session.end`: what the session announced will not start any more, or already shows. */
export async function forgetLaunches($: $) {
  for (const key of await $.store.keys()) if (key.startsWith(`${LAUNCH}${session}/`)) await $.store.delete(key)
}

/** The agent's call, a subagent's included. */
export async function onTool($: $, input: Readonly<Record<string, unknown>>, agentId: string | undefined) {
  const ask = askFrom(input)
  if ('error' in ask) return { deny: ask.error }
  const found = await listPrograms($, ASKED_MS)
  let launch: Launch | null = null
  // The same launch announced again replaces itself.
  const key = `${LAUNCH}${session}/${agentId ?? ''}/${ask.what}`
  if (ask.what !== null) {
    launch = {
      session: found?.me ?? session,
      what: ask.what,
      memory: ask.memory,
      cores: ask.cores,
      at: await $.clock.now(),
      held: found?.held ?? null,
    }
    await $.store.set(key, launch)
    await $.clock.sleep(TOGETHER_MS)
  }
  const machine = await readMachine($, false)
  if (machine === null) return { deny: 'The memory of this machine could not be read.' }
  const now = await $.clock.now()
  const others = await readLaunches($, now)
  others.delete(key)
  const nobody: Shares = { me: session, at: 0, held: { memory: 0, cores: 0 }, mine: [], others: [], left: [] }
  const launches = launchesToCome([...others.values()], found ?? nobody, now)
  // Counted once: what it took may be given back before the launch expires.
  for (const [other, l] of others) if (launches.shown.includes(l)) await $.store.delete(other)
  const limits = limitsFrom(options, machine.memory.total)
  // A call may see a shortage start, never end: the next tick does, and tells of it.
  await update($, shortages, held => {
    const started = shortagesAfter(held, machine, limits, now)
    // The agent that announces a launch in a shortage waits for its end to start it.
    // The main thread reads in the answer what the alert would tell it: to start nothing heavy.
    const mark = (resource: Resource) => {
      const s = held[resource] ?? started[resource]
      return s && { ...s, isWaiting: s.isWaiting || launch !== null, told: s.told ?? (agentId === undefined && s.roomSince === null ? 'wait' : null) }
    }
    return { memory: mark('memory'), cpu: mark('cpu') }
  })
  return {
    result: answerText({ machine, shares: found, launch, launches, limits, short: shortNow(await read($, shortages)), canBeTold: isInteractive && agentId === undefined, now }),
  }
}

// ---- The alert ----

const shortNow = (held: ResourceGuardShortages) => RESOURCES.filter(resource => held[resource] !== null && held[resource].roomSince === null)

async function tick($: $) {
  if (isTicking) return
  isTicking = true
  try {
    await watch($)
  } catch {
    // The next reading tries again.
  } finally {
    isTicking = false
  }
}

async function watch($: $) {
  const machine = await readMachine($, true)
  if (machine === null) return
  await update($, lastMemory, () => machine.memory)
  await update($, lastCpu, () => machine.cpu)
  const now = await $.clock.now()
  const limits = limitsFrom(options, machine.memory.total)
  const before = await read($, shortages)
  const after = shortagesAfter(before, machine, limits, now)
  if (after !== before) await update($, shortages, held => shortagesAfter(held, machine, limits, now))
  const going = RESOURCES.filter(resource => after[resource] !== null)
  if (going.length === 0) {
    short = []
    shares = null
    isRefused = false
    const over = [before.memory, before.cpu].filter(s => s !== null)
    await tellRoom($, machine, over.some(s => s.told !== null), over.some(s => s.isWaiting))
    show($, notice)
    return
  }
  shares = (await listPrograms($, isWindows ? WINDOWS_SHORT_MS : SHORT_MS)) ?? shares
  // Only now: a subagent is told once, with the programs when they are known.
  short = shortNow(after)
  for (const resource of short) await tellShortage($, resource, machine)
  show($, statusText(going, machine, shares))
}

function show($: $, text: string | undefined) {
  const line = options.display === false ? undefined : text
  if (line !== shown) $.ui.status(line)
  shown = line
}

// A prompt enters the running turn at its next step. Between two turns it
// starts one, which on an expired cache reads the whole context again: only
// when auto-model is there to ask the person first.
async function canStartTurn($: $): Promise<boolean> {
  if (!isInteractive) return false
  const { promptCache } = await $.session.usage()
  if (promptCache === undefined || promptCache.isWarm) return true
  return (await $.state.get({ plugin: 'auto-model', key: 'picker' })).value !== undefined
}

// Not waited for: it may be held until the person answers.
function submit($: $, text: string, onRefused: () => Promise<unknown>) {
  void $.prompt
    .submit({ text, wait: false })
    .then(r => r.drop === undefined, () => false)
    .then(hasEntered => (hasEntered ? undefined : onRefused()))
    .catch(() => undefined)
}

/** A row the agent reads with the next prompt, whenever that is. */
function leave($: $, text: string) {
  return $.session.append({ message: { type: 'user', content: [{ type: 'text', text }] } })
}

async function tellShortage($: $, resource: Resource, machine: Machine) {
  // In a session nobody is at, the main thread hears of it as a subagent does.
  if (!isInteractive) return
  const held = await read($, shortages)
  const s = held[resource]
  // The processor has just been read again from the start: there is nothing to say of it yet.
  if (resource === 'cpu' && machine.cpu === null) return
  const isHolding = shares !== null && holdsMuch(resource, shares)
  const told: ResourceGuardTold = isHolding ? 'holds' : 'wait'
  if (s === null || isRefused || s.told === told || s.told === 'holds') return
  // Told to start nothing heavy for the other resource already: once is enough.
  if (!isHolding && RESOURCES.some(r => held[r] !== null && held[r].told !== null)) return
  // Between two turns, only a session that takes much is woken, and once.
  if (!isTurnRunning && (!isHolding || !(await canStartTurn($)))) return
  // The answer may come long after, in another shortage.
  const tell = (value: ResourceGuardTold | null) =>
    update($, shortages, now => (now[resource]?.since === s.since ? { ...now, [resource]: { ...now[resource], told: value } } : now))
  const text = isHolding ? holdsText(resource, machine, shares!, await $.clock.now()) : waitText(resource, machine)
  await tell(told)
  submit($, text, async () => {
    if ((await read($, shortages))[resource]?.since !== s.since) {
      // It ended, and left to the other one that the session had been told.
      const other = resource === 'memory' ? 'cpu' : 'memory'
      return update($, shortages, now => (now[other]?.told === 'wait' ? { ...now, [other]: { ...now[other], told: null } } : now))
    }
    isRefused = true
    await tell(s.told)
  })
}

async function tellRoom($: $, machine: Machine, isTold: boolean, isWaiting: boolean) {
  if (!isInteractive || (!isTold && !isWaiting)) return
  const text = roomText(machine)
  if (isTurnRunning || (isWaiting && (await canStartTurn($))))
    return submit($, text, () => {
      if (isWaiting) notice = RESUME_STATUS
      return leave($, text)
    })
  if (isWaiting) notice = RESUME_STATUS
  await leave($, text)
}

/** What an agent reads with the result of its tool call: a subagent, or the main thread of a session nobody is at. */
export async function besideResult($: $, agentId: string | undefined): Promise<string | null> {
  if (agentId === undefined && isInteractive) return null
  const agent = agentId ?? ''
  const told = toldAgents.get(agent)
  // The common case first: this runs at every call of every tool.
  if (short.length === 0 && told === undefined) return null
  const memory = await read($, lastMemory)
  if (memory === null) return null
  const machine = { memory, cpu: await read($, lastCpu) }
  const going = await read($, shortages)
  if (going.memory === null && going.cpu === null) {
    toldAgents.delete(agent)
    return told === undefined ? null : roomText(machine)
  }
  const news = shortNow(going).filter(resource => short.includes(resource) && (resource === 'memory' || machine.cpu !== null) && told?.[resource] !== going[resource]!.since)
  if (news.length === 0) return null
  toldAgents.set(agent, { ...told, ...Object.fromEntries(news.map(resource => [resource, going[resource]!.since])) })
  return agentText(news, machine, shares, await $.clock.now())
}
