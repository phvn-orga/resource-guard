// Runs the script of this system against real programs: `node real-programs.mjs`.
// The tests of the mod cannot start any. This process stands for a session.

import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { memoryFrom, programsFrom, sharesOf } from '../hooks/rules.ts'

const scripts = join(dirname(fileURLToPath(import.meta.url)), '..', 'scripts')
const isWindows = process.platform === 'win32'
const CONVERSATION = 'a-conversation'
// Run by an agent, this process has the variables of a session too.
const clean = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('CLAUDE')))
const ofSession = { CLAUDE_CODE_SESSION_ID: CONVERSATION, CLAUDE_PID: String(process.pid) }

/** Starts a program and ends what started it, which leaves it out of the session's process tree. */
const detach = (code, variables) => {
  const starter = `const { spawn } = require('node:child_process')
    const p = spawn(process.execPath, ['-e', ${JSON.stringify(code)}], { detached: true, stdio: 'ignore' })
    p.unref(); console.log(p.pid)`
  return Number(spawnSync(process.execPath, ['-e', starter], { env: { ...clean, ...variables }, encoding: 'utf8' }).stdout)
}
const LIVE = 'setTimeout(() => {}, 60_000);'
const HOLD = `globalThis.held = Buffer.alloc(100 << 20, 1);${LIVE}`
// Its child forgets the variables, as a program started with a clean environment does.
const WITH_CHILD = `require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(HOLD)}], { env: { SystemRoot: process.env.SystemRoot }, stdio: 'ignore' });${LIVE}`

const program = detach(WITH_CHILD, { ...ofSession, CLAUDE_CODE_CHILD_SESSION: '1' })
const server = detach(HOLD, ofSession)
const forger = detach(HOLD, { ...ofSession, CLAUDE_PID: `${process.pid}\n${server}/environ:CLAUDE_CODE_CHILD_SESSION=1`, CLAUDE_CODE_CHILD_SESSION: '1' })
try {
  await new Promise(resolve => setTimeout(resolve, 2_000))
  const at = Date.now()
  const text = isWindows
    ? execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', join(scripts, 'machine.ps1'), '-Programs'], { encoding: 'utf8', maxBuffer: 1 << 26 })
    : execFileSync('sh', [join(scripts, 'programs.sh')], { encoding: 'utf8', maxBuffer: 1 << 26 })
  console.log(`listed in ${Date.now() - at} ms`)

  const { toCloseFirst, ...programs } = programsFrom(text, at)
  const mine = sharesOf(programs, process.pid, CONVERSATION).mine.filter(p => p.conversation === CONVERSATION)
  console.log(mine)
  assert.deepEqual(
    mine.map(p => [p.pid, p.name, p.isLeft]),
    [[program, 'node', false]],
    'the detached program is listed under its session, and neither the server of the session nor what forges lines is',
  )
  // It and its child, the child's 100 MiB included.
  assert.ok(mine[0].memory > 100 && mine[0].memory < 400, `it holds ${mine[0].memory} MiB`)
  assert.ok(at - mine[0].startedAt < 30_000, 'it has just started')
  assert.ok(toCloseFirst.includes(program) && !toCloseFirst.includes(server) && !toCloseFirst.includes(process.pid))

  const memory = isWindows ? memoryFrom(text, null, at) : memoryFrom(readFileSync('/proc/meminfo', 'utf8'), readFileSync('/proc/pressure/memory', 'utf8'), at)
  console.log(memory)
  assert.ok(memory.total > 1024 && memory.available > 0 && memory.available <= memory.total)

  if (!isWindows) {
    const score = pid => Number(readFileSync(`/proc/${pid}/oom_score_adj`, 'utf8'))
    const close = () => execFileSync('sh', [join(scripts, 'first-to-close.sh'), String(program), '999999999'])
    close()
    assert.equal(score(program), 800)
    assert.notEqual(score(server), 800)
  }
} finally {
  // The child of the program first: killed alone, the program would leave it running.
  if (isWindows) spawnSync('taskkill', ['/T', '/F', '/PID', String(program)])
  else process.kill(-program)
  process.kill(server)
  process.kill(forger)
}
