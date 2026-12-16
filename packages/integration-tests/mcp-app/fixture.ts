import { z } from "zod";

export const breakdown = z.enum(["region", "platform"]);
const percent = z.number().min(0).max(100);
const totals = z.strictObject({ october_pct: percent, november_pct: percent });
export const report = z.strictObject({
  breakdown, overall: totals,
  segments: z.array(totals.extend({ label: z.string().min(1).max(64) })).min(1).max(20),
});
export type Report = z.infer<typeof report>;

export const table = { projectId: "studio-demo", datasetId: "analytics", tableId: "day_seven" };
export const cohorts = {
  region: [
    ["Asia Pacific", 2500, 725, 2500, 825], ["Europe", 2500, 825, 2500, 875],
    ["Latin America", 1000, 230, 1000, 220], ["North America", 4000, 1320, 4000, 1480],
  ],
  platform: [
    ["Android", 4000, 1120, 4000, 1240], ["Desktop", 2000, 720, 2000, 760],
    ["iOS", 4000, 1260, 4000, 1400],
  ],
};
