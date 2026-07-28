import { appendFileSync, readFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { GeneratedWorkout } from "./schema.js";
import type { MesocycleContext } from "./mesocycle.js";
import { STATE_DIR } from "./state.js";

/**
 * Append-only log of what the coach PROGRAMMED, captured at commit time.
 *
 * Hevy is the record of what the athlete PERFORMED, but it does not keep what
 * was PRESCRIBED — the single 🤖 routine is overwritten every session, so the
 * target is lost the moment the workout is completed. We persist it here (one
 * JSON per line) so the recap can diff programmed-vs-actual after the fact.
 * Deliberately a flat JSONL file, not a database — at ~3-4 sessions/week this
 * stays trivial to read for years.
 */

const LOG_PATH = join(STATE_DIR, "programmed-sessions.jsonl");

/** One programmed session, in the same kg-native shape Hevy hands back performed
 * sets, so the diff lines up field-for-field. */
export interface ProgrammedSession {
  /** ISO date (YYYY-MM-DD) the session was committed. */
  committed_at: string;
  /** The Hevy routine title — the join key to the performed workout. */
  title: string;
  guidance: string | null;
  block: { number: number; phase: string; slot: string };
  exercises: {
    exercise_template_id: string;
    name: string;
    sets: { type: string; weight_kg: number | null; reps: number | null; rep_range: { start: number; end: number } | null }[];
  }[];
}

/** Append one programmed session to the log. Best-effort: a logging failure must
 * never break a successful Hevy commit, so callers wrap this defensively. */
export function appendProgrammedSession(entry: ProgrammedSession): void {
  mkdirSync(STATE_DIR, { recursive: true });
  appendFileSync(LOG_PATH, JSON.stringify(entry) + "\n", "utf8");
}

/** Build a ProgrammedSession from the pieces the coach already has in hand. */
export function toProgrammedSession(opts: {
  committedAt: string;
  title: string;
  guidance?: string;
  mesocycle: MesocycleContext;
  workout: GeneratedWorkout;
  templateNames: Record<string, string>;
}): ProgrammedSession {
  return {
    committed_at: opts.committedAt,
    title: opts.title,
    guidance: opts.guidance ?? null,
    block: {
      number: opts.mesocycle.seed.block_number,
      phase: opts.mesocycle.phase,
      slot: opts.mesocycle.nextSlot,
    },
    exercises: opts.workout.exercises.map((e) => ({
      exercise_template_id: e.exercise_template_id,
      name: opts.templateNames[e.exercise_template_id] ?? e.exercise_template_id,
      sets: e.sets.map((s) => ({
        type: s.type,
        weight_kg: s.weight_kg ?? null,
        reps: s.reps ?? null,
        rep_range: s.rep_range ?? null,
      })),
    })),
  };
}

/** Load every logged programmed session, oldest first. Skips malformed lines. */
export function loadProgrammedSessions(): ProgrammedSession[] {
  if (!existsSync(LOG_PATH)) return [];
  return readFileSync(LOG_PATH, "utf8")
    .split("\n")
    .filter((l) => l.trim())
    .flatMap((l) => {
      try {
        return [JSON.parse(l) as ProgrammedSession];
      } catch {
        return [];
      }
    });
}
