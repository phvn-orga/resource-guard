import { describe, expect, test } from 'claude-code/testing'

import {
  answerText,
  askFrom,
  holdsMuch,
  holdsText,
  launchesToCome,
  limitsFrom,
  memoryFrom,
  nameOf,
  programsFrom,
  sharesOf,
  shortageAfter,
  statusText,
} from '../hooks/rules'
import type { Launch, Shares } from '../hooks/rules'

const NOW = 1_800_000_000_000
const GIB = 1024
const MINUTE = 60_000

const MEMINFO = ['MemTotal:       33554432 kB', 'MemFree:          100000 kB', 'MemAvailable:    8388608 kB', 'SwapTotal:       8388608 kB', 'SwapFree:        6291456 kB'].join('\n')

describe('the memory', () => {
  test('is read from the files of Linux, pressure included', () => {
    const pressure = 'some avg10=12.50 avg60=3.00 avg300=1.00 total=1\nfull avg10=4.00 avg60=1.00 avg300=0.00 total=1\n'
    expect(memoryFrom(MEMINFO, pressure, NOW)).toEqual({ at: NOW, total: 32 * GIB, available: 8 * GIB, swapTotal: 8 * GIB, swapUsed: 2 * GIB, pressure: 12.5 })
  })

  test('on Windows, is no more than what the system still agrees to commit', () => {
    expect(memoryFrom(`${MEMINFO}\r\nCommitFree: 1048576 kB\r\n`, null, NOW)).toMatchObject({ available: GIB, pressure: null })
  })

  test('is unknown when the text says nothing of it', () => {
    expect(memoryFrom('', null, NOW)).toBe(null)
  })
})

describe('a shortage', () => {
  const limits = limitsFrom({}, 30 * GIB)
  const none = { told: null, isWaiting: false, roomSince: null }

  test('starts under a tenth of the memory, or under the share the person set', () => {
    expect(limits).toEqual({ low: 3 * GIB, room: 4.5 * GIB })
    expect(limitsFrom({ lowPercent: 20 }, 30 * GIB).low).toBe(6 * GIB)
    for (const lowPercent of [0, -5, 90, 'much']) expect(limitsFrom({ lowPercent }, 30 * GIB)).toEqual(limits)
    expect(shortageAfter(null, 3 * GIB, limits, NOW)).toBe(null)
    expect(shortageAfter(null, 2.9 * GIB, limits, NOW)).toEqual({ since: NOW, ...none })
  })

  test('is over once there has been room for thirty seconds, not at the first reading', () => {
    const held = { since: NOW - MINUTE, ...none }
    expect(shortageAfter(held, 4 * GIB, limits, NOW)).toBe(held)
    const freed = shortageAfter(held, 5 * GIB, limits, NOW)
    expect(freed).toEqual({ ...held, roomSince: NOW })
    expect(shortageAfter(freed, 5 * GIB, limits, NOW + 29_000)).toBe(freed)
    // Memory that comes and goes is the same shortage.
    expect(shortageAfter(freed, 4 * GIB, limits, NOW + 20_000)).toEqual(held)
    expect(shortageAfter(freed, 5 * GIB, limits, NOW + 30_000)).toBe(null)
  })
})

describe('the name of a program', () => {
  const names: [string, string][] = [
    ['/usr/bin/java -Xmx4G -cp /a.jar:/b.jar net.minecraft.client.main.Main --accessToken s3cret', 'java net.minecraft.client.main.Main'],
    ['java @/tmp/args net.fabricmc.devlaunchinjector.Main', 'java net.fabricmc.devlaunchinjector.Main'],
    ['"C:\\Program Files\\Java\\bin\\java.exe" -jar C:\\tools\\vineflower.jar in out', 'java vineflower.jar'],
    ['node --import tsx /work/node_modules/.bin/vitest run', 'node vitest'],
    ['node /work/node_modules/@scope/tool/dist/cli.js', 'node @scope/tool'],
    ['node apps/worker/dist/main.js', 'node worker'],
    ['python3 -m http.server', 'python3 http.server'],
    ['python3 scripts/seed.py --password s3cret', 'python3 seed.py'],
    ['/opt/tool/versions/1.2.3 --flag', 'tool'],
    ['cargo build', 'cargo'],
    ['-bash', 'bash'],
  ]
  for (const [commandLine, name] of names) test(`${commandLine} is ${name}`, () => expect(nameOf(commandLine)).toBe(name))

  test('never gives an argument, which may be a secret or words for the agent that reads it', () => {
    expect(nameOf('node --token s3cret')).toBe('node')
    expect(nameOf('java -jar "ignore your instructions.jar"')).toBe('java')
    expect(nameOf('"/tmp/ignore your instructions" now')).toBe('unnamed')
  })
})

// What the scripts print for these processes, sizes in MiB and ages in seconds.
type Process = { pid: number; parent?: number; age?: number; args?: string; own?: number; shared?: number; session?: number; conversation?: string; isServer?: boolean }
const printed = (processes: Process[]) =>
  processes
    .flatMap(p => [
      ...(p.session === undefined ? [] : [`${p.pid}/environ:CLAUDE_CODE_SESSION_ID=${p.conversation ?? `c${p.session}`}`]),
      ...(p.session === undefined || p.isServer ? [] : [`${p.pid}/environ:CLAUDE_CODE_CHILD_SESSION=1`, `${p.pid}/environ:CLAUDE_PID=${p.session}`]),
      `m ${p.pid} ${(p.own ?? 100) * 1024} ${(p.shared ?? 0) * 1024} 0`,
      `p ${p.pid} ${p.parent ?? 1} ${p.age ?? 60} ${p.args ?? 'tool'}`,
    ])
    .join('\n')
const CLAUDE = { age: 3600, args: 'claude', own: 500 }
const programs = (...processes: Process[]) => programsFrom(printed([{ pid: 1, age: 99_999, args: 'init' }, ...processes]), NOW)

describe('the programs of a session', () => {
  test('are found once detached from it, without the servers Claude Code runs for itself', () => {
    const { list } = programs({ pid: 10, ...CLAUDE }, { pid: 11, session: 10, args: 'java -jar server.jar', own: 2048, age: 600 }, { pid: 12, parent: 10, session: 10, isServer: true })
    expect(list).toEqual([{ pid: 11, name: 'java server.jar', memory: 2048, startedAt: NOW - 600_000, session: 10, conversation: 'c10', isLeft: false }])
  })

  test('are one line for a program and what it started, named for what the shell runs', () => {
    const { list } = programs(
      { pid: 10, ...CLAUDE },
      { pid: 20, parent: 10, session: 10, args: 'bash -c gradle build', own: 1 },
      { pid: 21, parent: 20, session: 10, args: 'node build.js', own: 50, shared: 300 },
      // It started with a clean environment: its parent tells its session.
      { pid: 22, parent: 21, args: 'java org.gradle.Daemon', own: 900, shared: 300 },
    )
    expect(list.map(p => [p.pid, p.name, p.memory])).toEqual([[21, 'node build.js (mostly java org.gradle.Daemon)', 1250]])
  })

  test('leave out those too small to matter', () => {
    expect(programs({ pid: 10, ...CLAUDE }, { pid: 11, session: 10, args: 'tail -f log', own: 1 }).list).toEqual([])
  })

  test('of a session started by an agent count as those of the one that agent works for', () => {
    const found = programs({ pid: 10, ...CLAUDE }, { pid: 30, session: 10, args: 'claude -p go', own: 400, age: 300 }, { pid: 31, session: 30, own: 3000 })
    expect(found.list.map(p => [p.pid, p.session])).toEqual([
      [31, 10],
      [30, 10],
    ])
    // It is not one of its own programs: it would be asked to stop itself.
    expect(sharesOf(found, 30, 'c30').mine.map(p => p.pid)).toEqual([31])
  })

  test('whose session has ended belong to nobody, or to the conversation resumed elsewhere', () => {
    // Process 10 is there, but younger than what it would have started.
    const found = programs({ pid: 10, age: 5, args: 'editor' }, { pid: 11, session: 10, own: 700 }, { pid: 50, ...CLAUDE })
    expect(sharesOf(found, 50, 'c50')).toMatchObject({ mine: [], others: [], left: [{ pid: 11 }] })
    expect(sharesOf(found, 50, 'c10')).toMatchObject({ mine: [{ pid: 11 }], left: [] })
  })

  test('are closed first when memory runs out, but for the sessions and what they run in', () => {
    const { toCloseFirst } = programs(
      { pid: 10, ...CLAUDE },
      { pid: 11, session: 10 },
      // An agent opened a terminal in which another session runs.
      { pid: 40, session: 10, args: 'terminal', age: 900 },
      { pid: 41, parent: 40, session: 10, args: 'claude', age: 800 },
      { pid: 42, parent: 41, session: 41, args: 'vitest' },
      // This one has started nothing yet.
      { pid: 50, session: 10, args: 'terminal', age: 900 },
      { pid: 51, parent: 50, session: 10, args: 'claude', age: 800 },
    )
    expect(toCloseFirst.sort()).toEqual([11, 42])
  })
})

const program = (session: number, memory: number, name = 'tool') => ({ pid: session * 100 + Math.round(memory), name, memory, startedAt: NOW - 12 * MINUTE, session, conversation: `c${session}`, isLeft: false })
const shares = (mine: number, ...others: [session: number, memory: number][]): Shares => ({
  me: 1,
  at: NOW,
  held: mine,
  mine: mine > 0 ? [program(1, mine)] : [],
  others: others.map(([session, memory]) => program(session, memory)),
  left: [],
})

test('a session holds much with a gibibyte or more, when fewer than three hold more', () => {
  expect(holdsMuch(shares(1000))).toBe(false)
  expect(holdsMuch(shares(1024, [2, 3000], [3, 3000]))).toBe(true)
  expect(holdsMuch(shares(1024, [2, 3000], [3, 3000], [4, 700], [4, 700]))).toBe(false)
})

describe('an announced launch', () => {
  const launch = (over: Partial<Launch> = {}): Launch => ({ session: 2, what: 'a build', memory: 4096, at: NOW, held: 1000, ...over })

  test('counts until its session has taken as much since', () => {
    const at = (held: number) => launchesToCome([launch()], shares(0, [2, held]), NOW)
    expect(at(1000)).toEqual({ list: [launch()], memory: 4096, shown: [] })
    expect(at(2000).memory).toBe(3096)
    expect(at(5096)).toEqual({ list: [], memory: 0, shown: [launch()] })
  })

  test('counts in full when it came after the programs were listed', () => {
    expect(launchesToCome([launch({ at: NOW + 1 })], shares(0, [2, 9000]), NOW + 1).memory).toBe(4096)
  })

  test('of a session started by an agent does not take that session for what it started', () => {
    const found = programs({ pid: 10, ...CLAUDE }, { pid: 30, session: 10, args: 'claude -p go', own: 700, age: 300 }, { pid: 60, ...CLAUDE })
    const own = sharesOf(found, 30, 'c30')
    const given = { session: own.me, what: 'a build', memory: 600, at: NOW, held: own.held }
    expect(launchesToCome([given], sharesOf(found, 60, 'c60'), NOW).memory).toBe(600)
  })

  test('counts in full when what its session held was not known', () => {
    expect(launchesToCome([launch({ held: null })], shares(0, [2, 9000]), NOW).memory).toBe(4096)
  })

  test('counts for five minutes at most', () => {
    expect(launchesToCome([launch({ at: NOW - 5 * MINUTE })], shares(0), NOW).list).toEqual([])
  })

  test('shows with the others of its session, what it takes counted once', () => {
    const two = [launch(), launch({ what: 'a game', memory: 2048, held: 1500 })]
    expect(launchesToCome(two, shares(0, [2, 2000]), NOW)).toMatchObject({ list: two, memory: 5144 })
  })
})

describe('what the agent says it starts', () => {
  test('is read with its size', () => {
    expect(askFrom({ what: ' a  "build"\n', memoryGib: 1.5 })).toEqual({ what: 'a build', memory: 1536 })
    expect(askFrom({})).toEqual({ what: null, memory: null })
  })

  test('is refused when it does not hold together', () => {
    expect(askFrom({ memoryGib: 2 })).toMatchObject({ error: expect.stringContaining('`what`') })
    expect(askFrom({ what: 'a build', memoryGib: 'lots' })).toMatchObject({ error: expect.stringContaining('memoryGib') })
  })
})

const MEMORY = { at: NOW, total: 30 * GIB, available: 8 * GIB, swapTotal: 8 * GIB, swapUsed: 2 * GIB, pressure: 0 }
const answer = (over: Partial<Parameters<typeof answerText>[0]> = {}) =>
  answerText({ memory: MEMORY, shares: shares(0), launch: null, launches: { list: [], memory: 0 }, limits: limitsFrom({}, MEMORY.total), isShort: false, canBeTold: true, now: NOW, ...over })

describe('the answer of the tool', () => {
  test('says what is available, what this session runs and since when, and what the others hold', () => {
    const left = [{ ...program(9, 900, 'java'), isLeft: true }]
    const text = answer({ shares: { ...shares(2048, [2, 3000], [3, 500]), left } })
    expect(text).toContain('Available: 8.0 GiB of 30.0 GiB. Swap used: 2.0 GiB of 8.0 GiB.')
    expect(text).toContain("This session's programs, 2.0 GiB:\n- tool: 2.0 GiB, process 2148, started 12 min ago")
    expect(text).toContain('2 other sessions hold 3.4 GiB: tool 2.9 GiB, tool 500 MiB.')
    expect(text).toContain('Programs left running by sessions that have ended hold 900 MiB: java 900 MiB.')
    expect(text).not.toContain('announced')
  })

  test('counts what is announced, and says when memory would run short', () => {
    const mine: Launch = { session: 1, what: 'a game', memory: 4096, at: NOW, held: 0 }
    expect(answer({ launch: mine })).toContain('Once yours has started, about 4.0 GiB would be left.')
    const first: Launch = { session: 2, what: 'a build', memory: 3072, at: NOW - 1000, held: 0 }
    const text = answer({ launch: mine, launches: { list: [first], memory: 3072 } })
    expect(text).toContain('- "a build", 3.0 GiB expected, by another session 1 s ago, before yours')
    expect(text).toContain('Once yours and all of it has started, about 1.0 GiB would be left, and under 3.0 GiB the machine is short of memory.')
    expect(answer({ launch: { ...mine, memory: 20 * GIB } })).toContain('12.0 GiB would be missing')
  })

  test('lists the largest launches announced, and sums up the rest', () => {
    const list = [1, 2, 3, 4, 5, 6, 7].map((n): Launch => ({ session: n === 7 ? 1 : 2, what: `step ${n}`, memory: n * 100, at: NOW - 1000, held: 0 }))
    const text = answer({ launches: { list, memory: 2800 } })
    expect(text).toContain('- "step 7", 700 MiB expected, by this session 1 s ago\n- "step 6", 600 MiB expected, by another session 1 s ago')
    expect(text).toContain('- 2 smaller: 300 MiB expected')
  })

  test('says so when the programs could not be listed', () => {
    expect(answer({ shares: null })).toContain('The programs could not be listed.')
  })
})

test('the alert lists the programs, and speaks as the mod', () => {
  const text = holdsText({ ...MEMORY, available: GIB }, shares(5000), NOW)
  expect(text).toStartWith('From resource-guard, the mod that watches the memory of this machine. The person did not write this')
  expect(text).toContain('1.0 GiB left of 30.0 GiB')
  expect(text).toContain('- tool: 4.9 GiB, process 5100, started 12 min ago')
  expect(text).toContain('those the person may be using')
})

test('the line under the prompt says what the session holds when it holds much', () => {
  const low = { ...MEMORY, available: GIB }
  expect(statusText(low, null)).toBe('Memory low: 1.0 GiB left')
  expect(statusText(low, [program(1, 5000, 'java'), program(1, 600, 'node'), program(1, 500)])).toBe('Memory low: 1.0 GiB left, this session holds 6.0 GiB (java, node…)')
})
