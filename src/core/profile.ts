import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT } from "../env.js";

/**
 * The athlete profile — COACH.md at the repo root. This is the human-editable
 * half of the system: training goals, schedule, equipment, injuries, effort and
 * progression rules. It is injected verbatim into the programming brief, so
 * whatever the athlete (or their coach, in conversation) writes there IS the
 * doctrine the programming follows.
 */

const PROFILE_PATH = join(REPO_ROOT, "COACH.md");

/** The marker line the shipped template carries. Onboarding removes it once the
 * profile has been personalized in an interview with the athlete. */
export const TEMPLATE_MARKER = "<!-- TEMPLATE_NOT_PERSONALIZED -->";

export function loadProfile(): string {
  if (!existsSync(PROFILE_PATH)) {
    return "(COACH.md is missing — interview the athlete about goals, schedule, equipment, injuries, and preferences, then create it at the repo root.)";
  }
  return readFileSync(PROFILE_PATH, "utf8").trim();
}

/** True once the athlete's profile has been personalized (marker removed). */
export function isProfilePersonalized(): boolean {
  return existsSync(PROFILE_PATH) && !readFileSync(PROFILE_PATH, "utf8").includes(TEMPLATE_MARKER);
}
