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

/** What the machine's processor stands at. */
export type ResourceGuardCpu = {
  /** When it was read (ms). */
  at: number
  cores: number
  /** How many cores were busy since the reading before, a few seconds earlier. */
  used: number
  /**
   * The share of the cores on which a program waited for its turn, in percent,
   * averaged over the last minute. Every core may be busy with none waiting:
   * from 0, where the programs that run just fit, to 100, where twice as many
   * as there are cores want to.
   */
  waiting: number
  /** Since how long it is measured (ms): under a minute, the average covers no more than that. */
  covered: number
}

/** A program a session started, with everything it started in turn. */
export type ResourceGuardProgram = {
  pid: number
  /** A name alone: the rest of a command line may hold a secret. */
  name: string
  /** What it holds that only its end would free, what was swapped out included. */
  memory: number
  /** How many cores it kept busy during the second of the reading. */
  cores: number
  /** When it started (ms). */
  startedAt: number
}

/** What a session was told of a shortage: what to stop, since it takes much, or to start nothing heavy. */
export type ResourceGuardTold = 'holds' | 'wait'

/** A shortage of one resource, from its start until there is room again. */
export type ResourceGuardShortage = {
  /** When this session saw it start (ms). */
  since: number
  told: ResourceGuardTold | null
  /** The agent announced a launch during it: it is told when there is room again even if its turn has ended. */
  isWaiting: boolean
  /** Since when there is room again (ms): the shortage ends once it has lasted. */
  roomSince: number | null
}

/** The shortages under way; null for what there is room of. The processor is short when it is saturated: programs wait for a core. */
export type ResourceGuardShortages = { memory: ResourceGuardShortage | null; cpu: ResourceGuardShortage | null }

declare module 'claude-code' {
  interface PluginState {
    'resource-guard': {
      /** The last reading; null before the first. */
      memory: ResourceGuardMemory | null
      /** The last reading; null before the second, since it takes two. */
      cpu: ResourceGuardCpu | null
      /** This session's programs when they were last listed, the largest first: when the agent asked, and during a shortage. */
      programs: ResourceGuardProgram[]
      shortages: Shaped<ResourceGuardShortages>
    }
  }
}
