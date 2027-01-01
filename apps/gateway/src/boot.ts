/**
 * Gateway boot recovery — echo jobs stay on JobRunner; model jobs re-drive
 * through MasterRuntime so a restart does not drop in-flight work.
 */
import type { JobRunner } from "./jobs";
import type { MasterRuntime } from "./runtime";

export async function recoverGatewayOnBoot(
  jobs: JobRunner,
  runtime?: MasterRuntime,
): Promise<{ echo: { resumed: number }; model: { resumed: number; jobs: string[] } }> {
  const echo = jobs.recoverOnBoot();
  const model = runtime ? await runtime.recoverOnBoot() : { resumed: 0, jobs: [] as string[] };
  return { echo, model };
}
