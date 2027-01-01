import { describe, expect, mock, test } from 'claude-code/testing'

const NOW = 1_800_000_000_000
const TOOL = 'mcp__resource-guard__check_machine'
const ME = 10
const OTHER = 20
/** Of 30 GiB: low is under 3, and there is room again from 4.5. */
const LOW = 2_000
const ROOM = 9_000

type Program = { pid: number; session: number; memory: number; name?: string }
type World = {
  platform?: string
  /** MiB. */
  available?: number
  programs?: Program[]
  /** The main conversation's prompt cache; absent before its first response. */
  isWarm?: boolean
  hasAutoModel?: boolean
  status?: 'busy' | 'idle'
  /** The script that lists the programs fails. */
  isListBroken?: boolean
  /** How long a reading takes (ms). */
  delay?: number
  /** Prompts do not enter. */
  isRefusing?: boolean
  /** What prompts wait for before they enter or not. */
  answer?: Promise<unknown>
  store?: Record<string, unknown>
}

// Stands for the engine and the machine beneath the mod. Nothing is taken from
// the real memory, and no real program is read.
const machine = (on: any, world: World = {}) => {
  const w = { platform: 'linux', available: 12_000, programs: [] as Program[], isWarm: true, status: 'idle', ...world }
  const store = new Map<string, { value: any; version: number }>(Object.entries(world.store ?? {}).map(([key, value]) => [key, { value, version: 1 }]))
  const state: Record<string, any> = {}
  let version = 1
  const seen = { prompts: [] as string[], rows: [] as string[], status: [] as unknown[], ran: [] as (readonly string[])[], registered: [] as string[] }
  const clock = mock.clock(on, { now: NOW })
  const meminfo = () => `MemTotal: ${30_720 * 1024} kB\nMemAvailable: ${w.available * 1024} kB\n`
  const listed = () =>
    [
      `p ${ME} 1 9000 claude`,
      `p ${OTHER} 1 9000 claude`,
      ...w.programs.flatMap(p => [
        `${p.pid}/environ:CLAUDE_CODE_SESSION_ID=c${p.session}`,
        `${p.pid}/environ:CLAUDE_CODE_CHILD_SESSION=1`,
        `${p.pid}/environ:CLAUDE_PID=${p.session}`,
        `m ${p.pid} ${p.memory * 1024} 0 0`,
        `p ${p.pid} 1 600 ${p.name ?? 'tool'}`,
      ]),
    ].join('\n')
  on('tool.register', (_: any, e: any) => (seen.registered.push(e.name), { value: { tool: `mcp__resource-guard__${e.name}` } }))
  on('session.id', () => ({ value: 'c10' }))
  on('session.info', () => ({ value: { platform: w.platform, state: { status: w.status } } }))
  on('session.usage', () => ({ value: { startedAt: 0, context: { window: 1 }, rateLimits: [], ...(w.isWarm === undefined ? {} : { promptCache: { isWarm: w.isWarm, ttl: '1h' } }) } }))
  on('process.hookEnv', () => ({ value: { CLAUDE_PID: String(ME) } }))
  // The engine completes the path with a drive where the tests run on Windows.
  on('fs.read', (_: any, e: any) => ({ value: e.path.endsWith('meminfo') ? meminfo() : 'some avg10=0.00 avg60=0.00 avg300=0.00 total=0' }))
  on('process.run', async (_: any, e: any) => {
    seen.ran.push(e.argv)
    if (w.delay) await clock.sleep(w.delay)
    const isList = e.argv.at(-1).endsWith('programs.sh') || e.argv.includes('-Programs')
    const stdout = (w.platform === 'windows' ? meminfo() : '') + (isList ? listed() : '')
    return { value: { exitCode: isList && w.isListBroken ? 1 : 0, stdout, stderr: '' } }
  })
  on('store.get', (_: any, e: any) => {
    const held = store.get(e.key)
    return { value: held?.value, ...(e.isVersioned ? { version: held?.version ?? 0 } : {}) }
  })
  on('store.set', (_: any, e: any) => {
    const held = store.get(e.key)?.version ?? 0
    if (e.ifVersion !== undefined && e.ifVersion !== held) return { value: { isSet: false, version: held } }
    store.set(e.key, { value: e.value, version: held + 1 })
    return { value: e.ifVersion === undefined ? undefined : { isSet: true, version: held + 1 } }
  })
  on('store.delete', (_: any, e: any) => (store.delete(e.key), { value: undefined }))
  on('store.keys', () => ({ value: [...store.keys()] }))
  on('state.get', (_: any, e: any) => {
    if (e.plugin === 'auto-model') return { value: { value: w.hasAutoModel ? {} : undefined, version: 1 } }
    return { value: { value: state[e.key], version: state[e.key] === undefined ? 0 : version } }
  })
  on('state.set', (_: any, e: any) => {
    state[e.key] = e.value
    version += 1
    return { value: { isSet: true, version } }
  })
  on('prompt.submit', async (_: any, e: any) => {
    seen.prompts.push(e.text)
    const isDropped = w.isRefusing
    await w.answer
    return isDropped ? { drop: 'a Stop stands' } : { text: e.text }
  })
  on('session.append', (_: any, e: any, next: any) => (seen.rows.push(e.message.content[0].text), next(e)))
  on('ui.status', (_: any, e: any) => (seen.status.push(e.text), { value: undefined }))
  on('session.start', (_: any, e: any) => ({ cwd: e.cwd }))
  on('session.end', () => ({ sessionId: 'c10' }))
  on('turn.start', (_: any, e: any) => ({ turnId: e.turnId }))
  on('turn.complete', (_: any, e: any) => ({ text: e.answer }))
  on('tool.call', { tool: 'Bash' }, () => ({ result: { stdout: '', stderr: '', interrupted: false } }))
  const lists = () => seen.ran.filter(argv => argv.at(-1)!.endsWith('programs.sh') || argv.includes('-Programs')).length
  return { w, seen, state, store, clock, lists }
}

const start = async ($: any, clock: any, isInteractive = true) => {
  await $.session.start({ cwd: '/work', surface: 'terminal', isInteractive } as any)
  await clock.settle()
}
const begin = ($: any) => $.turn.start({ text: 'go', turnId: 't1' } as any)
const end = ($: any) => $.turn.complete({ turnId: 't1', answer: 'done', durationMs: 1, isAborted: false, reason: 'answer' } as any)
const bash = ($: any, agentId?: string) => $.tool.call({ tool: 'Bash', command: 'ls', ...(agentId ? { agentId } : {}) } as any)
// The call waits for the launches announced at the same moment.
const ask = async ($: any, clock: any, input: object = {}, agentId?: string) => {
  const call = $.tool.call({ tool: TOOL, ...input, ...(agentId ? { agentId } : {}) } as any)
  await clock.advance(1_000)
  return call
}
const HOLDS = 'This session is one of those that hold the most'
const WAIT = 'This session holds little of it'
const AGAIN = 'there is room again,'
const mine = (memory: number, pid = 11): Program => ({ pid, session: ME, memory, name: 'java -jar game.jar' })
const others = (memory: number, pid = 21): Program => ({ pid, session: OTHER, memory })

describe('the tool', () => {
  test('answers with the memory, this session\'s programs and the others\'', async ($, on) => {
    const { clock } = machine(on, { programs: [mine(2048), others(3072)] })
    await start($, clock)
    const r: any = await ask($, clock)
    expect(r.result).toContain('Available: 11.7 GiB of 30.0 GiB.')
    expect(r.result).toContain('- java game.jar: 2.0 GiB, process 11, started 10 min ago')
    expect(r.result).toContain('Another session holds 3.0 GiB: tool 3.0 GiB.')
  })

  test('two sessions that announce a launch at the same moment each see the other', async ($, on) => {
    const { clock, store } = machine(on)
    await start($, clock)
    const call = $.tool.call({ tool: TOOL, what: 'a game', memoryGib: 4 } as any)
    await clock.settle()
    // The other one reads the store now: ours is there.
    expect([...store.values()].map(v => v.value.what)).toContain('a game')
    // Its own comes while ours still waits.
    store.set('launch/20//a build', { value: { session: OTHER, what: 'a build', memory: 6144, at: NOW + 300, held: 0 }, version: 1 })
    await clock.advance(1_000)
    const r: any = await call
    expect(r.result).toContain('- "a build", 6.0 GiB expected, by another session 1 s ago, after yours')
    expect(r.result).toContain('about 1.7 GiB would be left')
  })

  test('the launch of a subagent and that of the main thread are counted apart, one said again once', async ($, on) => {
    const { clock } = machine(on)
    await start($, clock)
    await ask($, clock, { what: 'a build', memoryGib: 2 }, 'a1')
    await ask($, clock, { what: 'a build', memoryGib: 2 }, 'a1')
    const r: any = await ask($, clock, { what: 'a game', memoryGib: 4 })
    expect(r.result.match(/- "a build"/g)).toHaveLength(1)
    expect(r.result).toContain('about 5.7 GiB would be left')
  })

  test('an announcement is taken out of the store once it no longer counts', async ($, on) => {
    const { clock, store } = machine(on, { store: { 'launch/20//a build': { session: OTHER, what: 'a build', memory: 6144, at: NOW - 300_000, held: 0 } } })
    await start($, clock)
    const r: any = await ask($, clock)
    expect(r.result).not.toContain('a build')
    expect(store.has('launch/20//a build')).toBe(false)
  })

  test('a launch that has shown is not counted again once it gives its memory back', async ($, on) => {
    const shown = { session: OTHER, what: 'a build', memory: 4096, at: NOW, held: 1000 }
    const { w, clock } = machine(on, { programs: [others(5096)], store: { 'launch/20//a build': shown } })
    await start($, clock)
    await ask($, clock)
    w.programs = [others(1000)]
    await clock.advance(5_000)
    expect(((await ask($, clock)) as any).result).not.toContain('a build')
  })

  test('the launches of a session that ends go with it', async ($, on) => {
    const other = { session: OTHER, what: 'a build', memory: 6144, at: NOW, held: 0 }
    const { clock, store } = machine(on, { store: { 'launch/20//a build': other } })
    await start($, clock)
    await ask($, clock, { what: 'a game', memoryGib: 4 })
    await $.session.end({ reason: 'prompt_input_exit' } as any)
    expect([...store.keys()].filter(key => key.startsWith('launch/'))).toEqual(['launch/20//a build'])
  })

  test('still answers with the memory when the programs cannot be listed', async ($, on) => {
    const { clock } = machine(on, { isListBroken: true })
    await start($, clock)
    const r: any = await ask($, clock)
    expect(r.result).toContain('Available: 11.7 GiB')
    expect(r.result).toContain('The programs could not be listed.')
  })

  test('a call that says nothing is refused with why', async ($, on) => {
    const { clock } = machine(on)
    await start($, clock)
    expect(await ask($, clock, { memoryGib: 2 })).toMatchObject({ deny: expect.stringContaining('`what`') })
  })

  test('is not there on a system the mod does not read', async ($, on) => {
    const { clock, seen } = machine(on, { platform: 'macos' })
    await start($, clock)
    await clock.advance(10_000)
    expect(seen).toMatchObject({ registered: [], ran: [] })
  })
})

describe('the sessions share their readings', () => {
  test('the programs are listed once for all, while the others wait', async ($, on) => {
    const { clock, store, lists } = machine(on, {
      store: { programs: { at: 0, value: null, takenUntil: NOW + 15_000 } },
    })
    await start($, clock)
    const call = $.tool.call({ tool: TOOL } as any)
    await clock.advance(400)
    store.set('programs', { value: { at: NOW + 300, value: { at: NOW + 300, list: [], nested: {} }, takenUntil: 0 }, version: 2 })
    await clock.advance(200)
    expect(((await call) as any).result).toContain('This session has no program running.')
    expect(lists()).toBe(0)
  })

  test('a session that ended while it read holds nobody for long', async ($, on) => {
    const { clock, lists } = machine(on, { store: { programs: { at: 0, value: null, takenUntil: NOW + 15_000 } } })
    await start($, clock)
    const call = $.tool.call({ tool: TOOL } as any)
    await clock.advance(6_000)
    expect(((await call) as any).result).toContain('The programs could not be listed.')
    await clock.advance(9_000)
    await ask($, clock)
    expect(lists()).toBe(1)
  })

  test('a list too old is not given in place of the one that is slow to come', async ($, on) => {
    const old = { at: NOW - 3_600_000, list: [{ pid: 11, name: 'java', memory: 9000, startedAt: 0, session: ME, conversation: 'c10', isLeft: false }], nested: {} }
    const { clock } = machine(on, { store: { programs: { at: NOW - 3_600_000, value: old, takenUntil: NOW + 15_000 } } })
    await start($, clock)
    const call = $.tool.call({ tool: TOOL } as any)
    await clock.advance(6_000)
    expect(((await call) as any).result).toContain('The programs could not be listed.')
  })

  test('with room, only the memory is read', async ($, on) => {
    const { clock, seen } = machine(on)
    await start($, clock)
    await clock.advance(60_000)
    expect(seen).toMatchObject({ ran: [], prompts: [], status: [] })
  })

  test('on Windows, one reading every fifteen seconds serves all', async ($, on) => {
    const { clock, seen } = machine(on, { platform: 'windows' })
    await start($, clock)
    await clock.advance(30_000)
    expect(seen.ran.length).toBeLessThanOrEqual(3)
    expect(seen.ran[0]).toContain('powershell')
  })
})

describe('when memory runs low', () => {
  test('the session that holds the most is told within seconds while it works, once per shortage', async ($, on) => {
    const { w, clock, seen } = machine(on, { programs: [mine(9000), others(500)] })
    await start($, clock)
    await begin($)
    w.available = LOW
    await clock.advance(5_000)
    expect(seen.prompts).toHaveLength(1)
    expect(seen.prompts[0]).toContain(HOLDS)
    expect(seen.prompts[0]).toContain('- java game.jar: 8.8 GiB, process 11')
    await clock.advance(120_000)
    expect(seen.prompts).toHaveLength(1)
  })

  test('it is woken when idle', async ($, on) => {
    const { w, clock, seen } = machine(on, { programs: [mine(9000)] })
    await start($, clock)
    w.available = LOW
    await clock.advance(5_000)
    expect(seen.prompts[0]).toContain(HOLDS)
  })

  test('a session that holds little is not woken, and is told only at work', async ($, on) => {
    const { w, clock, seen } = machine(on, { programs: [mine(300), others(9000)] })
    await start($, clock)
    w.available = LOW
    await clock.advance(20_000)
    expect(seen.prompts).toEqual([])
    await begin($)
    await clock.advance(5_000)
    expect(seen.prompts).toHaveLength(1)
    expect(seen.prompts[0]).toContain(WAIT)
  })

  test('one told to wait hears of its programs once they are among the largest', async ($, on) => {
    const { w, clock, seen } = machine(on, { programs: [mine(300)], available: LOW })
    await start($, clock)
    await begin($)
    await clock.advance(5_000)
    w.programs = [mine(5000)]
    await clock.advance(20_000)
    expect(seen.prompts.map(p => p.includes(HOLDS))).toEqual([false, true])
  })

  test('an alert that did not enter is sent again once a turn runs, not before', async ($, on) => {
    const { w, clock, seen } = machine(on, { programs: [mine(9000)], available: LOW, isRefusing: true })
    await start($, clock)
    await clock.advance(30_000)
    expect(seen.prompts).toHaveLength(1)
    w.isRefusing = false
    await begin($)
    await clock.advance(20_000)
    expect(seen.prompts).toHaveLength(2)
  })

  test('an alert refused during a turn is not sent at every reading', async ($, on) => {
    const { clock, seen } = machine(on, { programs: [mine(9000)], available: LOW, isRefusing: true })
    await begin($)
    await start($, clock)
    await clock.advance(30_000)
    expect(seen.prompts).toHaveLength(1)
  })

  test('an alert ignored long after changes nothing to the next shortage', async ($, on) => {
    let ignore = () => {}
    const answer = new Promise<void>(resolve => (ignore = resolve))
    const { w, clock, seen } = machine(on, { programs: [mine(9000)], available: LOW, isRefusing: true, answer })
    await start($, clock)
    w.available = ROOM
    await clock.advance(40_000)
    ignore()
    await clock.settle()
    Object.assign(w, { available: LOW, isRefusing: false })
    await clock.advance(5_000)
    expect(seen.prompts).toHaveLength(2)
  })

  test('on an expired cache, an idle session is not woken, and the person sees it', async ($, on) => {
    const { clock, seen } = machine(on, { programs: [mine(9000)], available: LOW, isWarm: false })
    await start($, clock)
    await clock.advance(20_000)
    expect(seen.prompts).toEqual([])
    expect(seen.status).toEqual(['Memory low: 2.0 GiB left, this session holds 8.8 GiB (java game.jar)'])
    // The person is back: the turn that runs is told.
    await begin($)
    await clock.advance(5_000)
    expect(seen.prompts).toHaveLength(1)
  })

  test('with auto-model, the message goes to it on an expired cache', async ($, on) => {
    const { clock, seen } = machine(on, { programs: [mine(9000)], available: LOW, isWarm: false, hasAutoModel: true })
    await start($, clock)
    expect(seen.prompts).toHaveLength(1)
  })

  test('the kernel is asked to close the programs of the agents first, on Linux alone', async ($, on) => {
    const { clock, seen } = machine(on, { programs: [mine(9000), others(500)], available: LOW })
    await start($, clock)
    expect(seen.ran.find(argv => argv[1]?.endsWith('first-to-close.sh'))?.slice(2)).toEqual(['11', '21'])
  })

  test('on Windows, everything comes from PowerShell, and nothing is asked of the kernel', async ($, on) => {
    const { clock, seen } = machine(on, { platform: 'windows', programs: [mine(9000)], available: LOW })
    await start($, clock)
    expect(seen.prompts[0]).toContain(HOLDS)
    expect(seen.ran.every(argv => argv[0] === 'powershell')).toBe(true)
  })

  test('the line under the prompt can be hidden', { options: { display: false } }, async ($, on) => {
    const { clock, seen } = machine(on, { available: LOW })
    await start($, clock)
    expect(seen.status).toEqual([])
  })
})

describe('when there is room again', () => {
  // Past the thirty seconds it has to last.
  const free = async (w: any, clock: any) => {
    w.available = ROOM
    await clock.advance(40_000)
  }

  test('a session at work is told, and the line goes', async ($, on) => {
    const { w, clock, seen } = machine(on, { available: LOW })
    await start($, clock)
    await begin($)
    await clock.advance(5_000)
    await free(w, clock)
    expect(seen.prompts).toHaveLength(2)
    expect(seen.prompts[1]).toContain(AGAIN)
    expect(seen.status.at(-1)).toBe(undefined)
  })

  test('one whose turn has ended reads it with its next prompt', async ($, on) => {
    const { w, clock, seen } = machine(on, { available: LOW })
    await start($, clock)
    await begin($)
    await clock.advance(5_000)
    await end($)
    await free(w, clock)
    expect(seen.prompts).toHaveLength(1)
    expect(seen.rows).toHaveLength(1)
    expect(seen.rows[0]).toContain(AGAIN)
  })

  test('one that put a launch off is woken to go on', async ($, on) => {
    const { w, clock, seen } = machine(on, { available: LOW })
    await start($, clock)
    await begin($)
    const r: any = await ask($, clock, { what: 'a build', memoryGib: 3 })
    expect(r.result).toContain('Memory is low. Start nothing heavy now: you will be told when there is room again.')
    await end($)
    await free(w, clock)
    expect(seen.prompts.at(-1)).toContain(AGAIN)
  })

  test('on an expired cache without auto-model, the person is shown that it waits, until the next turn', async ($, on) => {
    const { w, clock, seen } = machine(on, { available: LOW, isWarm: false })
    await start($, clock)
    await begin($)
    await ask($, clock, { what: 'a build' })
    await end($)
    await free(w, clock)
    expect(seen.status.at(-1)).toContain('this session put a launch off')
    await begin($)
    await clock.advance(5_000)
    expect(seen.status.at(-1)).toBe(undefined)
  })

  test('the person is shown that it waits too when it could not be woken, through another shortage', async ($, on) => {
    const { w, clock, seen } = machine(on, { available: LOW })
    await start($, clock)
    await begin($)
    await ask($, clock, { what: 'a build' })
    await end($)
    w.isRefusing = true
    await free(w, clock)
    await clock.advance(5_000)
    expect(seen.status.at(-1)).toContain('this session put a launch off')
    w.available = LOW
    await clock.advance(5_000)
    expect(seen.status.at(-1)).toContain('Memory low')
    await free(w, clock)
    expect(seen.status.at(-1)).toContain('this session put a launch off')
  })

  test('one that was told nothing is left alone', async ($, on) => {
    const { w, clock, seen } = machine(on, { available: LOW })
    await start($, clock)
    await clock.advance(5_000)
    await free(w, clock)
    expect(seen).toMatchObject({ prompts: [], rows: [] })
  })
})

describe('a subagent at work', () => {
  test('hears of it with the result of its next call, once, then that there is room', async ($, on) => {
    const { w, clock } = machine(on, { programs: [mine(9000)], available: LOW })
    await start($, clock)
    const [first, second, other]: any[] = [await bash($, 'a1'), await bash($, 'a1'), await bash($, 'a2')]
    expect(first.context).toHaveLength(1)
    expect(first.context[0]).toContain('- java game.jar: 8.8 GiB, process 11')
    expect(first.context[0]).toContain('Stop now those you started and no longer need, and no other')
    expect(second.context).toBe(undefined)
    expect(other.context).toHaveLength(1)
    w.available = ROOM
    await clock.advance(40_000)
    const after: any = await bash($, 'a1')
    expect(after.context[0]).toContain(AGAIN)
    expect(((await bash($, 'a1')) as any).context).toBe(undefined)
  })

  test('hears of a second shortage that began while it ran one command', async ($, on) => {
    const { w, clock } = machine(on, { available: LOW })
    await start($, clock)
    await bash($, 'a1')
    w.available = ROOM
    await clock.advance(40_000)
    w.available = LOW
    await clock.advance(5_000)
    expect(((await bash($, 'a1')) as any).context[0]).toContain('running out of memory')
  })

  test('is not told before the programs are listed', async ($, on) => {
    const { clock } = machine(on, { programs: [mine(9000)], available: LOW, delay: 3_000 })
    await start($, clock)
    expect(((await bash($, 'a1')) as any).context).toBe(undefined)
    await clock.advance(3_000)
    expect(((await bash($, 'a1')) as any).context[0]).toContain('java game.jar')
  })

  test('hears of it even when the programs cannot be listed', async ($, on) => {
    const { clock } = machine(on, { available: LOW, isListBroken: true })
    await start($, clock)
    expect(((await bash($, 'a1')) as any).context[0]).toContain('Start nothing heavy')
  })

  test('is asked to report what it put off, since it cannot be told later', async ($, on) => {
    const { clock } = machine(on, { available: LOW })
    await start($, clock)
    const r: any = await ask($, clock, { what: 'a build' }, 'a1')
    expect(r.result).toContain('report what was put off')
  })

  test('the main thread does not: it was sent a message', async ($, on) => {
    const { clock } = machine(on, { programs: [mine(9000)], available: LOW })
    await start($, clock)
    expect(((await bash($)) as any).context).toBe(undefined)
  })

  test('in a session nobody is at, the main thread hears of it the same way, and is never woken', async ($, on) => {
    const { clock, seen } = machine(on, { programs: [mine(9000)], available: LOW })
    await start($, clock, false)
    expect(((await bash($)) as any).context).toHaveLength(1)
    const r: any = await ask($, clock, { what: 'a build' })
    expect(r.result).not.toContain('you will be told')
    expect(seen.prompts).toEqual([])
  })
})
