import {
  RoutinePayload,
  serializeRoutineForWrite,
  kgToLb,
  type TrainingSessionSummary,
  type ExerciseTemplateLite,
} from "./schema.js";

const BASE = process.env.HEVY_API_BASE_URL ?? "https://api.hevyapp.com";

export class HevyError extends Error {
  constructor(message: string, readonly status?: number, readonly looksLikeQuirk = false) {
    super(message);
    this.name = "HevyError";
  }
}

function headers(): Record<string, string> {
  const key = process.env.HEVY_API_KEY;
  if (!key) {
    throw new HevyError(
      "HEVY_API_KEY is not set. Copy .env.example to .env and paste your key from https://hevy.com/settings?developer (requires Hevy Pro).",
    );
  }
  return { "api-key": key, "Content-Type": "application/json" };
}

/** Single fetch with backoff on 429/5xx and clear error surfacing.
 *
 * Verified live (2026-06-17): Hevy uses content-type to distinguish error
 * classes. VALIDATION errors come back as JSON with a useful `error` string
 * (e.g. `"routine.exercises[0].sets[0].rpe" is not allowed`). ROUTING errors
 * (wrong method/path, e.g. DELETE on routines) come back as an HTML page. We
 * surface each as what it actually is, rather than guessing "malformed body". */
async function call<T>(path: string, init: RequestInit = {}, tries = 3): Promise<T> {
  const url = `${BASE}${path}`;
  let lastErr: unknown;
  for (let attempt = 0; attempt < tries; attempt++) {
    const res = await fetch(url, { ...init, headers: { ...headers(), ...(init.headers ?? {}) } });
    const ct = res.headers.get("content-type") ?? "";

    if (res.ok) {
      if (res.status === 204) return undefined as T;
      return (await res.json()) as T;
    }

    if (res.status === 401 || res.status === 403) {
      throw new HevyError(
        `Hevy rejected the API key (${res.status}). Check HEVY_API_KEY in .env — get a fresh key at https://hevy.com/settings?developer (requires Hevy Pro).`,
        res.status,
      );
    }

    if (res.status === 429 || res.status >= 500) {
      lastErr = new HevyError(`Transient ${res.status} on ${path}`, res.status);
      await new Promise((r) => setTimeout(r, 2 ** attempt * 500));
      continue;
    }

    if (ct.includes("application/json")) {
      const body = (await res.json().catch(() => null)) as { error?: string } | null;
      const detail = body?.error ?? (body ? JSON.stringify(body).slice(0, 300) : "");
      throw new HevyError(`Hevy ${res.status} on ${path}: ${detail}`, res.status, true);
    }

    // Non-JSON (HTML) error = routing-level: unsupported method or unknown path.
    throw new HevyError(
      `Hevy ${res.status} on ${init.method ?? "GET"} ${path} (non-JSON response — ` +
        `likely an unsupported method/route; note Hevy has no DELETE endpoints).`,
      res.status,
    );
  }
  throw lastErr ?? new HevyError(`Failed after ${tries} attempts: ${path}`);
}

/** Page through a list endpoint up to `limit` items, capped at maxPages. */
async function fetchPaged<T>(
  path: string,
  arrayKey: string,
  { limit, pageSize, maxPages = 5 }: { limit: number; pageSize: number; maxPages?: number },
): Promise<{ items: T[]; truncated: boolean }> {
  const items: T[] = [];
  let page = 1;
  let pageCount = Infinity;
  while (items.length < limit && page <= pageCount && page <= maxPages) {
    const sep = path.includes("?") ? "&" : "?";
    const data = await call<Record<string, any>>(`${path}${sep}page=${page}&pageSize=${pageSize}`);
    pageCount = data.page_count ?? 1;
    items.push(...((data[arrayKey] as T[]) ?? []));
    page++;
  }
  return { items: items.slice(0, limit), truncated: items.length > limit || page <= pageCount };
}

// ---- Raw Hevy shapes (only the fields we use) -------------------------------

interface RawSet {
  weight_kg: number | null;
  reps: number | null;
  rpe: number | null;
}
interface RawExercise {
  title: string;
  exercise_template_id: string;
  sets: RawSet[];
}
interface RawWorkout {
  id: string;
  title: string;
  start_time: string;
  exercises: RawExercise[];
}
interface RawTemplate {
  id: string;
  title: string;
  primary_muscle_group?: string;
  equipment?: string;
}

// ---- Public client ----------------------------------------------------------

export async function getRecentSessions(limit = 10): Promise<TrainingSessionSummary[]> {
  const { items } = await fetchPaged<RawWorkout>("/v1/workouts", "workouts", {
    limit,
    pageSize: 10, // Hevy's max for /v1/workouts
    maxPages: Math.max(5, Math.ceil(limit / 10)),
  });
  return items.map((w) => ({
    date: w.start_time,
    title: w.title,
    exercises: (w.exercises ?? []).map((e) => ({
      name: e.title,
      exercise_template_id: e.exercise_template_id,
      sets: (e.sets ?? []).map((s) => ({
        weight_kg: s.weight_kg,
        weight_lb: kgToLb(s.weight_kg),
        reps: s.reps,
        rpe: s.rpe,
      })),
    })),
  }));
}

// Fetch the FULL catalog by default. The coach reuses exercise ids straight from
// the athlete's recent history; if an id from last week falls outside the catalog
// we hand it, the ground-truth check rejects the whole write. A typical catalog
// is a few hundred movements and grows slowly, so we fetch generously
// (10 pages × 100) with headroom.
export async function getExerciseTemplates(limit = 1000): Promise<ExerciseTemplateLite[]> {
  const { items } = await fetchPaged<RawTemplate>("/v1/exercise_templates", "exercise_templates", {
    limit,
    pageSize: 100,
    maxPages: 10,
  });
  return items.map((t) => ({
    id: t.id,
    title: t.title,
    primary_muscle_group: t.primary_muscle_group,
    equipment: t.equipment,
  }));
}

interface RawRoutine {
  id: string;
  title: string;
}

/** Find the coach routine by its stable prefix marker (the 🤖). The descriptive
 * part of the title varies each session, so we locate + overwrite by prefix
 * rather than exact match — otherwise a renamed routine would pile up as a new
 * one each run. Scans generously (long-time Hevy users accumulate hundreds of
 * routines): a truncated scan that misses the coach routine would silently
 * CREATE a duplicate on the next commit instead of overwriting in place. */
export async function findRoutineByPrefix(prefix: string): Promise<RawRoutine | null> {
  const { items } = await fetchPaged<RawRoutine>("/v1/routines", "routines", {
    limit: 500,
    pageSize: 10, // Hevy's max for /v1/routines
    maxPages: 50,
  });
  return items.find((r) => r.title.startsWith(prefix)) ?? null;
}

/** Hevy returns created/updated routines wrapped in a single-element array. */
function unwrapRoutine(res: { routine: RawRoutine[] | RawRoutine }): RawRoutine {
  return Array.isArray(res.routine) ? res.routine[0] : res.routine;
}

/** Create a routine. Body is wrapped in {routine}. folder_id is create-only
 * (PUT rejects it), so it's passed here rather than carried in the payload. */
export async function createRoutine(
  payload: RoutinePayload,
  folderId: number | null = null,
): Promise<RawRoutine> {
  const parsed = RoutinePayload.parse(payload); // throws on contract violations
  const res = await call<{ routine: RawRoutine[] | RawRoutine }>("/v1/routines", {
    method: "POST",
    body: JSON.stringify({ routine: { ...serializeRoutineForWrite(parsed), folder_id: folderId } }),
  });
  return unwrapRoutine(res);
}

/** Overwrite an existing routine (full replace — send the complete object).
 * NOTE: PUT rejects folder_id, so the payload deliberately omits it. */
export async function updateRoutine(id: string, payload: RoutinePayload): Promise<RawRoutine> {
  const parsed = RoutinePayload.parse(payload);
  const res = await call<{ routine: RawRoutine[] | RawRoutine }>(`/v1/routines/${id}`, {
    method: "PUT",
    body: JSON.stringify({ routine: serializeRoutineForWrite(parsed) }),
  });
  return unwrapRoutine(res);
}

/** One FLAT per-set row, as the endpoint actually returns them (verified live
 * 2026-07-28 — one array element per SET, workout fields repeated on each). */
interface RawHistoryRow {
  workout_id: string;
  workout_title?: string;
  workout_start_time?: string;
  weight_kg: number | null;
  reps: number | null;
  rpe: number | null;
  set_type?: string;
}

/** Per-exercise history set — dual-unit (weight_kg raw + weight_lb display). */
export interface HistorySet {
  type: string;
  weight_kg: number | null;
  weight_lb: number | null;
  reps: number | null;
  rpe: number | null;
}
export interface HistoryEntry {
  workout_id: string;
  workout_title: string | null;
  start_time: string | null;
  sets: HistorySet[];
}

/** Per-exercise history across past workouts — verified live at
 * GET /v1/exercise_history/{templateId} (undocumented in the OpenAPI spec but
 * live and Pro-gated). The highest-signal read for progression questions.
 * The API returns one flat row per SET; we group rows back into workouts
 * (newest first) and emit BOTH weight_kg and weight_lb so the coach never
 * hand-converts. */
export async function getExerciseHistory(templateId: string): Promise<HistoryEntry[]> {
  const data = await call<{ exercise_history?: RawHistoryRow[] }>(
    `/v1/exercise_history/${templateId}`,
  );
  const byWorkout = new Map<string, HistoryEntry>();
  for (const row of data.exercise_history ?? []) {
    let entry = byWorkout.get(row.workout_id);
    if (!entry) {
      entry = {
        workout_id: row.workout_id,
        workout_title: row.workout_title ?? null,
        start_time: row.workout_start_time ?? null,
        sets: [],
      };
      byWorkout.set(row.workout_id, entry);
    }
    entry.sets.push({
      type: row.set_type ?? "normal",
      weight_kg: row.weight_kg,
      weight_lb: kgToLb(row.weight_kg),
      reps: row.reps,
      rpe: row.rpe,
    });
  }
  return [...byWorkout.values()].sort((a, b) =>
    (b.start_time ?? "").localeCompare(a.start_time ?? ""),
  );
}

// ---- Custom exercise templates ----------------------------------------------

/** Input for creating a custom exercise template. Setting the muscle group
 * correctly at the SOURCE matters: Hevy has no delete, so a mis-filed template
 * lingers forever and poisons any per-muscle analysis downstream. */
export interface CreateExerciseTemplateInput {
  title: string;
  /** Hevy MuscleGroup enum, e.g. 'abdominals', 'chest', 'lats'. */
  muscle_group: string;
  /** Hevy EquipmentCategory enum, e.g. 'none', 'barbell', 'machine'. */
  equipment_category: string;
  /** Hevy CustomExerciseType enum; defaults to 'weight_reps'. */
  exercise_type?: string;
  other_muscles?: string[];
}

/** Create a custom exercise template. POST /v1/exercise_templates with the body
 * wrapped in {exercise:{...}} (confirmed against Hevy's OpenAPI spec,
 * CreateCustomExerciseRequestBody). NOTE: Hevy has no DELETE — a typo'd template
 * lingers as a catalog ghost (by design). The POST returns only {id}; we
 * re-shape to ExerciseTemplateLite. */
export async function createExerciseTemplate(
  input: CreateExerciseTemplateInput,
): Promise<ExerciseTemplateLite> {
  const body = {
    exercise: {
      title: input.title,
      exercise_type: input.exercise_type ?? "weight_reps",
      equipment_category: input.equipment_category,
      muscle_group: input.muscle_group,
      ...(input.other_muscles && input.other_muscles.length ? { other_muscles: input.other_muscles } : {}),
    },
  };
  const res = await call<{ id: string | number }>("/v1/exercise_templates", {
    method: "POST",
    body: JSON.stringify(body),
  });
  return {
    id: String(res.id),
    title: input.title,
    primary_muscle_group: input.muscle_group,
    equipment: input.equipment_category,
  };
}

// ---- Routine read -----------------------------------------------------------

/** A staged routine set as returned by GET /v1/routines/{id} (kg-native). */
export interface RoutineReadSet {
  type?: string;
  weight_kg: number | null;
  reps: number | null;
  rep_range: { start: number; end: number } | null;
  duration_seconds?: number | null;
}
export interface RoutineReadExercise {
  index?: number;
  title: string;
  exercise_template_id: string;
  notes: string | null;
  rest_seconds: number | null;
  sets: RoutineReadSet[];
}
export interface RoutineRead {
  id: string;
  title: string;
  updated_at?: string;
  exercises: RoutineReadExercise[];
}

/** Read a single routine by id. GET /v1/routines/{id} returns {routine: {...}}
 * (a single object in this endpoint, unlike the create/update array wrap). */
export async function getRoutine(id: string): Promise<RoutineRead> {
  const res = await call<{ routine: RoutineRead | RoutineRead[] }>(`/v1/routines/${id}`);
  return Array.isArray(res.routine) ? res.routine[0] : res.routine;
}
