import type { TrainingSessionSummary, ExerciseTemplateLite } from "./schema.js";
import { loadSeed, type BlockSeed } from "./state.js";

/**
 * Mesocycle awareness, derive-from-history style. Hevy can't store training
 * state, so we keep only a tiny SEED (block start + goal + number, in
 * state/block.json) and COMPUTE the rest — which split slot is due, and whether
 * this is a deload — from the athlete's own logged workouts at runtime.
 */

// --- Block geometry ----------------------------------------------------------
/** A malformed override (empty, non-numeric) falls back to the default rather
 * than poisoning the cadence with NaN. */
function intFromEnv(name: string, fallback: number, min: number): number {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n >= min ? Math.floor(n) : fallback;
}
/** Every Nth completed session backs off to a deload. */
const DELOAD_EVERY = intFromEnv("COACH_DELOAD_EVERY", 8, 2);
/** Block length in days before a review/re-anchor is flagged. */
const BLOCK_DAYS = intFromEnv("COACH_BLOCK_DAYS", 90, 7);

export type Phase = "build" | "deload";
export type Slot = "upper" | "lower";

export interface MesocycleContext {
  seed: BlockSeed;
  /** Completed sessions logged since block_start. */
  sessionsDone: number;
  /** Days elapsed since block_start (computed against `today`). */
  daysIntoBlock: number;
  phase: Phase;
  /** Convenience mirror of phase === 'deload'. */
  deload: boolean;
  /** WHY this session is (or isn't) a deload — surfaced so a cadence deload that
   * lands on a great-feeling day reads as a reconcilable tension, not an
   * arbitrary "deload" with no rationale. */
  deloadReason: string;
  /** The split slot due next (least-recently-trained) — ADVISORY: if the
   * athlete's profile defines a different split, the profile wins. */
  nextSlot: Slot;
  /** True once the block has run its course (>= BLOCK_DAYS) → review + re-anchor. */
  blockComplete: boolean;
  /** A ready-to-inject prompt fragment describing where we are + what to do. */
  prompt: string;
}

// --- Upper/Lower classification ----------------------------------------------

const MUSCLE_TO_SLOT: Record<string, Slot> = {
  // Upper
  chest: "upper", shoulders: "upper", triceps: "upper", front_delts: "upper",
  rear_delts: "upper", lats: "upper", upper_back: "upper", biceps: "upper",
  forearms: "upper", traps: "upper", neck: "upper",
  // Lower
  quadriceps: "lower", hamstrings: "lower", glutes: "lower", calves: "lower",
  abductors: "lower", adductors: "lower", lower_back: "lower",
};

/** Best-effort: tally a session's exercises and return its dominant slot, or
 * null if it doesn't read as an upper or lower day. */
function classifySession(
  session: TrainingSessionSummary,
  muscleById: Map<string, string>,
): Slot | null {
  const tally: Record<Slot, number> = { upper: 0, lower: 0 };
  for (const ex of session.exercises) {
    const muscle = muscleById.get(ex.exercise_template_id);
    const slot = muscle ? MUSCLE_TO_SLOT[muscle] : undefined;
    if (slot) tally[slot] += 1;
  }
  if (tally.upper === 0 && tally.lower === 0) return null;
  return tally.upper >= tally.lower ? "upper" : "lower";
}

/** Next slot = the one trained least recently (scanning newest-first). Defaults
 * to upper if nothing readable. */
function nextSlotFromHistory(
  history: TrainingSessionSummary[],
  templates: ExerciseTemplateLite[],
): Slot {
  const muscleById = new Map(templates.map((t) => [t.id, t.primary_muscle_group ?? ""]));
  for (const s of history) {
    const slot = classifySession(s, muscleById);
    if (slot) return slot === "upper" ? "lower" : "upper"; // alternate off the most recent
  }
  return "upper";
}

// --- Derivation --------------------------------------------------------------

function daysBetween(startISO: string, todayISO: string): number {
  const ms = Date.parse(todayISO) - Date.parse(`${startISO}T00:00:00Z`);
  return Number.isFinite(ms) ? Math.max(0, Math.floor(ms / 86_400_000)) : 0;
}

export function computeMesocycle(
  history: TrainingSessionSummary[],
  templates: ExerciseTemplateLite[],
  seed: BlockSeed = loadSeed(),
  today: string = new Date().toISOString().slice(0, 10),
): MesocycleContext {
  const sessionsDone = history.filter((s) => s.date >= seed.block_start).length;
  const daysIntoBlock = daysBetween(seed.block_start, today);

  // The session we're about to program is the (sessionsDone+1)-th of the block.
  const upcomingIndex = sessionsDone + 1;
  const phase: Phase = upcomingIndex % DELOAD_EVERY === 0 ? "deload" : "build";
  const deload = phase === "deload";
  const deloadReason = deload
    ? `scheduled cadence: session ${upcomingIndex} of the block (DELOAD_EVERY=${DELOAD_EVERY}). ` +
      `This is CALENDAR-driven, not readiness-driven — if the athlete feels great today, weigh the override.`
    : `not a deload: session ${upcomingIndex} of the block, next scheduled deload at session ` +
      `${Math.ceil(upcomingIndex / DELOAD_EVERY) * DELOAD_EVERY} (DELOAD_EVERY=${DELOAD_EVERY}).`;

  const nextSlot = nextSlotFromHistory(history, templates);
  const blockComplete = daysIntoBlock >= BLOCK_DAYS;

  // When EVERY fetched workout falls inside the block, older in-block sessions
  // may exist beyond the fetch window — the count is a floor, not exact.
  const countSaturated = history.length > 0 && sessionsDone === history.length;

  const prompt = buildPrompt({ seed, sessionsDone, daysIntoBlock, phase, deloadReason, nextSlot, blockComplete, countSaturated });

  return { seed, sessionsDone, daysIntoBlock, phase, deload, deloadReason, nextSlot, blockComplete, prompt };
}

function buildPrompt(ctx: {
  seed: BlockSeed;
  sessionsDone: number;
  daysIntoBlock: number;
  phase: Phase;
  deloadReason: string;
  nextSlot: Slot;
  blockComplete: boolean;
  countSaturated: boolean;
}): string {
  const lines = [
    "MESOCYCLE CONTEXT:",
    `- Block #${ctx.seed.block_number}, goal: "${ctx.seed.block_goal}".`,
    `- Day ${ctx.daysIntoBlock} of the block, ${ctx.sessionsDone} session(s) logged so far${ctx.countSaturated ? " (a floor — the fetch window may not reach the block start, so the true count could be higher)" : ""}.`,
    `- Least-recently-trained slot: ${ctx.nextSlot.toUpperCase()} (advisory — assumes an upper/lower split; if the athlete's profile defines a different split, follow the profile and use recent history to pick the day).`,
  ];

  if (ctx.phase === "deload") {
    lines.push(
      `- DELOAD session {deload:true, reason: ${ctx.deloadReason}} — back OFF. Cut working sets ~40-50%, keep loads but stop well shy of failure (~3-4 RIR). Bank recovery. NOTE: this deload is schedule-driven; if the athlete reports feeling great, surface that tension and let them decide whether to override.`,
    );
  } else {
    lines.push(
      "- BUILD session: apply progressive overload per the athlete's profile. Lead with a primary compound, take the top set(s) to the profile's target effort, and progress load or reps vs. recent history where the last session earned it.",
    );
  }

  if (ctx.blockComplete) {
    lines.push(
      `- BLOCK COMPLETE (${ctx.daysIntoBlock} days ≥ ${BLOCK_DAYS}): time to review. Program a sensible session now, THEN propose the next block's intent to the athlete in one line (read their recent emphasis + profile) and, on their confirm, call set_block (block_number+1, block_start=today, block_goal). Everything recomputes from there.`,
    );
  }

  return lines.join("\n");
}
