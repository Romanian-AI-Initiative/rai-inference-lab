#!/usr/bin/env bash
# Run manually on the VPS as a user already authorised for Docker. No writes.
# No environment dumps, command arguments, mounts, labels or application logs.
set -u
export LC_ALL=C
printf '\nOS / engine / CPU\n'
grep '^PRETTY_NAME=' /etc/os-release
uname -srmo
nproc
lscpu | grep -E 'Architecture:|^CPU\(s\):|Model name:|Core\(s\) per socket:|Thread\(s\) per core:|Socket\(s\):|Hypervisor vendor:'
grep -m1 '^flags' /proc/cpuinfo | grep -oE '\b(avx|avx2|avx512f|avx512_bf16|fma)\b' || :
docker version --format 'client={{.Client.Version}} server={{.Server.Version}}'
docker compose version
docker info --format 'arch={{.Architecture}} cpus={{.NCPU}} ram_bytes={{.MemTotal}} cgroup={{.CgroupVersion}} driver={{.Driver}}'
printf '\nHost memory, swap and filesystem headroom\n'
free -h
swapon --show=TYPE,SIZE,USED,PRIO
root=$(docker info --format '{{.DockerRootDir}}')
df -hT / /srv "${root:-/var/lib/docker}"
df -i /srv "${root:-/var/lib/docker}"
printf '\nCurrent utilisation (redact names before sharing)\n'
docker stats --no-stream --format 'table {{.Name}}\t{{.CPUPerc}}\t{{.MemUsage}}\t{{.PIDs}}'
printf '\nEffective limits for each running container, including Coolify apps (bytes, nanocpus)\n'
docker ps -q | while read -r id; do
  docker inspect --format '{{.Name}} ram={{.HostConfig.Memory}} reserve={{.HostConfig.MemoryReservation}} swap={{.HostConfig.MemorySwap}} nano={{.HostConfig.NanoCpus}} quota={{.HostConfig.CpuQuota}} period={{.HostConfig.CpuPeriod}} cpuset={{.HostConfig.CpusetCpus}} pids={{.HostConfig.PidsLimit}} oom={{.State.OOMKilled}} restarts={{.RestartCount}}' "$id"
done
printf '\nLoad, scheduler, swap activity, pressure\n'
uptime
vmstat 2 6
for kind in cpu memory io; do
  file=/proc/pressure/$kind
  if [[ -r $file ]]; then echo "$kind"; cat "$file"; fi
done
