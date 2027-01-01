// What the mod does with the engine: reads the memory every few seconds,
// answers the agent's tool, and while memory is low tells the sessions that
// hold it, those at work and their subagents, then that there is room again.
//
// Listing the programs costs more than reading the memory, and so does any
// reading on Windows: one session does it for all, through the store they share.
//
// register.ts wires the engine's events to the functions below.

import { atom, read, update } from 'claude-code'
import type { EngineInterface } from 'claude-code'

import type { ResourceGuardMemory, ResourceGuardProgram, ResourceGuardShortage, ResourceGuardTold } from '../types'
import {
  LAUNCH_MS,
  RESUME_STATUS,
  TOOL,
  agentText,
  answerText,
  askFrom,
  holdsMuch,
  holdsText,
  launchesToCome,
  limitsFrom,
  memoryFrom,
  programsFrom,
  roomText,
  sharesOf,
  shortageAfter,
  statusText,
  waitText,
} from './rules'
import type { Launch, Programs, Shares } from './rules'

type $ = EngineInterface

// Another mod's value, read without depending on it.
declare module 'claude-code' {
  interface PluginState {
    'auto-model': { picker: unknown }
  }
}

// Plain, with no shape tag: other mods show them.
const lastMemory = atom({ plugin: 'resource-guard', key: 'memory' } as const, null as ResourceGuardMemory | null)
const lastPrograms = atom({ plugin: 'resource-guard', key: 'programs' } as const, [] as ResourceGuardProgram[])
// Change the tag when the fields change: a value an earlier version stored outlives a reload.
const shortage = atom({ plugin: 'resource-guard', key: 'shortage' } as const, null as ResourceGuardShortage | null, { shape: 'shortage-1' })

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
// The programs while memory is low; null when they could not be listed.
let shares: Shares | null = null
// Memory is low, as of the last reading.
let isShort = false
// The subagents told of a shortage, with when it started. The main thread stands here too, as '', in a session nobody is at.
const toldAgents = new Map<string, number>()
// The last alert did not enter (a Stop, or the person ignored it): none is sent again until a turn runs.
let isRefused = false
// What the person is told once the shortage is over, until the next turn.
let notice: string | undefined
// What the line under the prompt says.
let shown: string | undefined

const TICK_MS = 5_000
/** How old what another session read may be, on Windows, where each reading starts PowerShell. */
const WINDOWS_MEMORY_MS = 15_000
/** How old the list of programs may be: for a call of the tool, and while memory is low. */
const ASKED_MS = 3_000
const LOW_MS = 10_000
const WINDOWS_LOW_MS = 30_000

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

async function readMemory($: $): Promise<ResourceGuardMemory | null> {
  if (isWindows) return shared($, 'memory', WINDOWS_MEMORY_MS, async at => memoryFrom(await powerShell($, []), null, at))
  const [meminfo, pressure, now] = await Promise.all([
    $.fs.read('/proc/meminfo').catch(() => ''),
    $.fs.read('/proc/pressure/memory').catch(() => null),
    $.clock.now(),
  ])
  return memoryFrom(meminfo, pressure, now)
}

async function listPrograms($: $, maxAgeMs: number): Promise<Shares | null> {
  const programs = await shared($, 'programs', maxAgeMs, async (at): Promise<Programs> => {
    const text = isWindows ? await powerShell($, ['-Programs']) : await run($, ['sh', `${$.plugin.root}/scripts/programs.sh`])
    // There, the same reading gives the memory.
    if (isWindows) await $.store.set('memory', { at, value: memoryFrom(text, null, at), takenUntil: 0 } satisfies Shared<ResourceGuardMemory>)
    const { toCloseFirst, ...programs } = programsFrom(text, at)
    // The last resort: should memory run out all the same, the kernel closes them before Orca and the desktop.
    if (!isWindows && toCloseFirst.length > 0) void run($, ['sh', `${$.plugin.root}/scripts/first-to-close.sh`, ...toCloseFirst.map(String)]).catch(() => undefined)
    return programs
  })
  if (programs === null) return null
  const found = sharesOf(programs, session, await $.session.id())
  await update($, lastPrograms, () => found.mine.map(({ pid, name, memory, startedAt }) => ({ pid, name, memory, startedAt })))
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
      at: await $.clock.now(),
      held: found?.held ?? null,
    }
    await $.store.set(key, launch)
    await $.clock.sleep(TOGETHER_MS)
  }
  const memory = await readMemory($)
  if (memory === null) return { deny: 'The memory of this machine could not be read.' }
  const now = await $.clock.now()
  const others = await readLaunches($, now)
  others.delete(key)
  const launches = launchesToCome([...others.values()], found ?? { me: session, at: 0, held: 0, mine: [], others: [], left: [] }, now)
  // Counted once: what it took may be given back before the launch expires.
  for (const [other, l] of others) if (launches.shown.includes(l)) await $.store.delete(other)
  const limits = limitsFrom(options, memory.total)
  // The agent that calls in a shortage waits for its end to start what it announced.
  await update($, shortage, s => {
    const current = s ?? shortageAfter(null, memory.available, limits, now)
    return current && { ...current, isWaiting: current.isWaiting || launch !== null }
  })
  const current = await read($, shortage)
  return {
    result: answerText({
      memory,
      shares: found,
      launch,
      launches,
      limits,
      isShort: current !== null && current.roomSince === null,
      canBeTold: isInteractive && agentId === undefined,
      now,
    }),
  }
}

// ---- The alert ----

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
  const memory = await readMemory($)
  if (memory === null) return
  await update($, lastMemory, () => memory)
  const now = await $.clock.now()
  const limits = limitsFrom(options, memory.total)
  const before = await read($, shortage)
  const after = shortageAfter(before, memory.available, limits, now)
  if (after !== before) await update($, shortage, s => shortageAfter(s, memory.available, limits, now))
  if (after === null) {
    isShort = false
    shares = null
    isRefused = false
    if (before !== null) await tellRoom($, before, memory)
    show($, notice)
    return
  }
  shares = (await listPrograms($, isWindows ? WINDOWS_LOW_MS : LOW_MS)) ?? shares
  // Only now: a subagent is told once, with the programs when they are known.
  isShort = after.roomSince === null
  const isHolding = shares !== null && holdsMuch(shares)
  if (after.roomSince === null) await tellShortage($, after, memory, isHolding)
  show($, statusText(memory, isHolding ? shares!.mine : null))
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

async function tellShortage($: $, s: ResourceGuardShortage, memory: ResourceGuardMemory, isHolding: boolean) {
  // In a session nobody is at, the main thread hears of it as a subagent does.
  if (!isInteractive) return
  const told: ResourceGuardTold = isHolding ? 'holds' : 'wait'
  if (isRefused || s.told === told || s.told === 'holds') return
  // Between two turns, only a session that holds much is woken, and once.
  if (!isTurnRunning && (!isHolding || !(await canStartTurn($)))) return
  await update($, shortage, held => held && { ...held, told })
  submit($, isHolding ? holdsText(memory, shares!, await $.clock.now()) : waitText(memory), async () => {
    // The answer may come long after, in another shortage.
    if ((await read($, shortage))?.since !== s.since) return
    isRefused = true
    await update($, shortage, held => (held?.since === s.since ? { ...held, told: s.told } : held))
  })
}

async function tellRoom($: $, s: ResourceGuardShortage, memory: ResourceGuardMemory) {
  if (!isInteractive || (s.told === null && !s.isWaiting)) return
  const text = roomText(memory)
  if (isTurnRunning || (s.isWaiting && (await canStartTurn($))))
    return submit($, text, () => {
      if (s.isWaiting) notice = RESUME_STATUS
      return leave($, text)
    })
  if (s.isWaiting) notice = RESUME_STATUS
  await leave($, text)
}

/** What an agent reads with the result of its tool call: a subagent, or the main thread of a session nobody is at. */
export async function besideResult($: $, agentId: string | undefined): Promise<string | null> {
  if (agentId === undefined && isInteractive) return null
  const agent = agentId ?? ''
  const told = toldAgents.get(agent)
  // The common case first: this runs at every call of every tool.
  if (!isShort && told === undefined) return null
  const s = await read($, shortage)
  const memory = await read($, lastMemory)
  if (memory === null) return null
  if (s === null) {
    toldAgents.delete(agent)
    return told === undefined ? null : roomText(memory)
  }
  if (s.roomSince !== null || told === s.since) return null
  toldAgents.set(agent, s.since)
  return agentText(memory, shares, await $.clock.now())
}
