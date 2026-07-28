import type { ProgrammedSession } from "./sessionlog.js";
import type { TrainingSessionSummary } from "./schema.js";
import { loadProgrammedSessions } from "./sessionlog.js";
import { getRecentSessions } from "./hevy.js";

/**
 * Diff what the coach PRESCRIBED (from the programmed-sessions log) against what
 * the athlete PERFORMED (from Hevy). This is the feedback loop that makes the
 * programming learn: where did they go heavier / lighter / fade / skip, so
 * recurring adjustments can be folded back into the priors.
 */

const KG_TO_LB = 2.2046226218;
const lb = (kg: number | null): number | null => (kg == null ? null : Math.round(kg * KG_TO_LB));

/** Dual-unit weight label so the recap reads correctly whichever unit the
 * athlete thinks in, e.g. "205lb/93kg" or "bw" for bodyweight. */
const weightLabel = (kg: number | null): string =>
  kg == null ? "bw" : `${lb(kg)}lb/${Math.round(kg)}kg`;

export type ExerciseVerdict = "held" | "heavier" | "lighter" | "faded" | "skipped" | "extra";

export interface ExerciseDiff {
  name: string;
  verdict: ExerciseVerdict;
  programmed: string; // e.g. "8-10 × 205lb/93kg ×3"  (target)
  performed: string; // e.g. "8,8,7 × 205lb/93kg"  (actual, reps at top weight)
  note: string;
}

export interface SessionDiff {
  title: string;
  programmedAt: string;
  performedDate: string | null;
  matched: boolean; // did we find a performed workout with the same title?
  exercises: ExerciseDiff[];
}

/** Pick the performed workout that matches a programmed session: exact title,
 * performed ON/AFTER the commit date (titles recur — e.g. "Lower · Deload"
 * every ~8th session — so an OLDER same-title workout must never read as this
 * prescription being performed), earliest such match. Falls back to the single
 * most recent workout, unmatched, when no title match qualifies. */
export function matchPerformed(
  programmed: ProgrammedSession,
  performed: TrainingSessionSummary[],
): { workout: TrainingSessionSummary | null; matched: boolean } {
  const byTitle = performed
    .filter((w) => w.title === programmed.title && w.date.slice(0, 10) >= programmed.committed_at)
    .sort((a, b) => a.date.localeCompare(b.date));
  if (byTitle.length) return { workout: byTitle[0], matched: true };
  const mostRecent = [...performed].sort((a, b) => b.date.localeCompare(a.date))[0] ?? null;
  return { workout: mostRecent, matched: false };
}

/** Programmed target as "reps × weight ×sets", collapsing identical working sets. */
function programmedLabel(sets: ProgrammedSession["exercises"][number]["sets"]): {
  topKg: number | null;
  label: string;
} {
  const working = sets.filter((s) => s.type !== "warmup");
  const use = working.length ? working : sets;
  const topKg = use.reduce<number | null>(
    (m, s) => (s.weight_kg != null && (m == null || s.weight_kg > m) ? s.weight_kg : m),
    null,
  );
  const top = use.filter((s) => s.weight_kg === topKg);
  const reps = (s: (typeof use)[number]) =>
    s.rep_range ? `${s.rep_range.start}-${s.rep_range.end}` : s.reps != null ? `${s.reps}` : "—";
  const repLabel = top.length ? reps(top[0]) : reps(use[0]);
  return { topKg, label: `${repLabel} × ${weightLabel(topKg)}${top.length > 1 ? ` ×${top.length}` : ""}` };
}

/** Performed actual: the reps hit at the top weight, e.g. "8,8,7 × 205lb/93kg". */
function performedLabel(sets: TrainingSessionSummary["exercises"][number]["sets"]): {
  topKg: number | null;
  topReps: number[];
  label: string;
} {
  const topKg = sets.reduce<number | null>(
    (m, s) => (s.weight_kg != null && (m == null || s.weight_kg > m) ? s.weight_kg : m),
    null,
  );
  const atTop = sets.filter((s) => s.weight_kg === topKg);
  const topReps = atTop.map((s) => s.reps ?? 0);
  const repsPart = topReps.length ? topReps.join(",") : "—";
  return { topKg, topReps, label: `${repsPart} × ${weightLabel(topKg)}` };
}

export function diffSession(
  programmed: ProgrammedSession,
  performed: TrainingSessionSummary | null,
): ExerciseDiff[] {
  const perfById = new Map(
    (performed?.exercises ?? []).map((e) => [e.exercise_template_id, e]),
  );
  const seen = new Set<string>();
  const diffs: ExerciseDiff[] = [];

  for (const pe of programmed.exercises) {
    const prog = programmedLabel(pe.sets);
    const perf = perfById.get(pe.exercise_template_id);
    if (perf) seen.add(pe.exercise_template_id);

    if (!perf) {
      diffs.push({ name: pe.name, verdict: "skipped", programmed: prog.label, performed: "—", note: "not logged" });
      continue;
    }
    const act = performedLabel(perf.sets);

    let verdict: ExerciseVerdict = "held";
    let note = "";
    if (prog.topKg != null && act.topKg != null) {
      const deltaKg = act.topKg - prog.topKg;
      if (deltaKg > 1) {
        verdict = "heavier";
        note = `+${lb(deltaKg)} lb / +${Math.round(deltaKg)} kg`;
      } else if (deltaKg < -1) {
        verdict = "lighter";
        note = `${lb(deltaKg)} lb / ${Math.round(deltaKg)} kg`;
      } else {
        // Weight held — check whether reps fell off the target.
        const targetMin = pe.sets
          .filter((s) => s.type !== "warmup")
          .map((s) => (s.rep_range ? s.rep_range.start : s.reps ?? 0))
          .reduce((m, r) => Math.min(m, r), Infinity);
        const minHit = act.topReps.length ? Math.min(...act.topReps) : 0;
        if (Number.isFinite(targetMin) && minHit > 0 && minHit < targetMin) {
          verdict = "faded";
          note = `reps ${minHit}<${targetMin} target`;
        }
      }
    }
    diffs.push({ name: pe.name, verdict, programmed: prog.label, performed: act.label, note });
  }

  // Anything performed that wasn't programmed = off-plan addition.
  for (const pe of performed?.exercises ?? []) {
    if (seen.has(pe.exercise_template_id)) continue;
    const act = performedLabel(pe.sets);
    diffs.push({ name: pe.name, verdict: "extra", programmed: "—", performed: act.label, note: "off-plan" });
  }
  return diffs;
}

export function buildSessionDiff(
  programmed: ProgrammedSession,
  performed: TrainingSessionSummary[],
): SessionDiff {
  const { workout, matched } = matchPerformed(programmed, performed);
  return {
    title: programmed.title,
    programmedAt: programmed.committed_at,
    performedDate: workout?.date?.slice(0, 10) ?? null,
    matched,
    exercises: diffSession(programmed, workout),
  };
}

export interface Recap {
  status: "ok" | "no_programmed_sessions" | "not_performed_yet";
  note: string;
  diff?: SessionDiff;
}

/** The whole recap in one call: last prescribed session vs. what Hevy logged.
 * Degrades gracefully — a missing log or an unperformed session is a normal
 * state, not an error. */
export async function buildRecap(): Promise<Recap> {
  const programmed = loadProgrammedSessions();
  const last = programmed[programmed.length - 1];
  if (!last) {
    return {
      status: "no_programmed_sessions",
      note: "Nothing has been programmed through this coach yet — no recap to give. Program the first session.",
    };
  }
  const performed = await getRecentSessions(10);
  const diff = buildSessionDiff(last, performed);
  if (!diff.matched && (diff.performedDate == null || diff.performedDate < last.committed_at)) {
    return {
      status: "not_performed_yet",
      note: `The last prescribed session ("${last.title}", committed ${last.committed_at}) doesn't appear in Hevy yet — it likely hasn't been performed. No adjustments to learn from.`,
      diff,
    };
  }
  return {
    status: "ok",
    note: diff.matched
      ? "Diff of the last prescribed session vs. what was actually logged. Fold recurring adjustments into the priors."
      : "No exact title match in Hevy — diffed against the most recent logged workout as a best effort.",
    diff,
  };
}
