import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import {
  getRecentSessions,
  getExerciseTemplates,
  getExerciseHistory,
  createExerciseTemplate,
  getRoutine,
  findRoutineByPrefix,
} from "../core/hevy.js";
import { kgToLb, type ExerciseTemplateLite } from "../core/schema.js";
import { computeMesocycle } from "../core/mesocycle.js";
import {
  loadSeed,
  saveSeed,
  loadPriors,
  savePriors,
  buildPriorsPrompt,
  type Priors,
} from "../core/state.js";
import { loadProfile, isProfilePersonalized } from "../core/profile.js";
import { buildBrief } from "../core/brief.js";
import { commitWorkout, COACH_ROUTINE_PREFIX } from "../core/commit.js";
import { buildRecap } from "../core/recap.js";

/** The client-supplied workout shape for commit_workout. Loads may be given as
 * weight_lb OR weight_kg per set (one of them — the server normalizes to kg,
 * which is what Hevy stores). */
const WORKOUT_INPUT = {
  type: "object",
  required: ["title", "exercises"],
  properties: {
    title: { type: "string" },
    notes: { type: ["string", "null"] },
    exercises: {
      type: "array",
      minItems: 1,
      items: {
        type: "object",
        required: ["exercise_template_id", "sets"],
        properties: {
          exercise_template_id: { type: "string" },
          superset_id: { type: ["integer", "null"] },
          rest_seconds: { type: ["integer", "null"] },
          notes: { type: ["string", "null"] },
          sets: {
            type: "array",
            minItems: 1,
            items: {
              type: "object",
              required: ["type"],
              properties: {
                type: { type: "string", enum: ["normal", "warmup", "dropset", "failure"] },
                weight_lb: { type: ["number", "null"], description: "Load in pounds. Provide EITHER weight_lb OR weight_kg, not both." },
                weight_kg: { type: ["number", "null"], description: "Load in kilograms. Provide EITHER weight_lb OR weight_kg, not both." },
                reps: { type: ["integer", "null"] },
                rep_range: {
                  type: ["object", "null"],
                  properties: { start: { type: "integer" }, end: { type: "integer" } },
                },
              },
            },
          },
        },
      },
    },
  },
} as const;

/** Hevy enum allow-lists for create_exercise_template (from Hevy's OpenAPI spec). */
export const MUSCLE_GROUPS = [
  "abdominals", "shoulders", "biceps", "triceps", "forearms", "quadriceps",
  "hamstrings", "calves", "glutes", "abductors", "adductors", "lats",
  "upper_back", "traps", "lower_back", "chest", "cardio", "neck", "full_body", "other",
] as const;
export const EQUIPMENT_CATEGORIES = [
  "none", "barbell", "dumbbell", "kettlebell", "machine", "plate",
  "resistance_band", "suspension", "other",
] as const;
export const EXERCISE_TYPES = [
  "weight_reps", "reps_only", "bodyweight_reps", "bodyweight_assisted_reps",
  "duration", "weight_duration", "distance_duration", "short_distance_weight",
] as const;

/** The tool surface. */
export const TOOLS = [
  {
    name: "get_programming_brief",
    description:
      "Read-only. THE full brief for programming the athlete's NEXT workout — their profile (COACH.md), hard mechanical rules, block position, load priors, and deload state with its reason. READ THIS FIRST; then get_last_session_recap + get_training_context + list_exercise_templates, design the session, write it with commit_workout. This is how you act as their strength coach. Synonyms: program my workout, what should I train, plan today's lift, coach me.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "get_last_session_recap",
    description:
      "Read-only. Diff the last PRESCRIBED session against what was actually PERFORMED in Hevy — per exercise: held / heavier / lighter / faded / skipped / extra. The learning loop: read this before programming so recurring adjustments get folded into the priors. Gracefully reports when nothing has been programmed or performed yet. Synonyms: how did my last workout go, recap, plan vs actual.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "get_training_context",
    description:
      "Read-only. Recent WORKOUTS (lifting/gym sessions) condensed for programming — exercises, sets, reps, weight (both weight_lb and weight_kg), RPE, dates. Read this to understand current training before designing a session. Synonyms: workout history, recent lifts, past sessions, what I've been training.",
    inputSchema: {
      type: "object",
      properties: {
        limit: { type: "integer", minimum: 1, maximum: 30, default: 10 },
        units: { type: "string", enum: ["lb", "kg"], description: "Restrict set weights to one unit; omit to get BOTH weight_lb and weight_kg." },
      },
    },
  },
  {
    name: "list_exercise_templates",
    description:
      "Read-only. Search the FULL Hevy exercise catalog (every movement: id, title, muscle group, equipment) the coach may program. Pass `query` for a token-AND fuzzy match ('romanian deadlift' matches 'Romanian Deadlift (Barbell)'). Returns {total_catalog_size, match_count, templates} so an empty result reads as 'no match', NOT 'catalog failed to load'. If a movement genuinely isn't in the catalog, create it with create_exercise_template. Synonyms: exercises, movements, lifts, what can I program.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string" },
        limit: { type: "integer", minimum: 1, maximum: 500, default: 300, description: "Caps RETURNED matches, not the fetched catalog (the full catalog is always fetched)." },
      },
    },
  },
  {
    name: "get_exercise_history",
    description:
      "Read-only. Every logged set of ONE exercise across past workouts (weight in both units, reps, RPE, dates) — the highest-signal read for progression questions ('how is my bench trending?'). Pass the exercise_template_id from list_exercise_templates or get_training_context. Synonyms: progression, trend, history of a lift.",
    inputSchema: {
      type: "object",
      required: ["exercise_template_id"],
      properties: {
        exercise_template_id: { type: "string" },
        units: { type: "string", enum: ["lb", "kg"], description: "Restrict set weights to one unit; omit to get BOTH." },
      },
    },
  },
  {
    name: "get_current_routine",
    description:
      "Read-only. Read the currently-STAGED '" +
      COACH_ROUTINE_PREFIX +
      "' coach routine from Hevy (the one commit_workout writes) — its exercises and target sets, weights in both units. Use to confirm what actually got written after a commit, or to see what's staged before overwriting. Returns a clear 'no coach routine staged' when none exists. Synonyms: what's staged, what did I just commit, current program.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "commit_workout",
    description:
      "Writes (dry_run=false). Validate + write a WORKOUT you designed. dry_run=true (default) validates every exercise_template_id against the LIVE catalog + schema and returns the preview WITHOUT writing — ALWAYS call this first and show the athlete the card. dry_run=false overwrites their '" +
      COACH_ROUTINE_PREFIX +
      "' Hevy routine AND logs the prescription locally for the recap. Loads per set as weight_lb OR weight_kg (clean gym numbers); the server converts to kg. Only pass dry_run=false after the athlete approves. (RPE is NOT a routine field — the athlete logs actual RPE in the Hevy app while training.)",
    inputSchema: {
      type: "object",
      required: ["workout"],
      properties: {
        dry_run: { type: "boolean", default: true },
        guidance: { type: "string", description: "The athlete's steering for this session, verbatim (e.g. 'push day, 60 min, easy on shoulders') — recorded with the prescription." },
        workout: WORKOUT_INPUT,
      },
    },
  },
  {
    name: "create_exercise_template",
    description:
      "Writes. Create a CUSTOM exercise template in Hevy when a movement genuinely isn't in the catalog (check list_exercise_templates first). Set the CORRECT primary_muscle_group at the source — Hevy has NO delete, so a typo'd template lingers as a catalog ghost forever; get the name + muscle group right. Synonyms: add exercise, new movement, custom lift.",
    inputSchema: {
      type: "object",
      required: ["name", "primary_muscle_group", "equipment"],
      properties: {
        name: { type: "string", description: "Exercise title, e.g. 'Side Plank'." },
        primary_muscle_group: {
          type: "string",
          enum: MUSCLE_GROUPS,
          description: "Hevy muscle group, e.g. 'abdominals', 'chest', 'lats'.",
        },
        equipment: {
          type: "string",
          enum: EQUIPMENT_CATEGORIES,
          description: "Hevy equipment category, e.g. 'none', 'barbell', 'machine'.",
        },
        exercise_type: {
          type: "string",
          enum: EXERCISE_TYPES,
          default: "weight_reps",
        },
        other_muscles: { type: "array", items: { type: "string", enum: MUSCLE_GROUPS } },
      },
    },
  },
  {
    name: "set_block",
    description:
      "Writes. Update the training BLOCK seed (state/block.json) — roll to a new block or re-anchor. Pass any of block_number, block_start (YYYY-MM-DD), block_goal; omitted fields keep their current value. Use during onboarding, and when a block completes and the athlete confirms the next block's intent.",
    inputSchema: {
      type: "object",
      properties: {
        block_number: { type: "integer" },
        block_start: { type: "string" },
        block_goal: { type: "string" },
      },
    },
  },
  {
    name: "set_priors",
    description:
      "Writes. Persist the athlete's baseline loads (PRIORS, state/priors.json). Pass the FULL priors object — it replaces the stored doc. Shape: {rep_style?, recent_frequency?, working_loads?: {pattern: {movement, load, reps}}} with loads as strings including the unit (e.g. '185-225 lb'). Use after onboarding and whenever a recurring load change is confirmed with the athlete.",
    inputSchema: {
      type: "object",
      required: ["priors"],
      properties: { priors: { type: "object" } },
    },
  },
  {
    name: "coach_capabilities",
    description:
      "Read-only. List every tool this coach server exposes (name + one-line purpose + read/write) — the capability manifest, so you can see the whole surface at a glance. Synonyms: what can you do, list tools, help.",
    inputSchema: { type: "object", properties: {} },
  },
];

/** Token-AND fuzzy match: split the query on whitespace and require EVERY token
 * to appear (substring) in the title — so reordered / multi-word queries
 * ('romanian deadlift' vs 'Romanian Deadlift (Barbell)') still hit. */
export function matchTemplates(
  templates: ExerciseTemplateLite[],
  query: string | undefined,
): ExerciseTemplateLite[] {
  const tokens = String(query ?? "").toLowerCase().split(/\s+/).filter(Boolean);
  if (!tokens.length) return templates;
  return templates.filter((t) => {
    const title = t.title.toLowerCase();
    return tokens.every((tok) => title.includes(tok));
  });
}

type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };
const text = (t: string, isError = false): ToolResult => ({ content: [{ type: "text", text: t }], isError });

/** Optionally narrow dual-unit read payloads to a single unit. Default
 * (undefined) returns BOTH weight_lb + weight_kg; 'lb'/'kg' drops the other. */
function applyUnits<T>(value: T, units: unknown): T {
  if (units !== "lb" && units !== "kg") return value;
  const drop = units === "lb" ? "weight_kg" : "weight_lb";
  const walk = (v: any): any => {
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === "object") {
      const out: Record<string, any> = {};
      for (const [k, val] of Object.entries(v)) {
        if (k === drop) continue;
        out[k] = walk(val);
      }
      return out;
    }
    return v;
  };
  return walk(value);
}

/** Pure dispatch — transport-agnostic. */
export async function callTool(name: string, args: Record<string, any>): Promise<ToolResult> {
  try {
    if (name === "get_programming_brief") {
      // 60 sessions so the block's session count stays exact at high frequency
      // (30 would silently cap the deload cadence mid-block).
      const [history, templates] = await Promise.all([getRecentSessions(60), getExerciseTemplates()]);
      const meso = computeMesocycle(history, templates, loadSeed());
      return text(
        buildBrief({
          profile: loadProfile(),
          personalized: isProfilePersonalized(),
          mesocycle: meso,
          priorsPrompt: buildPriorsPrompt(loadPriors()),
        }),
      );
    }
    if (name === "get_last_session_recap") {
      return text(JSON.stringify(await buildRecap(), null, 2));
    }
    if (name === "get_training_context") {
      const sessions = await getRecentSessions((args.limit as number) ?? 10);
      return text(JSON.stringify(applyUnits(sessions, args.units), null, 2));
    }
    if (name === "list_exercise_templates") {
      // Always fetch the FULL catalog, then token-AND match. `limit` caps the
      // RETURNED matches only, so a real movement past an early page can never
      // read as "not in the catalog".
      const all = await getExerciseTemplates(1000);
      const matched = matchTemplates(all, args.query as string | undefined);
      const limit = (args.limit as number) ?? 300;
      const templates = matched.slice(0, limit);
      return text(
        JSON.stringify(
          { total_catalog_size: all.length, match_count: matched.length, templates },
          null,
          2,
        ),
      );
    }
    if (name === "get_exercise_history") {
      const id = String(args.exercise_template_id ?? "").trim();
      if (!id) return text("Provide `exercise_template_id`.", true);
      const history = await getExerciseHistory(id);
      return text(JSON.stringify(applyUnits(history, args.units), null, 2));
    }
    if (name === "commit_workout") {
      const r = await commitWorkout({
        workout: args.workout,
        guidance: args.guidance as string | undefined,
        dryRun: (args.dry_run as boolean) ?? true,
      });
      const m = r.mesocycle;
      const meso =
        `📅 Block #${m.block_number} · day ${m.day} · ${m.phase.toUpperCase()} · slot: ${m.slot.toUpperCase()} · goal: ${m.goal}` +
        `\n${m.deload ? "⚠️ DELOAD" : "▫️ no deload"} — ${m.deloadReason}`;
      const rpeNudge =
        "\n💡 RPE reminder: routines can't carry RPE — the athlete logs actual RPE per set in the Hevy app while training, which makes future recaps sharper.";
      const header = r.committed
        ? `✅ Wrote "${r.routineTitle}" to Hevy` +
          (r.routineId ? ` (routine ${r.routineId})` : "") +
          (r.warning ? `\n⚠️ ${r.warning}` : " — open Hevy and tap Start.") +
          rpeNudge
        : `📝 Validated — DRY RUN, nothing written. Show the athlete the card; re-call with dry_run=false to commit.`;
      // A committed-with-failed-local-log write is NOT a tool error — the
      // routine IS in Hevy; the warning text carries the log failure.
      return text(header + "\n\n" + meso + "\n\n" + JSON.stringify(r.workout, null, 2));
    }
    if (name === "get_current_routine") {
      const existing = await findRoutineByPrefix(COACH_ROUTINE_PREFIX);
      if (!existing) return text(`No coach routine staged (no "${COACH_ROUTINE_PREFIX}" routine in Hevy yet).`);
      const routine = await getRoutine(existing.id);
      const out = {
        id: routine.id,
        title: routine.title,
        updated_at: routine.updated_at ?? null,
        exercises: (routine.exercises ?? []).map((e) => ({
          title: e.title,
          exercise_template_id: e.exercise_template_id,
          notes: e.notes ?? null,
          rest_seconds: e.rest_seconds ?? null,
          sets: (e.sets ?? []).map((s) => ({
            type: s.type,
            weight_kg: s.weight_kg ?? null,
            weight_lb: kgToLb(s.weight_kg),
            reps: s.reps ?? null,
            rep_range: s.rep_range ?? null,
          })),
        })),
      };
      return text(JSON.stringify(out, null, 2));
    }
    if (name === "create_exercise_template") {
      const nm = String(args.name ?? "").trim();
      const muscle = String(args.primary_muscle_group ?? "").trim();
      const equip = String(args.equipment ?? "").trim();
      if (!nm) return text("Provide `name`.", true);
      if (!MUSCLE_GROUPS.includes(muscle as any))
        return text(`primary_muscle_group must be one of: ${MUSCLE_GROUPS.join(", ")}`, true);
      if (!EQUIPMENT_CATEGORIES.includes(equip as any))
        return text(`equipment must be one of: ${EQUIPMENT_CATEGORIES.join(", ")}`, true);
      const exType = String(args.exercise_type ?? "weight_reps");
      if (!EXERCISE_TYPES.includes(exType as any))
        return text(`exercise_type must be one of: ${EXERCISE_TYPES.join(", ")}`, true);
      const created = await createExerciseTemplate({
        title: nm,
        muscle_group: muscle,
        equipment_category: equip,
        exercise_type: exType,
        other_muscles: Array.isArray(args.other_muscles) ? (args.other_muscles as string[]) : undefined,
      });
      return text(
        `✅ Created custom template "${created.title}" (id ${created.id}) — muscle: ${created.primary_muscle_group}, equipment: ${created.equipment}.\n` +
          `Reference this id in commit_workout.\n` +
          `NOTE: Hevy has no delete — if the name/muscle is wrong it lingers as a catalog ghost.\n\n` +
          JSON.stringify(created, null, 2),
      );
    }
    if (name === "set_block") {
      const cur = loadSeed();
      const next = {
        block_number: (args.block_number as number) ?? cur.block_number,
        block_start: (args.block_start as string) ?? cur.block_start,
        block_goal: (args.block_goal as string) ?? cur.block_goal,
      };
      saveSeed(next);
      return text(`Block seed updated: #${next.block_number}, start ${next.block_start}, goal "${next.block_goal}".`);
    }
    if (name === "set_priors") {
      if (!args.priors || typeof args.priors !== "object") return text("Provide the full `priors` object.", true);
      savePriors(args.priors as Priors);
      return text("Priors saved to state/priors.json.");
    }
    if (name === "coach_capabilities") {
      const manifest = TOOLS.map((t) => {
        const rw = /^Writes/i.test(t.description) ? "write" : "read";
        const purpose = t.description.replace(/^(Read-only|Writes[^.]*)\.\s*/i, "").split(". ")[0];
        return { name: t.name, access: rw, purpose };
      });
      return text(
        `hevy-coach — ${manifest.length} tools:\n\n` +
          manifest.map((m) => `- ${m.name} [${m.access}] — ${m.purpose}`).join("\n") +
          `\n\n(Descriptions are the single source of truth in build.ts TOOLS[].)`,
      );
    }
    return text(`Unknown tool: ${name}`, true);
  } catch (err) {
    return text(`Error: ${err instanceof Error ? err.message : String(err)}`, true);
  }
}

/** Build a fresh MCP server with handlers wired. */
export function buildServer(): Server {
  const server = new Server(
    { name: "hevy-coach", version: "1.0.0" },
    { capabilities: { tools: {} } },
  );
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));
  server.setRequestHandler(CallToolRequestSchema, async (req) =>
    callTool(req.params.name, req.params.arguments ?? {}),
  );
  return server;
}
