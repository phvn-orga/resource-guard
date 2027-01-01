// What resource-guard publishes, for other mods. Self-contained, as a contract
// must be: no import. Every size is in MiB.

/** What the machine's memory stands at. */
export type ResourceGuardMemory = {
  /** When it was read (ms). */
  at: number
  total: number
  /** What programs can still take without swapping. On Windows, no more than what the system still agrees to commit. */
  available: number
  swapTotal: number
  swapUsed: number
  /** The share of the last ten seconds when programs waited for memory, in percent; null where the system does not say (Windows). */
  pressure: number | null
}

/** A program a session started, with everything it started in turn. */
export type ResourceGuardProgram = {
  pid: number
  /** A name alone: the rest of a command line may hold a secret. */
  name: string
  /** What it holds that only its end would free, what was swapped out included. */
  memory: number
  /** When it started (ms). */
  startedAt: number
}

/** What a session was told of a shortage: what to stop, since it holds much, or to start nothing heavy. */
export type ResourceGuardTold = 'holds' | 'wait'

/** A shortage of memory, from its start until there is room again. */
export type ResourceGuardShortage = {
  /** When this session saw it start (ms). */
  since: number
  told: ResourceGuardTold | null
  /** The agent announced a launch during it: it is told when there is room again even if its turn has ended. */
  isWaiting: boolean
  /** Since when there is room again (ms): the shortage ends once it has lasted. */
  roomSince: number | null
}

declare module 'claude-code' {
  interface PluginState {
    'resource-guard': {
      /** The last reading; null before the first. */
      memory: ResourceGuardMemory | null
      /** This session's programs when they were last listed, the largest first: when the agent asked, and while memory is low. */
      programs: ResourceGuardProgram[]
      /** The shortage under way; null while there is room. */
      shortage: Shaped<ResourceGuardShortage | null>
    }
  }
}
