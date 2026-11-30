import { TypeormDatabase } from "@subsquid/typeorm-store";
import { Processor } from "./processor";
import { processBatch } from "./mappings/batch";
import { importProjects } from "./features/import-projects/index";

Processor.getInstance().then(async (processor) => {
  processor.run(new TypeormDatabase({ supportHotBlocks: false }), (ctx) =>
    processBatch(ctx)
  );
});
importProjects();
