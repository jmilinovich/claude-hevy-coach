import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT } from "../env.js";

/**
 * All persisted athlete state lives as plain JSON files in state/ (gitignored,
 * machine-managed — the human-editable half of the profile is COACH.md).
 * There is deliberately no database: Hevy is the record of what was PERFORMED;
 * these files hold programming INTENT (block seed, baseline loads, and the
 * append-only log of what was prescribed).
 */

export const STATE_DIR = join(REPO_ROOT, "state");

function ensureStateDir(): void {
  mkdirSync(STATE_DIR, { recursive: true });
}

// ---- Block seed -------------------------------------------------------------

/** The only persisted mesocycle state. Everything else (day, phase, slot) is
 * derived from Hevy history at runtime. */
export interface BlockSeed {
  /** ISO date; sessions logged on/after this anchor count toward the block. */
  block_start: string;
  /** One-line intent for this block, fed to the coach as context. */
  block_goal: string;
  /** 1-based block counter. */
  block_number: number;
}

const BLOCK_PATH = join(STATE_DIR, "block.json");

/** Load the block seed. Self-healing: if none exists yet — or the file is
 * malformed (truncated write, hand-edit gone wrong) — anchor block #1 to today
 * with a generic goal and persist it, so the engine always works; set_block
 * refines it later. A corrupt file is preserved as block.json.bak. */
export function loadSeed(): BlockSeed {
  if (existsSync(BLOCK_PATH)) {
    try {
      const parsed = JSON.parse(readFileSync(BLOCK_PATH, "utf8")) as BlockSeed;
      if (
        typeof parsed.block_start === "string" &&
        typeof parsed.block_goal === "string" &&
        typeof parsed.block_number === "number"
      ) {
        return parsed;
      }
    } catch {
      /* fall through to self-heal */
    }
    try {
      renameSync(BLOCK_PATH, `${BLOCK_PATH}.bak`);
    } catch {
      /* best effort — saveSeed below overwrites in place */
    }
  }
  const seed: BlockSeed = {
    block_start: new Date().toISOString().slice(0, 10),
    block_goal: "General strength & muscle (default — personalize via set_block)",
    block_number: 1,
  };
  saveSeed(seed);
  return seed;
}

export function saveSeed(seed: BlockSeed): void {
  ensureStateDir();
  writeFileSync(BLOCK_PATH, JSON.stringify(seed, null, 2) + "\n");
}

// ---- Priors (baseline working loads) ----------------------------------------

/**
 * Athlete baseline ("priors") — typical working loads per movement pattern +
 * rep style. Used to seed REALISTIC loads when Hevy history is thin
 * (cold-start: a fresh block or a movement not logged recently). Once real
 * logged history exists it takes precedence; priors are the fallback anchor and
 * a sanity check, never an override of what actually happened.
 */
export interface Priors {
  rep_style?: string;
  recent_frequency?: string;
  /** Loads as free-text so ranges and unit notes survive, e.g.
   * {"squat": {"movement": "Barbell back squat", "load": "225-275 lb", "reps": "6-10"}} */
  working_loads?: Record<string, { movement: string; load: string; reps: string }>;
  [key: string]: unknown;
}

const PRIORS_PATH = join(STATE_DIR, "priors.json");

export function loadPriors(): Priors | null {
  if (!existsSync(PRIORS_PATH)) return null;
  try {
    return JSON.parse(readFileSync(PRIORS_PATH, "utf8")) as Priors;
  } catch {
    return null;
  }
}

export function savePriors(priors: Priors): void {
  ensureStateDir();
  writeFileSync(PRIORS_PATH, JSON.stringify(priors, null, 2) + "\n");
}

/** Build the prompt fragment, or "" if there are no usable priors. */
export function buildPriorsPrompt(p: Priors | null): string {
  if (!p || !p.working_loads || !Object.keys(p.working_loads).length) return "";
  const lines = [
    "ATHLETE BASELINE (seed loads when logged history is thin — actual recent history takes precedence for any movement you can see, EXCEPT where a baseline below explicitly flags a logged load as too light / stale; there, apply the correction and program UP even if history shows the lighter number):",
  ];
  if (p.rep_style) lines.push(`- Default rep style: ${p.rep_style}.`);
  if (p.recent_frequency) lines.push(`- Recent frequency: ${p.recent_frequency}.`);
  lines.push("- Typical working loads (round to a sensible plate/stack increment):");
  for (const [pattern, v] of Object.entries(p.working_loads)) {
    lines.push(`    · ${pattern.replace(/_/g, " ")}: ${v.movement} — ${v.load} × ${v.reps}.`);
  }
  return lines.join("\n");
}
