#!/bin/sh
# Has the kernel close the given processes before the rest of the machine when
# it runs out of memory. Only upward, which needs no privilege.
for pid; do
  score="/proc/$pid/oom_score_adj"
  read -r held < "$score" && [ "$held" -lt 800 ] && echo 800 > "$score"
done 2>/dev/null
exit 0
