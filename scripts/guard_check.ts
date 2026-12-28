// The stand-in guard as a CI step: with NODE_ENV=production and the default (stand-in) mail adapter, adapter
// selection must refuse. Exits 0 when it refused with STAND_IN_REFUSED, 1 otherwise.
import { selectAdapters, StandInRefusedError } from "../server/adapters/index.ts";

const env = { ...process.env, NODE_ENV: process.env.NODE_ENV ?? "production", ADAPTERS: "local" };
try {
  const a = selectAdapters(env);
  console.error(
    `guard FAILED: started in ${env.NODE_ENV} with ${Object.values(a)
      .map((x) => x.name)
      .join(", ")}`,
  );
  process.exit(1);
} catch (e) {
  if (e instanceof StandInRefusedError) {
    console.log(`guard PASSED: ${e.message}`);
    process.exit(0);
  }
  console.error(`guard FAILED with an unexpected error: ${(e as Error).message}`);
  process.exit(1);
}
