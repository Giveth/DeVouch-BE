import { DataHandlerContext } from "@subsquid/evm-processor";
import { Store } from "@subsquid/typeorm-store";
import * as EASContract from "../abi/EAS";
import { processAttest } from "./attest";
import { processRevokeLog } from "./revoke";

// Handles one batch of blocks, in chain order. The processor runs it inside
// the batch's database transaction, which also records the new height.
//
// Nothing is caught here: a handler returns for an attestation it skips and
// throws for everything else, which rolls the whole batch back and leaves the
// height where it was.
export async function processBatch(
  ctx: DataHandlerContext<Store>
): Promise<void> {
  for (const block of ctx.blocks) {
    for (const log of block.logs) {
      switch (log.topics[0]) {
        case EASContract.events.Attested.topic:
          await processAttest(ctx, log);
          break;

        case EASContract.events.Revoked.topic:
          await processRevokeLog(ctx, log);
      }
    }
  }
}
