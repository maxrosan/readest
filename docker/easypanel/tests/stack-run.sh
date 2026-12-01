# Starts a service of the full stack test (STK): run.sh <name> <command...>
# It records each start, the memory used every second and a copy of the logs.
# The service replaces this script as the main process, so it gets the signal to
# stop, as it would without the test.
bb=/ctl/busybox
name=$1
shift

"$bb" hostname >> "/ctl/boots/$name"

# Same as `docker stats`: without the disk cache that can be freed at any time.
while :; do
  read -r used < /sys/fs/cgroup/memory.current
  cache=$("$bb" awk '$1 == "inactive_file" { print $2 }' /sys/fs/cgroup/memory.stat)
  killed=$("$bb" awk '$1 == "oom_kill" { print $2 }' /sys/fs/cgroup/memory.events)
  echo "$("$bb" date +%s) $((used - cache)) $killed"
  "$bb" sleep 1
done >> "/ctl/memory/$name" 2> /dev/null &

pipe=/ctl/logs/$name.pipe
"$bb" rm -f "$pipe"
"$bb" mkfifo "$pipe"
"$bb" tee -a "/ctl/logs/$name.log" < "$pipe" &
exec "$@" > "$pipe" 2>&1
