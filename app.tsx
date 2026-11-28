// Machine Balance frontend: a command that opens a new thread on the
// least-busy machine, and a settings section with each machine's preference.
import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import {
  definePluginApp,
  useBbNavigate,
  useComposers,
  useRealtime,
  useRpc,
} from "@get-bb/plugin-sdk/app";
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

const NEW_THREAD_EVENT = "machine-balance:new-thread";
const CHANGED: typeof PREFERENCES_CHANGED = "preferences-changed";
const REFRESH_MS = 5_000;

type NewThreadDetail = { projectId: string | null };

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

/**
 * Commands run outside React, so the command dispatches a window event and this
 * always-mounted overlay owns the RPC call and the navigation.
 */
function NewThreadLauncher() {
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useBbNavigate();
  const running = useRef(false);
  // The route has no project on the root compose screen; its composer does.
  const composers = useComposers();
  const composersRef = useRef(composers);
  composersRef.current = composers;

  useEffect(() => {
    const onRequest = async (event: Event) => {
      if (running.current) return;
      running.current = true;
      const routeProjectId = (event as CustomEvent<NewThreadDetail>).detail.projectId;
      const newThreadScope = composersRef.current
        .map((composer) => composer.scope)
        .find((scope) => scope.kind === "new-thread");
      const projectId = routeProjectId ?? newThreadScope?.projectId ?? null;
      const compose = (hostId?: string) =>
        navigate.toCompose({ projectId: projectId ?? undefined, hostId, focusPrompt: true });
      try {
        const result = await rpc.call("evaluate", { projectId });
        if (result.chosenHostId === null) {
          toast("No machine qualifies for balancing", {
            description: `${skipSummary(result)}. Choose a machine yourself.`,
          });
          compose();
        } else {
          compose(result.chosenHostId);
        }
      } catch (error) {
        toast.error(`Machine Balance could not check machines: ${errorMessage(error)}`);
        compose();
      } finally {
        running.current = false;
      }
    };
    window.addEventListener(NEW_THREAD_EVENT, onRequest);
    return () => window.removeEventListener(NEW_THREAD_EVENT, onRequest);
  }, [rpc, navigate]);

  return null;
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
  app.slots.experimental_appOverlay({ id: "new-thread-launcher", component: NewThreadLauncher });
  app.slots.settingsSection({
    id: "machines",
    title: "Machines",
    description:
      "New threads start on the machine with the most free CPU and memory, weighted by each machine's preference.",
    component: BalanceSettings,
  });
  app.commands.register({
    id: "new-thread",
    title: "Machine Balance: new thread on least-busy machine",
    // Mod+Shift+N is bb Desktop's window.new (and Chrome's incognito window).
    defaultShortcut: { key: "b", mod: true, shift: true },
    run: ({ projectId }) => {
      window.dispatchEvent(
        new CustomEvent<NewThreadDetail>(NEW_THREAD_EVENT, { detail: { projectId } }),
      );
    },
  });
});
