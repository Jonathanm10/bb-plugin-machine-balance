New threads go to the machine with the most free CPU and memory, the same rule
T3 Code uses to balance threads across machines.

## What you get

- Every new thread starts on the best machine for its project. The composer
  opens on bb's usual machine, then moves to the chosen one. A machine you
  pick by hand stays picked until you send the thread.
- A **Machines** section in this plugin's settings with each machine's live
  load, its score, the machine chosen right now, and a preference: Prefer,
  Normal, Less often, or Manual only.
- A `bb balance` command, so agents can spawn child threads on the least-busy
  machine with `bb thread spawn --machine "$(bb balance pick --project "$BB_PROJECT_ID")"`.

## How it works

Each connected machine samples its own CPU (two readings 200 ms apart) and
available memory, cached for five seconds. A machine scores preference weight ×
cores × idle CPU × free memory. It is skipped when it is offline, lacks a
source for the project, is set to Manual only, does not answer within three
seconds, has CPU at 95% or more, or has 5% or less memory free. When no
machine qualifies, the composer stays on bb's usual machine and a notice
names the reasons.

Preferences are stored in this plugin's storage on the bb server. Nothing
leaves your machines.
