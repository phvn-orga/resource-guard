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

import type { ResourceGuardMemory, ResourceGuardProgram, ResourceGuardShortage } from '../types'
import {
  LAUNCH_MS,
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
// The programs while memory is low, for the subagents.
let shares: Shares | null = null
// The subagents told of a shortage. The main thread stands here too, as '', in a session nobody is at.
const toldAgents = new Set<string>()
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
}

// ---- Readings ----

type Shared<T> = { at: number; value: T | null; takenUntil: number }

// PowerShell takes half a second to answer, and over ten when it starts for the first time.
const TAKEN_MS = 30_000
const WAIT_MS = 4_000

/**
 * A reading the sessions share: the last one when it is recent enough, else a
 * new one, taken by a single session while the others wait for it. Null when
 * it failed.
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
      if (now - askedAt >= WAIT_MS) return held.value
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
      held: found?.mine.reduce((total, p) => total + p.memory, 0) ?? 0,
    }
    await $.store.set(key, launch)
    await $.clock.sleep(TOGETHER_MS)
  }
  const memory = await readMemory($)
  if (memory === null) return { deny: 'The memory of this machine could not be read.' }
  const now = await $.clock.now()
  const others = await readLaunches($, now)
  others.delete(key)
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
      launches: launchesToCome([...others.values()], found ?? { me: session, mine: [], others: [], left: [] }, now),
      limits,
      isShort: current !== null && current.roomSince === null,
      canBeTold: isInteractive,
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
    shares = null
    show($, undefined)
    if (before !== null) await tellRoom($, before, memory)
    return
  }
  shares = (await listPrograms($, isWindows ? WINDOWS_LOW_MS : LOW_MS)) ?? shares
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
function submit($: $, text: string) {
  void $.prompt.submit({ text, wait: false }).catch(() => undefined)
}

async function tellShortage($: $, s: ResourceGuardShortage, memory: ResourceGuardMemory, isHolding: boolean) {
  // In a session nobody is at, the main thread hears of it as a subagent does.
  if (!isInteractive) return
  if (isHolding && s.told !== 'holds') {
    if (!isTurnRunning && !(await canStartTurn($))) return
    await update($, shortage, held => held && { ...held, told: 'holds' as const })
    submit($, holdsText(memory, shares!, await $.clock.now()))
  } else if (!isHolding && s.told === null && isTurnRunning) {
    await update($, shortage, held => held && { ...held, told: 'wait' as const })
    submit($, waitText(memory))
  }
}

async function tellRoom($: $, s: ResourceGuardShortage, memory: ResourceGuardMemory) {
  if (!isInteractive || (s.told === null && !s.isWaiting)) return
  const text = roomText(memory)
  if (isTurnRunning || (s.isWaiting && (await canStartTurn($)))) submit($, text)
  // Nothing waits for it: it is read with the next prompt, whenever that is.
  else await $.session.append({ message: { type: 'user', content: [{ type: 'text', text }] } })
}

/** What an agent reads with the result of its tool call: a subagent, or the main thread of a session nobody is at. */
export async function besideResult($: $, agentId: string | undefined): Promise<string | null> {
  if (agentId === undefined && isInteractive) return null
  const agent = agentId ?? ''
  const isTold = toldAgents.has(agent)
  // The common case first: this runs at every call of every tool.
  if (shares === null && !isTold) return null
  const s = await read($, shortage)
  const memory = await read($, lastMemory)
  if (memory === null) return null
  if (s === null && isTold) {
    toldAgents.delete(agent)
    return roomText(memory)
  }
  if (s === null || s.roomSince !== null || isTold || shares === null) return null
  toldAgents.add(agent)
  return agentText(memory, shares, holdsMuch(shares), await $.clock.now())
}
