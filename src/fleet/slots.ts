import { z } from "zod";
import type { WatchdogSqliteOwner } from "@fungi.computer/watchdog";

/** Reservation facts; what admits a start is the host's own rule. */
type FleetSlotReservation =
  | Readonly<{ kind: "reserved"; token: string; runningComputers: number }>
  | Readonly<{
      /** The host's rule admits no further Computer beside the running ones. */
      kind: "refused";
      runningComputers: number;
    }>
  | Readonly<{ kind: "unavailable"; cause: unknown }>;

/** Atomically held hosted cold starts, independent of host policy. */
export function createFleetSlots(
  options: Readonly<{
    sql: WatchdogSqliteOwner["sql"];
    transactionSync: <T>(body: () => T) => T;
  }>,
) {
  const { sql } = options;
  const ensure = () => {
    sql.exec(`CREATE TABLE IF NOT EXISTS hub_team_running_computers (
      computer_id TEXT PRIMARY KEY, token TEXT NOT NULL
    ) STRICT`);
    const columns = z
      .array(z.looseObject({ name: z.string() }))
      .parse(
        sql.exec("PRAGMA table_info(hub_team_running_computers)").toArray(),
      );
    if (!columns.some(({ name }) => name === "token")) {
      // Existing Computers and their Team know the same initial identity.
      // Every subsequent reserve replaces it with a fresh, opaque token.
      sql.exec(
        "ALTER TABLE hub_team_running_computers ADD COLUMN token TEXT NOT NULL DEFAULT ''",
      );
      sql.exec("UPDATE hub_team_running_computers SET token=computer_id");
    }
  };
  const held = (computerId: string) => {
    const row = sql
      .exec(
        "SELECT token FROM hub_team_running_computers WHERE computer_id=?",
        computerId,
      )
      .toArray()[0];
    return row === undefined ? null : z.string().min(1).parse(row.token);
  };
  const count = (): number => {
    const row = sql
      .exec("SELECT COUNT(*) AS count FROM hub_team_running_computers")
      .toArray()[0];
    if (row === undefined) throw new Error("Running Computer count missing");
    return z.number().int().nonnegative().parse(row.count);
  };
  const others = (computerId: string): string[] =>
    sql
      .exec(
        "SELECT computer_id FROM hub_team_running_computers WHERE computer_id<>?",
        computerId,
      )
      .toArray()
      .map((row) => z.string().parse(row.computer_id));
  /**
   * Admit one hosted cold start. `admits` judges the other running Computers
   * inside the transaction that takes the slot, so of two starts at once the
   * second sees the first.
   */
  const reserve = (
    computerId: string,
    token: string,
    admits: (running: readonly string[]) => boolean,
  ): FleetSlotReservation => {
    try {
      return options.transactionSync(() => {
        const existing = held(computerId);
        const running = count();
        if (existing === null && !admits(others(computerId)))
          return { kind: "refused", runningComputers: running };
        // A replay keeps its token. A new boot replaces it without taking another slot.
        sql.exec(
          `INSERT INTO hub_team_running_computers (computer_id, token) VALUES (?, ?)
           ON CONFLICT(computer_id) DO UPDATE SET token=excluded.token`,
          computerId,
          token,
        );
        return {
          kind: "reserved",
          token,
          runningComputers: existing === null ? running + 1 : running,
        };
      });
    } catch (cause) {
      return { kind: "unavailable", cause };
    }
  };
  /** Releasing an absent slot is an ordinary replay from stop/sleep recovery. */
  const release = (computerId: string, token: string): void => {
    options.transactionSync(() =>
      sql.exec(
        "DELETE FROM hub_team_running_computers WHERE computer_id = ? AND token = ?",
        computerId,
        token,
      ),
    );
  };
  return { ensure, count, others, reserve, release, held };
}
