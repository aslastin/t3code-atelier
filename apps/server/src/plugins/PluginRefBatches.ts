import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

/** A batch nobody picked from within this long is forgotten whole. */
export const REF_BATCH_TTL = Duration.hours(24);
// Bounds for a long run; a batch dropped here keeps its branches, a pick dropped stops holding one.
const MAX_BATCHES = 500;
const MAX_PICKS = 1_000;

export interface RefBatch {
  readonly id: number;
  /** The checkout's real root, which its fetches and forgets are serialized by. */
  readonly root: string;
  /** Where the fetch ran: remote branches can be per checkout, so they are forgotten there. */
  readonly cwd: string;
  readonly refNames: ReadonlyArray<string>;
  readonly createdAt: number;
}

export interface ForgetGroup {
  readonly root: string;
  readonly cwd: string;
  readonly refNames: ReadonlyArray<string>;
}

/** The branches open batches of each checkout hold, by checkout root. */
const heldByRoot = (open: ReadonlyArray<RefBatch>) => {
  const held = new Map<string, Set<string>>();
  for (const batch of open) {
    const names = held.get(batch.root) ?? new Set<string>();
    held.set(batch.root, names);
    for (const name of batch.refNames) names.add(name);
  }
  return held;
};

/**
 * What closing `closing` forgets: its branches, except one ever picked or one another open batch
 * of the same checkout still holds. A checkout with its own ref store forgets its own copy
 * whatever another checkout holds. Batches fetched in the same checkout forget together.
 */
export const forgettableRefs = (
  closing: ReadonlyArray<RefBatch>,
  open: ReadonlyArray<RefBatch>,
  picked: ReadonlySet<string>,
): ReadonlyArray<ForgetGroup> => {
  const closingIds = new Set(closing.map((batch) => batch.id));
  const held = heldByRoot(open.filter((batch) => !closingIds.has(batch.id)));
  const groups = new Map<string, { root: string; cwd: string; refNames: Set<string> }>();
  for (const batch of closing) {
    const key = `${batch.root}\0${batch.cwd}`;
    const group = groups.get(key) ?? { root: batch.root, cwd: batch.cwd, refNames: new Set() };
    groups.set(key, group);
    for (const name of batch.refNames)
      if (!picked.has(name) && !held.get(batch.root)?.has(name)) group.refNames.add(name);
  }
  return [...groups.values()].flatMap((group) =>
    group.refNames.size === 0 ? [] : [{ ...group, refNames: [...group.refNames] }],
  );
};

/** Atelier fork table, created outside the numbered migrations like the topic tables. */
const ensureRefBatchTables = Effect.fn("PluginRefBatches.ensureTables")(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS atelier_plugin_ref_batches (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      repository_root TEXT NOT NULL,
      cwd TEXT NOT NULL,
      ref_names_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS atelier_plugin_ref_picks (
      ref_name TEXT PRIMARY KEY,
      picked_at TEXT NOT NULL
    )
  `;
});

const BatchRow = Schema.Struct({
  id: Schema.Number,
  root: Schema.String,
  cwd: Schema.String,
  refNamesJson: Schema.fromJsonString(Schema.Array(Schema.String)),
  createdAt: Schema.String,
});
const decodeBatchRow = Schema.decodeUnknownEffect(BatchRow);
const encodeRefNames = Schema.encodeEffect(Schema.fromJsonString(Schema.Array(Schema.String)));

/**
 * Atelier fork: the remote branches each VCS plugin fetch by prefix brought in, until one of them
 * is picked or the batch expires, and the branches users picked, which are never forgotten.
 * Picks count across checkouts: a base picked in one checkout may come from a fetch in another.
 */
export class PluginRefBatches extends Context.Service<
  PluginRefBatches,
  {
    readonly record: (
      batch: Omit<RefBatch, "id" | "createdAt">,
    ) => Effect.Effect<void, SqlError.SqlError>;
    /** Notes the pick and closes the batches holding it, returning what they forget. */
    readonly pick: (
      refName: string,
    ) => Effect.Effect<ReadonlyArray<ForgetGroup>, SqlError.SqlError>;
    /** Closes the batches older than the TTL, returning what they forget. */
    readonly expire: () => Effect.Effect<ReadonlyArray<ForgetGroup>, SqlError.SqlError>;
    /**
     * The group's branches still to forget now: one picked, or fetched again by an open batch of
     * the checkout, since the group was closed stays.
     */
    readonly retained: (
      group: ForgetGroup,
    ) => Effect.Effect<ReadonlyArray<string>, SqlError.SqlError>;
  }
>()("t3/plugins/PluginRefBatches") {}

export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* ensureRefBatchTables().pipe(
    Effect.catch((cause) =>
      Effect.logWarning("Could not create the plugin ref batch tables", { cause }),
    ),
  );

  const readBatches = Effect.gen(function* () {
    const rows = yield* sql`
      SELECT id, repository_root AS "root", cwd, ref_names_json AS "refNamesJson",
        created_at AS "createdAt"
      FROM atelier_plugin_ref_batches
      ORDER BY id
    `;
    const batches: RefBatch[] = [];
    for (const row of rows) {
      // A row this build cannot read is skipped; its branches stay.
      const decoded = yield* decodeBatchRow(row).pipe(
        Effect.tapError((cause) =>
          Effect.logWarning("Skipping an unreadable ref batch", { cause }),
        ),
        Effect.option,
      );
      if (decoded._tag === "None") continue;
      const { refNamesJson, createdAt, ...batch } = decoded.value;
      const created = Date.parse(createdAt);
      if (Number.isNaN(created)) continue;
      batches.push({ ...batch, refNames: refNamesJson, createdAt: created });
    }
    return batches;
  });

  // Bounded by MAX_PICKS, so one read serves any number of branches without an IN list that
  // could pass SQLite's variable limit.
  const readPicks = sql<{ readonly refName: string }>`
    SELECT ref_name AS "refName" FROM atelier_plugin_ref_picks
  `.pipe(Effect.map((rows) => new Set(rows.map((row) => row.refName))));

  // Untraced: it runs inside the pick and expire spans.
  const close = Effect.fnUntraced(function* (
    batches: ReadonlyArray<RefBatch>,
    closing: ReadonlyArray<RefBatch>,
  ) {
    if (closing.length === 0) return [];
    const picked = yield* readPicks;
    yield* sql`DELETE FROM atelier_plugin_ref_batches WHERE ${sql.in(
      "id",
      closing.map((batch) => batch.id),
    )}`;
    return forgettableRefs(closing, batches, picked);
  });

  return PluginRefBatches.of({
    record: Effect.fn("PluginRefBatches.record")(function* (batch) {
      if (batch.refNames.length === 0) return;
      const createdAt = DateTime.formatIso(yield* DateTime.now);
      const refNamesJson = yield* encodeRefNames(batch.refNames).pipe(Effect.orDie);
      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`
            INSERT INTO atelier_plugin_ref_batches (repository_root, cwd, ref_names_json, created_at)
            VALUES (${batch.root}, ${batch.cwd}, ${refNamesJson}, ${createdAt})
          `;
          yield* sql`
            DELETE FROM atelier_plugin_ref_batches WHERE id NOT IN (
              SELECT id FROM atelier_plugin_ref_batches ORDER BY id DESC LIMIT ${MAX_BATCHES}
            )
          `;
        }),
      );
    }),
    pick: Effect.fn("PluginRefBatches.pick")(function* (refName) {
      const pickedAt = DateTime.formatIso(yield* DateTime.now);
      return yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`
            INSERT OR REPLACE INTO atelier_plugin_ref_picks (ref_name, picked_at)
            VALUES (${refName}, ${pickedAt})
          `;
          yield* sql`
            DELETE FROM atelier_plugin_ref_picks WHERE ref_name NOT IN (
              SELECT ref_name FROM atelier_plugin_ref_picks
              ORDER BY picked_at DESC, rowid DESC LIMIT ${MAX_PICKS}
            )
          `;
          const batches = yield* readBatches;
          return yield* close(
            batches,
            batches.filter((batch) => batch.refNames.includes(refName)),
          );
        }),
      );
    }),
    expire: Effect.fn("PluginRefBatches.expire")(function* () {
      const cutoff = DateTime.toEpochMillis(yield* DateTime.now) - Duration.toMillis(REF_BATCH_TTL);
      return yield* sql.withTransaction(
        Effect.gen(function* () {
          const batches = yield* readBatches;
          return yield* close(
            batches,
            batches.filter((batch) => !(batch.createdAt > cutoff)),
          );
        }),
      );
    }),
    retained: Effect.fn("PluginRefBatches.retained")(function* (group) {
      const picked = yield* readPicks;
      const held = heldByRoot(yield* readBatches).get(group.root);
      return group.refNames.filter((name) => !picked.has(name) && !held?.has(name));
    }),
  });
});

export const layer = Layer.effect(PluginRefBatches, make);
