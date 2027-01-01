#!/bin/sh
# The programs of this machine as /proc and ps tell them, for rules.ts to read:
# first the session each was started by, as `<pid>/environ:CLAUDE_...=<value>`
# (these three variables alone ever leave a program's environment), then its
# memory in KiB as `m <pid> <anonymous> <shared> <swapped>`, then
# `p <pid> <parent> <age in seconds> <command line>`.
cd /proc || exit 1
grep -azoHE '^CLAUDE_(CODE_SESSION_ID|CODE_CHILD_SESSION|PID)=.*' [0-9]*/environ 2>/dev/null | tr '\0' '\n'
awk '
  /^Pid:/ { pid = $2 }
  /^RssAnon:/ { anon = $2 }
  /^RssShmem:/ { shared = $2 }
  /^VmSwap:/ { print "m", pid, anon, shared, $2 }
' [0-9]*/status 2>/dev/null
ps -eo pid=,ppid=,etimes=,args= | sed 's/^ */p /'
