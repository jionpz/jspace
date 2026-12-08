import { realGbrain } from "../../adapters/gbrain/gbrain.ts";
import type { CommandSpec } from "../../application/commands/command.ts";
import { MORNING_NOTE_LIMIT, previewMemoryReview } from "../../application/memory/review.ts";
import { optS, s } from "./helpers.ts";

export const memoryReviewSpec: CommandSpec = {
  name: "memory-review",
  summary: "preview pending native GBrain questions for one source",
  description: "Explicit preview of GBrain's Morning Note. Does not mark items as shown or answer them.",
  features: { json: true },
  options: [
    {
      name: "--source", takesValue: true, required: true, singleUse: true, metavar: "ID",
      validate: (v) => /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/.test(v) ? null : "expected one registered GBrain source id",
      help: "one registered GBrain source (see gbrain sources list)",
    },
    {
      name: "--limit", takesValue: true, singleUse: true, metavar: "N",
      validate: (v) => /^[1-9][0-9]*$/.test(v) && Number(v) <= MORNING_NOTE_LIMIT ? null : `expected an integer from 1 to ${MORNING_NOTE_LIMIT}`,
      help: `maximum native items to read (default ${MORNING_NOTE_LIMIT})`,
    },
  ],
  handler: (_ctx, args) => previewMemoryReview(realGbrain(), s(args.source), Number(optS(args.limit) ?? MORNING_NOTE_LIMIT)),
};
