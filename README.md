# resource-guard

A Claude Code mod for machines where several sessions work at once. Each session knows what the machine can still take before it starts something heavy, and when memory runs low or the processor is saturated, the sessions that cause it are told to stop what no longer serves.

## Install

```sh
claude plugin marketplace add phvn-orga/resource-guard
claude plugin install resource-guard@resource-guard
```

Linux and Windows are supported. On macOS the mod does nothing.

With [auto-model](https://github.com/phvn-orga/auto-model), use version 0.7.0 or later: it asks you before an alert wakes a session whose prompt cache has expired.

## What it does

- **Gives the agent a tool to check the machine**, `mcp__resource-guard__check_machine`, to call before a game, a whole build, several tools at once. Its description tells the agent when, so you have no rule to write. Subagents can call it too.
- **Lets a session announce what it starts**, so that two of them do not count on the same free memory or cores.
- **Alerts the sessions that fill the memory or saturate the processor**, with the list of their programs, and tells the others to start nothing heavy.
- **On Linux, has the kernel close the agents' programs first** if memory runs out all the same, before Orca or the desktop.

It sets no limit, keeps no queue and refuses nothing: the agent is told, and decides.

### The tool

| Field | Content |
|---|---|
| `what` | What the agent is about to start, in a few words. Without it, the call only answers. |
| `memoryGib` | The memory it expects that to take. |
| `cores` | The cores it expects that to keep busy. |

It answers with:

- the memory available, the swap used and, on Linux, how much programs wait for memory;
- the cores in use, and how much programs wait for one;
- this session's programs, with the memory, the cores and the age of each;
- what the other sessions take, and what ended sessions left running;
- the launches the others announced, and what would be left once they and this one have started.

An announced launch counts for every session until what it takes shows in the figures, or for five minutes.

### Which programs belong to a session

Every program an agent starts inherits variables that name its session. They are still there once the program has left the session's process tree (`systemd-run`, a Gradle daemon, `Start-Process`). What Claude Code runs for itself, such as an MCP server, is not listed.

Only names are shown, never arguments: they may hold a secret. For Java, Node, Python and the like, the name includes what they run.

### The alert

| | Short | Room again |
|---|---|---|
| Memory | Less than 10% available | 15% available for thirty seconds |
| Processor | Programs wait their turn on half of the cores | On a quarter of them |

For the processor, both are averages over a minute. What counts is not how many cores are in use, since a build rightly uses them all, but that programs wait for one: at 50%, half as many programs again want to run as there are cores. A build that fits the machine alerts nobody.

In between, a session is told once.

| Session | What it is told |
|---|---|
| One of the three that take the most, from 1 GiB or half a core | The list of its programs: stop those that no longer serve, keep any you may be using. It is told even when idle. |
| Another one at work | Start nothing heavy for now. |
| Another one that is idle | Nothing. |
| A subagent at work | The same as its session, with the result of its next tool call. |

The message says that it comes from the mod, not from you. It enters a running turn at its next step. Once there is room again, of both, the sessions that were told hear of it. An idle one is woken for that only when it had announced a launch during the shortage.

An idle session whose prompt cache has expired would read its whole context again. With auto-model, you are asked first. Without it, the session is not woken, and a line under the prompt shows you what it takes. If it had put a launch off, the line also tells you once there is room again.

## Options

Set them with `/config` or at install.

| Option | Default | Description |
|---|---|---|
| `lowPercent` | `10` | Share of the memory, in percent, under which the sessions are alerted. There is room again at one and a half times that share. |
| `saturatedPercent` | `50` | Share of the cores, in percent, on which programs wait their turn, from which the sessions are alerted. There is room again at half that share. |
| `display` | `true` | Shows a line under the prompt while memory is low or the processor saturated. |

## State it publishes

For other mods. Types are in `plugin/types/index.d.ts`. Sizes are in MiB.

| Key | Content |
|---|---|
| `memory` | The last reading: total, available, swap, pressure. |
| `cpu` | The last reading: cores, those in use, and the share of them on which programs wait. |
| `programs` | This session's programs when they were last listed, the largest first. |
| `shortages` | For `memory` and `cpu`, the shortage under way, what this session was told and since when; null while there is room. |

## What it costs

- **Linux**: each session reads four files of `/proc` every five seconds. The programs are listed only for a call of the tool and during a shortage, by one session for all. It takes about a second, which the script spends asleep to measure what each program uses.
- **Windows**: one session runs PowerShell for all every fifteen seconds to read the memory and the processor.

## Known limits

- An agent that waits for a command reads no alert until it ends. Only the call before the launch prevents that case.
- On Windows, the system does not tell how long programs wait for a core: the mod measures it with a computation of a third of a second at each reading. It is a little less precise than on Linux.
- On Windows, a build that starts many short programs shows fewer cores than it uses: the time of a program that has ended is lost.
- On Windows, the variables of a program are read from its memory, since the system has no command for it. Where a security tool prevents that, the tool and the alert do without the list of programs.
- On Linux, `systemd-oomd` ignores the order given to the kernel: it chooses by control group. What protects the desktop from it belongs to the machine's setup.
- In a session nobody is at (`claude -p`, the SDK), the alert comes with the result of the next tool call, and nothing is sent between turns.

## License

MIT
