import { WorkerEntrypoint } from "cloudflare:workers";
import { BigQuerySessionImpl } from "demo:google";
import { cohorts, table } from "../fixture.js";

function dimensionFor(project, sql) {
  const statement = sql.trim().replace(/\s+/g, " ");
  for (const dimension of Object.keys(cohorts)) {
    const allowed = `SELECT ${dimension} AS segment, SUM(oct_players) AS oct_players, SUM(oct_returned) AS oct_returned, SUM(nov_players) AS nov_players, SUM(nov_returned) AS nov_returned FROM \`studio-demo.analytics.day_seven\` GROUP BY segment ORDER BY segment LIMIT 21`;
    if (project === table.projectId && statement === allowed) return dimension;
  }
  throw new Error("Only the installed retention queries can read this fixture.");
}

export default class DemoBigQuery extends WorkerEntrypoint {
  async query(sql, options) {
    let authorized = false;
    const api = {
      async dryRun(project, statement) {
        dimensionFor(project, statement);
        return {
          statementType: "SELECT", referencedTables: ["studio-demo.analytics.day_seven"],
          bytesProcessed: 8192, hasScript: false, hasDmlStats: false,
        };
      },
      async query(project, statement) {
        if (!authorized) throw new Error("This dataset requires observer authorization.");
        const rows = cohorts[dimensionFor(project, statement)].map(([segment, oct_players, oct_returned, nov_players, nov_returned]) =>
          ({ segment, oct_players, oct_returned, nov_players, nov_returned }));
        return { rows, totalRows: rows.length };
      },
    };
    const queue = {
      async authorizeObservation({ subresources }) {
        if (subresources.length !== 1 || subresources[0] !== "bigquery/project/studio-demo/dataset/analytics") {
          throw new Error("This demo can only read the synthetic analytics dataset.");
        }
        authorized = true;
      },
    };
    const session = new BigQuerySessionImpl(api, queue, table.projectId, table.datasetId, table.tableId);
    return session.query(sql, options);
  }
}
