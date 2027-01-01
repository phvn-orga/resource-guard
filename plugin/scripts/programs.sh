#!/bin/sh
# The programs of this machine as /proc and ps tell them, for rules.ts to read:
# first the session each was started by, as `<pid>/environ:CLAUDE_...=<value>`
# (these three variables alone ever leave a program's environment), then its
# memory in KiB as `m <pid> <anonymous> <shared> <swapped>`, then
# `p <pid> <parent> <age in seconds> <command line>`. Around it, a second apart,
# two samples of what each has had of the processor.
cd /proc || exit 1

# `s <time of every core> <cores> 1`, then `c <pid> <parent> <start> <time>`, all
# in clock ticks. The 1 says that a process's time includes that of the children
# it waited for.
sample() {
  awk '/^cpu /{ for (i = 2; i <= 9; i++) total += $i } /^cpu[0-9]/{ cores++ } END { printf "s %.0f %d 1\n", total, cores }' stat
  # The name comes second, in parentheses, and may hold anything, spaces included.
  cat [0-9]*/stat 2>/dev/null | sed -n 's/^\([0-9]*\) (.*) . /\1 /p' | awk 'NF > 40 { print "c", $1, $2, $20, $12 + $13 + $14 + $15 }'
}

sample
# A value with a line break would add lines of its own.
grep -azoHE '^CLAUDE_(CODE_SESSION_ID|CODE_CHILD_SESSION|PID)=[[:alnum:]_-]*$' [0-9]*/environ 2>/dev/null | tr '\0' '\n'
# Through cat: some awks stop at the first file that is gone, and programs end all the time.
cat [0-9]*/status 2>/dev/null | awk '
  /^Pid:/ { pid = $2; anon = shared = 0 }
  /^RssAnon:/ { anon = $2 }
  /^RssShmem:/ { shared = $2 }
  /^VmSwap:/ { print "m", pid, anon, shared, $2 }
'
ps -eo pid=,ppid=,etimes=,args= | sed 's/^ */p /'
sleep 1
sample
