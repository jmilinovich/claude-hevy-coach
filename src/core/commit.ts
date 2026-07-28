// The write path. The coach (an LLM client) programs the session and hands the
// raw workout here; we VALIDATE it (untrusted input), then on dry_run=false
// write the Hevy routine and the local prescription log. dry_run=true is the
// mandatory preview: it runs the full validation (catalog + schema) and returns
// the card, writing nothing.
import {
  getExerciseTemplates,
  getRecentSessions,
  findRoutineByPrefix,
  createRoutine,
  updateRoutine,
} from "./hevy.js";
import { parseEmittedWorkout, type GeneratedWorkout, type RoutinePayload } from "./schema.js";
import { computeMesocycle } from "./mesocycle.js";
import { loadSeed } from "./state.js";
import { toProgrammedSession, appendProgrammedSession } from "./sessionlog.js";

/** Stable marker that identifies THE coach routine in Hevy. The title the
 * athlete taps is `${PREFIX} ${descriptive session title}` — the descriptive
 * part changes each session, but the prefix stays constant so we find +
 * overwrite the same routine in place rather than piling up stale ones. */
export const COACH_ROUTINE_PREFIX = process.env.COACH_ROUTINE_PREFIX ?? "🤖";

/** Compose the full Hevy routine title from the coach's descriptive session
 * title. Defensive: strip a leading prefix (the configured one OR the default
 * 🤖) and "Next Workout" the model may still emit, so we never double-prefix. */
export function coachRoutineTitle(sessionTitle: string): string {
  const escaped = COACH_ROUTINE_PREFIX.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const clean = sessionTitle
    .replace(new RegExp(`^${escaped}\\s*`), "")
    .replace(/^🤖\s*/, "")
    .replace(/^Next Workout\s*[—\-·:]?\s*/i, "")
    .trim();
  return `${COACH_ROUTINE_PREFIX} ${clean}`;
}

export interface CommitResult {
  committed: boolean;
  dryRun: boolean;
  routineTitle: string;
  routineId?: string;
  workout: GeneratedWorkout;
  mesocycle: { block_number: number; phase: string; deload: boolean; deloadReason: string; slot: string; day: number; goal: string };
  /** Set when the Hevy write succeeded but the local prescription log did not. */
  warning?: string;
}

/** Validate a coach-supplied workout and (dry_run=false) write it. */
export async function commitWorkout(opts: {
  workout: unknown;
  guidance?: string;
  dryRun: boolean;
}): Promise<CommitResult> {
  // 60 sessions of history so a full 90-day block's session count stays exact
  // even at high training frequency (30 would silently cap the deload cadence).
  const [history, templates] = await Promise.all([getRecentSessions(60), getExerciseTemplates()]);
  const known = new Set(templates.map((t) => t.id));
  // Throws on a bad exercise_template_id or off-spec payload → nothing is written.
  const workout = parseEmittedWorkout(opts.workout, known);
  const templateNames = Object.fromEntries(templates.map((t) => [t.id, t.title]));

  const mesocycle = computeMesocycle(history, templates, loadSeed());
  const routineTitle = coachRoutineTitle(workout.title);
  const mesoOut = {
    block_number: mesocycle.seed.block_number,
    phase: mesocycle.phase,
    deload: mesocycle.deload,
    deloadReason: mesocycle.deloadReason,
    slot: mesocycle.nextSlot,
    day: mesocycle.daysIntoBlock,
    goal: mesocycle.seed.block_goal,
  };

  if (opts.dryRun) {
    return { committed: false, dryRun: true, routineTitle, workout, mesocycle: mesoOut };
  }

  const payload: RoutinePayload = { title: routineTitle, notes: workout.notes ?? null, exercises: workout.exercises };
  const existing = await findRoutineByPrefix(COACH_ROUTINE_PREFIX);
  const routine = existing ? await updateRoutine(existing.id, payload) : await createRoutine(payload);

  // Log the prescription so the recap can diff it against what gets performed.
  // Best-effort: a logging failure must never sink a successful Hevy commit.
  let warning: string | undefined;
  try {
    appendProgrammedSession(
      toProgrammedSession({
        committedAt: new Date().toISOString().slice(0, 10),
        title: routineTitle,
        guidance: opts.guidance,
        mesocycle,
        workout,
        templateNames,
      }),
    );
  } catch (e) {
    warning =
      `The Hevy routine WROTE successfully, but appending to state/programmed-sessions.jsonl failed ` +
      `(${e instanceof Error ? e.message : String(e)}) — the next recap won't see this prescription.`;
  }

  return { committed: true, dryRun: false, routineTitle, routineId: routine.id, workout, mesocycle: mesoOut, warning };
}
