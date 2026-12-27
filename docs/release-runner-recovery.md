# Recover Reckot release runners

## Identify the blocked job

```sh
gh api "repos/weareonyani/REPO/actions/runs/RUN_ID/jobs" --paginate \
  --jq '.jobs[] | {name, status, conclusion, labels, runner_name}'
gh api orgs/weareonyani/actions/runners --paginate \
  --jq '.runners[] | {name, status, busy, labels: [.labels[].name]}'
```

Match every label requested by the job. Runner names do not reliably indicate
their labels. An online but busy runner can still leave jobs queued; check its
active job and start time before assuming the host is down.

| Workload | Labels in addition to `self-hosted`, `reckot` |
| --- | --- |
| Backend CI | `backend` |
| Frontend CI | `frontend` |
| Website and Shortlinks CI and deploy | `general` |
| Mobile title checks and Play uploads | `mobile` |
| Backend deploy, Frontend deploy and project sync | `sync` |

## Recover an offline runner

1. Identify the host that owns the runner. On the shared Azure runner host,
   check VM and guest-agent status if SSH is unavailable. Do not assume a
   running VM has a healthy runner.
2. On that host, check `uptime`, `df -h /`, `free -m`, and
   `systemctl list-units --all 'actions.runner.*'`. Inspect the exact service
   with `systemctl status UNIT` and `journalctl -u UNIT --since '1 hour ago'`.
   Check the kernel log for out-of-memory kills and `/proc/pressure/memory`
   and `/proc/pressure/io` for sustained contention. An active service with
   full swap and high I/O pressure can still lose its GitHub connection.
   Keep job logs and runner credentials out of issue comments.
3. Restart only the confirmed offline or failed service once the underlying
   problem is addressed. Do not restart a host or a busy runner to clear a
   queue. A failed Android build can leave Gradle or Kotlin processes behind.
   Before stopping one, confirm its GitHub job is terminal and match the PID's
   start time, working directory, and service cgroup to that job. Recheck its
   identity before escalating beyond graceful termination. If the host
   cannot be reached, escalate to its owner instead of weakening release
   checks.
4. Confirm GitHub reports the runner online with the expected labels and a
   queued job starts. Retry only failed jobs whose failure was caused by the
   disconnect; an existing queued job does not need a duplicate run.

## Verify the release

Compare the oldest queued release job with its normal wait time and check
whether an eligible runner can accept it. If not, record the run URL, required
labels, runner status, and host diagnostics in the runner issue.

After the queue clears, verify each workflow against the intended release
commit. A successful deploy webhook is not proof that the revision is live.
Check the hosting deployment record and smoke-test the service; for Mobile,
record the version code uploaded to the production track.
