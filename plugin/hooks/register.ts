// The mod's root: wires the engine's events to guard.ts. Nothing here keeps an
// event from going on, and no call is refused but one of the tool whose
// arguments say nothing.

import type { Register } from 'claude-code'

import { besideResult, forgetLaunches, onTool, readOptions, start, turnRuns } from './guard'
import { TOOL_FULL_NAME } from './rules'

export const register: Register = (on, options) => {
  readOptions(options)

  on('session.start', async ($, e, next) => {
    const r = await next(e)
    await start($, e.isInteractive)
    return r
  })

  on('session.end', async ($, e, next) => {
    await forgetLaunches($).catch(() => undefined)
    return next(e)
  })

  on('turn.start', ($, e, next) => {
    if (e.agentId === undefined) turnRuns(true)
    return next(e)
  })

  on('turn.complete', ($, e, next) => {
    if (e.agentId === undefined) turnRuns(false)
    return next(e)
  })

  on('tool.call', { tool: 'mcp__resource-guard__check_machine' }, ($, e) => onTool($, e, e.agentId)).catch(($, e, next) => ({
    deny: `resource-guard failed (${next.error?.message ?? 'unknown'}): check the memory and the processor another way.`,
  }))

  on('tool.call', async ($, e, next) => {
    const r = await next(e)
    if (r.deny !== undefined || e.tool === TOOL_FULL_NAME) return r
    const text = await besideResult($, e.agentId).catch(() => null)
    return text === null ? r : { ...r, context: [...(r.context ?? []), text] }
  }).catch(($, e, next) => next(e))
}
