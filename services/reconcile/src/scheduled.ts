// EventBridge cron entry. Deliberately calls reconcileAll() with NO argument.
//
// Two traps this avoids:
//   - handler() alone reconciles one workspace and only the "test" environment,
//     silently leaving production unreconciled. reconcileAll() sweeps every
//     active workspace × environment.
//   - reconcileAll(triggerKey) treats a truthy triggerKey as an override of the
//     per-hour dedupe key. If the EventBridge event object were passed straight
//     through as that argument, every tick would share one stringified key, so
//     the sweep would run once and dedupe to that same run forever after. We
//     take no argument, so each tick keeps its own hour-bucket key.
import { reconcileAll } from "./handler.js";

export async function handler(): Promise<void> {
  await reconcileAll();
}
