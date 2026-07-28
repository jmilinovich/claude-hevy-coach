import { loadEnv } from "./env.js";
loadEnv();

const { getRecentSessions, getExerciseTemplates, HevyError } = await import("./core/hevy.js");

/**
 * `npm run doctor` — verify the setup end-to-end in one shot. Read-only:
 * touches nothing in the Hevy account.
 */
async function main(): Promise<void> {
  if (!process.env.HEVY_API_KEY) {
    console.error(
      "❌ HEVY_API_KEY is not set.\n\n" +
        "   1. cp .env.example .env\n" +
        "   2. Get your key at https://hevy.com/settings?developer (requires Hevy Pro)\n" +
        "   3. Paste it into .env\n",
    );
    process.exit(1);
  }

  try {
    const [sessions, templates] = await Promise.all([
      getRecentSessions(1),
      getExerciseTemplates(1000),
    ]);
    console.log("✅ Hevy API key works.");
    console.log(`   Exercise catalog: ${templates.length} movements.`);
    if (sessions.length) {
      const w = sessions[0];
      console.log(`   Latest workout: "${w.title}" on ${w.date.slice(0, 10)} (${w.exercises.length} exercises).`);
    } else {
      console.log(
        "   No workouts logged yet — that's fine; the coach starts with a sensible generic session and learns as you log.",
      );
    }
    console.log("\nYou're set. Open Claude Code in this folder and say: coach me");
  } catch (err) {
    if (err instanceof HevyError) {
      console.error(`❌ ${err.message}`);
    } else {
      console.error(`❌ Unexpected error: ${err instanceof Error ? err.message : String(err)}`);
    }
    process.exit(1);
  }
}

await main();
