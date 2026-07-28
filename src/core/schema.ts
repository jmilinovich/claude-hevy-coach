import { z } from "zod";

/**
 * Zod schemas for Hevy ROUTINE writes. The contract below was verified live
 * against api.hevyapp.com (2026-06-17), which corrected several assumptions
 * the OpenAPI spec / third-party servers had led us to:
 *   - bodies are wrapped in { routine: ... }  (done in hevy.ts)
 *   - superset_id must be null, never 0 (0 groups everything into one phantom
 *     superset). VERIFIED REAL — kept.
 *   - rpe is NOT a routine field. A routine is a *plan*; RPE is recorded while
 *     logging a workout. Sending rpe returns JSON 400
 *     ("routine.exercises[0].sets[0].rpe" is not allowed). REMOVED.
 *   - folder_id is accepted on POST (create) but REJECTED on PUT (update), so
 *     it lives on the create call (see hevy.ts), not in this shared payload.
 *   - '@' in notes is FINE (round-trips intact) — the "silent 400 on @" claim
 *     was folklore. No notes sanitization.
 *   - set.type enum is fixed; rep_range/distance/duration/custom_metric all ok.
 * This validation is the last line of defense before a write: off-spec output
 * fails loudly here with a clear message instead of as an opaque Hevy 400.
 */

export const SetType = z.enum(["normal", "warmup", "dropset", "failure"]);

export const RoutineSet = z.object({
  type: SetType,
  weight_kg: z.number().nullable().default(null),
  reps: z.number().int().nullable().default(null),
  distance_meters: z.number().nullable().default(null),
  duration_seconds: z.number().int().nullable().default(null),
  custom_metric: z.number().nullable().default(null),
  rep_range: z
    .object({ start: z.number().int(), end: z.number().int() })
    .nullable()
    .default(null),
});

export const RoutineExercise = z.object({
  exercise_template_id: z.string().min(1),
  // CRITICAL: coerce 0/undefined -> null. Passing 0 silently groups everything
  // into one phantom superset.
  superset_id: z
    .number()
    .int()
    .nullable()
    .default(null)
    .transform((v) => (v === 0 ? null : v)),
  rest_seconds: z.number().int().nullable().default(null),
  notes: z.string().nullable().default(null),
  sets: z.array(RoutineSet).min(1),
});

/** Shared write payload for BOTH create and update. Deliberately omits
 * folder_id: PUT rejects it outright, and POST only needs it to place a new
 * routine in a folder — so createRoutine() takes folder placement separately. */
export const RoutinePayload = z.object({
  title: z.string().min(1),
  notes: z.string().nullable().default(null),
  exercises: z.array(RoutineExercise).min(1),
});

export type RoutinePayload = z.infer<typeof RoutinePayload>;
export type RoutineExercise = z.infer<typeof RoutineExercise>;

/** The structured workout the coach (an LLM) produces — identical to the write
 * payload once units are normalized to kg. */
export const GeneratedWorkout = RoutinePayload;
export type GeneratedWorkout = z.infer<typeof GeneratedWorkout>;

/**
 * Turn a raw commit_workout payload into the validated kg-native
 * GeneratedWorkout. Each set may carry its load as `weight_lb` OR `weight_kg`
 * (whichever the athlete thinks in) — an explicit weight_kg wins, weight_lb is
 * converted at the exact ratio. Then Zod-parse (which enforces the quirks +
 * coerces superset_id 0 → null) and reject any exercise_template_id not present
 * in the given catalog. This IS the last line of defense before a write, so it
 * throws loudly and writes nothing on any violation. Mutates a shallow copy of
 * set weights; safe on the tool input object.
 */
export function parseEmittedWorkout(input: unknown, knownIds: Set<string>): GeneratedWorkout {
  const LB_TO_KG = 0.45359237;
  const obj = input as {
    exercises?: { sets?: { weight_lb?: number | null; weight_kg?: number | null }[] }[];
  };
  for (const ex of obj.exercises ?? []) {
    for (const set of ex.sets ?? []) {
      if (set.weight_kg == null && set.weight_lb != null) {
        set.weight_kg = Math.round(set.weight_lb * LB_TO_KG * 100) / 100;
      }
      delete set.weight_lb;
    }
  }
  const validated = GeneratedWorkout.parse(obj);
  const bad = validated.exercises.filter((e) => !knownIds.has(e.exercise_template_id));
  if (bad.length) {
    throw new Error(
      `Unknown exercise_template_id(s) not in the catalog: ${bad.map((b) => b.exercise_template_id).join(", ")}`,
    );
  }
  return validated;
}

/**
 * Clean a validated payload into the exact JSON Hevy's writer accepts.
 * VERIFIED LIVE (2026-06-17, JSON 400): rep_range is OBJECT-typed and Hevy
 * rejects a null value — `"...sets[0].rep_range" must be of type object`. Our
 * schema defaults rep_range to null for rep-based sets, so we must OMIT the key
 * entirely when there's no range. We also enforce one rep spec per set: when a
 * rep_range IS given, drop the scalar `reps` so the two can't conflict.
 */
export function serializeRoutineForWrite(p: RoutinePayload): Record<string, unknown> {
  return {
    ...p,
    exercises: p.exercises.map((e) => ({
      ...e,
      sets: e.sets.map((s) => {
        const out: Record<string, unknown> = { ...s };
        if (s.rep_range == null) delete out.rep_range;
        else out.reps = null;
        return out;
      }),
    })),
  };
}

/** kg → lb for READ/display paths only. Rounds to 0.1 lb — NEVER use on the write
 * path (writes keep their own precise lb→kg conversion in parseEmittedWorkout). */
export const KG_TO_LB = 2.2046226218;
export function kgToLb(kg: number | null | undefined): number | null {
  return kg == null ? null : Math.round(kg * KG_TO_LB * 10) / 10;
}

/** Condensed view of a past workout, used as programming context for the coach.
 * Emits BOTH weight_kg (raw from Hevy) and weight_lb (display) so the coach
 * never has to hand-convert reads, whichever unit the athlete thinks in. */
export interface TrainingSessionSummary {
  date: string;
  title: string;
  exercises: {
    name: string;
    exercise_template_id: string;
    sets: { weight_kg: number | null; weight_lb: number | null; reps: number | null; rpe: number | null }[];
  }[];
}

export interface ExerciseTemplateLite {
  id: string;
  title: string;
  primary_muscle_group?: string;
  equipment?: string;
}
