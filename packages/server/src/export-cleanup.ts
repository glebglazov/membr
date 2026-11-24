import type { EngineName } from "./config.ts";
import type { Engine } from "./engine.ts";
import type { Epochs } from "./epochs.ts";

const DAY = 86_400_000;

// fallbackCwd is for records written before epochs stored their own cwd.
export async function cleanupEpochs(epochs: Epochs, engineFor: (name: EngineName) => Engine, activeEpoch: string, now: number, fallbackCwd: string): Promise<void> {
  const cutoff = now - 30 * DAY;
  const expired = Object.entries(epochs.list).filter(([epoch, record]) => epoch !== activeEpoch && Date.parse(record.date) < cutoff);
  for (const [epoch, record] of expired) {
    await engineFor(record.engine ?? "claude").deleteSession(record.session, record.cwd ?? fallbackCwd);
    epochs.remove([epoch]);
  }
}
