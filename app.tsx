// Machine Balance frontend: puts each new-thread draft on the least-busy
// machine, and a settings section with each machine's preference.
import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { definePluginApp, useComposers, useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import {
  HAND_PICK,
  environmentChanged,
  isHandPicked,
  machineOf,
  parseAutoPick,
  placement,
  type AutoPick,
} from "@/lib/auto-pick";
import {
  PREFERENCES,
  PREFERENCE_LABEL,
  SKIP_LABEL,
  type Evaluation,
  type Preference,
  type RankResult,
} from "@/lib/balance";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { cn } from "@/lib/utils";
import type { PREFERENCES_CHANGED, rpcContract } from "./server";

const CHANGED: typeof PREFERENCES_CHANGED = "preferences-changed";
const REFRESH_MS = 5_000;
const SETTLE_MS = 300;

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));
const percent = (value: number) => `${Math.round(value * 100)}%`;

function skipSummary({ evaluations }: RankResult): string {
  if (evaluations.length === 0) return "No machines are enrolled.";
  return evaluations
    .map((evaluation) =>
      evaluation.kind === "skipped" ? `${evaluation.name}: ${SKIP_LABEL[evaluation.reason]}` : null,
    )
    .filter((line) => line !== null)
    .join(" · ");
}

// bb's root composer keeps one draft key across projects, so the record is per
// draft and project.
const autoPickKey = (composerKey: string, projectId: string) =>
  `machine-balance:auto-pick:${composerKey}:${projectId}`;
const readAutoPick = (key: string) => parseAutoPick(localStorage.getItem(key));
function clearAutoPicks(composerKey: string) {
  const prefix = autoPickKey(composerKey, "");
  for (const key of Object.keys(localStorage)) if (key.startsWith(prefix)) localStorage.removeItem(key);
}
const writeAutoPick = (key: string, record: AutoPick) => localStorage.setItem(key, JSON.stringify(record));

/**
 * Puts a new-thread draft on the machine `bb balance pick` returns, once per
 * draft. A machine the user picked by hand stays picked until the draft is sent.
 */
function AutoBalanceComposer({ composerKey, projectId }: { composerKey: string; projectId: string }) {
  const rpc = useRpc<typeof rpcContract>();
  const composer = useComposers().find((candidate) => candidate.key === composerKey);
  const latest = useRef(composer);
  latest.current = composer;
  const environment =
    composer?.selection?.projectId === projectId ? composer.selection.environment : undefined;
  const machine = machineOf(environment);
  const storageKey = autoPickKey(composerKey, projectId);

  // One cycle per draft. `generation` drops a check whose draft is gone: sent,
  // switched to another project, or unmounted.
  const [cycle, setCycle] = useState(0);
  const generation = useRef(0);
  const phase = useRef<"settling" | "checking" | "done">("settling");

  useEffect(() => () => void generation.current++, []);

  useEffect(() => {
    if (composer === undefined) return;
    return composer.onSubmitted(() => {
      // The draft may have visited other projects; none of their records
      // belong to the next draft.
      clearAutoPicks(composerKey);
      generation.current++;
      phase.current = "settling";
      setCycle((value) => value + 1);
    });
  }, [composer?.key, composerKey]);

  // The composer reports provisional environments while it loads, and may
  // move from a fallback machine to a remembered one, so wait until its
  // machine has held still before reading it.
  useEffect(() => {
    if (machine === null || phase.current !== "settling") return;
    const timer = window.setTimeout(() => {
      const initial = latest.current?.selection?.environment;
      const before = machineOf(initial);
      if (initial === undefined || before === null) return;
      if (isHandPicked(readAutoPick(storageKey), before)) {
        phase.current = "done";
        return;
      }
      phase.current = "checking";
      const ownGeneration = generation.current;
      const stale = () => generation.current !== ownGeneration;
      void rpc
        .call("evaluate", { projectId })
        .then(async (result) => {
          const current = latest.current;
          if (stale() || current === undefined) return;
          if (current.selection?.projectId !== projectId) {
            // The composer is between projects: try again once it settles.
            phase.current = "settling";
            setCycle((value) => value + 1);
            return;
          }
          phase.current = "done";
          const now = current.selection.environment;
          // A picker is open mid-choice (Reuse before a worktree is chosen):
          // leave it, and check again next time the draft opens.
          if (now === undefined) return;
          if (environmentChanged(initial, now)) {
            writeAutoPick(storageKey, HAND_PICK);
            return;
          }
          const next = placement(initial, result.chosenHostId);
          if (next.kind === "leave") {
            // Remember where the draft stays, so a later change reads as a hand pick.
            writeAutoPick(storageKey, { hostId: before });
            if (result.chosenHostId === null) {
              toast("No machine qualifies for balancing", { description: skipSummary(result) });
            }
            return;
          }
          if (next.environment === null) {
            writeAutoPick(storageKey, { hostId: next.hostId });
            return;
          }
          const settled = await current.setSelection({ environment: next.environment });
          if (stale()) return;
          if (settled.environment === undefined) {
            // bb has no usable environment for this draft on that machine.
            // Nothing else is selected yet, so putting it back undoes no pick.
            await current.setSelection({ environment: initial });
            writeAutoPick(storageKey, { hostId: before });
            console.warn(`[machine-balance] ${next.hostId} could not take this draft; kept ${before}`);
            return;
          }
          const landed = machineOf(settled.environment);
          // Anything other than the requested machine was picked while bb settled.
          writeAutoPick(storageKey, landed === next.hostId ? { hostId: next.hostId } : HAND_PICK);
        })
        .catch((error: unknown) => {
          if (stale()) return;
          phase.current = "done";
          toast.error(`Machine Balance could not check machines: ${errorMessage(error)}`);
        });
    }, SETTLE_MS);
    return () => window.clearTimeout(timer);
  }, [machine, cycle, rpc, storageKey, projectId]);

  return null;
}

function AutoBalance() {
  const composers = useComposers();
  return (
    <>
      {composers.map((composer) =>
        composer.scope.kind === "new-thread" && composer.scope.projectId !== null ? (
          <AutoBalanceComposer
            key={`${composer.key}:${composer.scope.projectId}`}
            composerKey={composer.key}
            projectId={composer.scope.projectId}
          />
        ) : null,
      )}
    </>
  );
}

function machineDetail(evaluation: Evaluation): string {
  const sample = evaluation.resources;
  if (sample === null) return "No reading";
  const parts = [`${sample.cpuCount} cores`];
  if (sample.cpuUtilization !== null) parts.push(`CPU ${percent(sample.cpuUtilization)} used`);
  if (sample.totalMemoryBytes > 0) {
    parts.push(`${percent(sample.availableMemoryBytes / sample.totalMemoryBytes)} memory free`);
  }
  return parts.join(" · ");
}

function MachineRow({
  evaluation,
  chosen,
  onPreference,
}: {
  evaluation: Evaluation;
  chosen: boolean;
  onPreference: (preference: Preference) => void;
}) {
  return (
    <li className="flex items-center gap-3 px-4 py-3">
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <span className="truncate text-sm font-medium text-foreground">{evaluation.name}</span>
          {chosen ? (
            <span className="shrink-0 rounded-full bg-primary/10 px-2 py-0.5 text-xs font-medium text-primary">
              Chosen now
            </span>
          ) : null}
        </div>
        <p className="truncate text-xs text-muted-foreground">
          {machineDetail(evaluation)}
          {" · "}
          <span className={cn(evaluation.kind === "skipped" && "text-foreground")}>
            {evaluation.kind === "eligible"
              ? `Score ${evaluation.score.toFixed(1)}`
              : `Skipped: ${SKIP_LABEL[evaluation.reason]}`}
          </span>
        </p>
      </div>
      <Select
        value={evaluation.preference}
        onValueChange={(value) => {
          const preference = PREFERENCES.find((candidate) => candidate === value);
          if (preference !== undefined) onPreference(preference);
        }}
      >
        <SelectTrigger className="w-36 shrink-0" aria-label={`${evaluation.name} preference`}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent align="end">
          {PREFERENCES.map((preference) => (
            <SelectItem key={preference} value={preference}>
              {PREFERENCE_LABEL[preference]}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </li>
  );
}

function BalanceSettings() {
  const rpc = useRpc<typeof rpcContract>();
  const [result, setResult] = useState<RankResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const latestRequest = useRef(0);

  // Only the newest request may apply, so a poll that started before a
  // preference change cannot restore the old preference and winner.
  const refresh = useCallback(() => {
    const request = ++latestRequest.current;
    return rpc.call("evaluate", { projectId: null }).then(
      (next) => {
        if (request !== latestRequest.current) return;
        setResult(next);
        setError(null);
      },
      (cause: unknown) => {
        if (request === latestRequest.current) setError(errorMessage(cause));
      },
    );
  }, [rpc]);

  // The next poll starts only after the current one settles, so a slow probe
  // is never superseded by the poll that follows it.
  useEffect(() => {
    let timer: number | undefined;
    let stopped = false;
    const poll = () => {
      void refresh().finally(() => {
        if (!stopped) timer = window.setTimeout(poll, REFRESH_MS);
      });
    };
    poll();
    return () => {
      stopped = true;
      window.clearTimeout(timer);
    };
  }, [refresh]);
  useRealtime(CHANGED, refresh);

  const setPreference = (hostId: string, preference: Preference) => {
    setResult((current) =>
      current === null
        ? current
        : {
            ...current,
            evaluations: current.evaluations.map((evaluation) =>
              evaluation.hostId === hostId ? { ...evaluation, preference } : evaluation,
            ),
          },
    );
    rpc.call("setPreference", { hostId, preference }).then(refresh, (cause: unknown) => {
      setError(errorMessage(cause));
      refresh();
    });
  };

  const chosen = result?.evaluations.find((evaluation) => evaluation.hostId === result.chosenHostId);
  return (
    <div className="flex flex-col gap-3">
      <p className="text-sm text-muted-foreground">
        {result === null
          ? "Checking machines…"
          : chosen === undefined
            ? "No machine qualifies right now; choose a machine yourself."
            : `A new thread would start on ${chosen.name}.`}{" "}
        In a project, machines without a source for it are skipped.
      </p>
      {error === null ? null : (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      {result === null || result.evaluations.length === 0 ? (
        <div
          role="status"
          className="rounded-lg border border-dashed border-border px-4 py-6 text-center text-sm text-muted-foreground"
        >
          {result === null ? "Loading…" : "No persistent machines are enrolled."}
        </div>
      ) : (
        <ul className="divide-y divide-border overflow-hidden rounded-lg border border-border bg-card">
          {result.evaluations.map((evaluation) => (
            <MachineRow
              key={evaluation.hostId}
              evaluation={evaluation}
              chosen={evaluation.hostId === result.chosenHostId}
              onPreference={(preference) => setPreference(evaluation.hostId, preference)}
            />
          ))}
        </ul>
      )}
    </div>
  );
}

export default definePluginApp((app) => {
  app.slots.experimental_appOverlay({ id: "auto-balance", component: AutoBalance });
  app.slots.settingsSection({
    id: "machines",
    title: "Machines",
    description:
      "New threads start on the machine with the most free CPU and memory, weighted by each machine's preference.",
    component: BalanceSettings,
  });
});
