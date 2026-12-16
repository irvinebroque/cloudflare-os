import { DurableObject } from "cloudflare:workers";

function percent(returned, players) {
  if (!Number.isSafeInteger(players) || !Number.isSafeInteger(returned) || players < 100 ||
      returned < 0 || returned > players) throw new Error("Invalid cohort");
  return Math.round(1000 * returned / players) / 10;
}

function summarize(group) {
  const sum = key => group.reduce((total, row) => total + Number(row[key]), 0);
  return {
    october_pct: percent(sum("oct_returned"), sum("oct_players")),
    november_pct: percent(sum("nov_returned"), sum("nov_players")),
  };
}

export class Gadget extends DurableObject {
  async report(breakdown) {
    if (breakdown !== "region" && breakdown !== "platform") throw new Error("Unknown breakdown");
    const { rows, totalRows } = await this.env.BIGQUERY.query(`
      SELECT ${breakdown} AS segment,
        SUM(oct_players) AS oct_players, SUM(oct_returned) AS oct_returned,
        SUM(nov_players) AS nov_players, SUM(nov_returned) AS nov_returned
      FROM \`studio-demo.analytics.day_seven\`
      GROUP BY segment ORDER BY segment LIMIT 21`, {
      maxResults: 21, maximumBytesBilled: 10000000,
    });
    if (!rows.length || rows.length > 20 || rows.length !== totalRows) {
      throw new Error("Incomplete cohort");
    }
    return {
      breakdown,
      segments: rows.map(row => ({ label: row.segment, ...summarize([row]) })),
      overall: summarize(rows),
    };
  }
}
