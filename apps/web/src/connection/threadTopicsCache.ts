import { ThreadTopicsCacheStore } from "@t3tools/client-runtime/state/thread-topics";
import type { EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

// Atelier fork: a database of its own, so its versions never collide with upstream's
// connection-runtime database.
const DATABASE_NAME = "t3code-atelier:client-cache";
const DATABASE_VERSION = 1;
const THREAD_TOPICS_STORE_NAME = "thread-topics";
let database: Promise<IDBDatabase> | undefined;

function openDatabase() {
  if (database) return database;
  const opening = new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DATABASE_NAME, DATABASE_VERSION);
    request.addEventListener("upgradeneeded", () => {
      if (!request.result.objectStoreNames.contains(THREAD_TOPICS_STORE_NAME)) {
        request.result.createObjectStore(THREAD_TOPICS_STORE_NAME);
      }
    });
    request.addEventListener("success", () => {
      const opened = request.result;
      const forget = () => {
        if (database === opening) database = undefined;
      };
      // Another tab's upgrade waits for this connection to close; a browser-closed one reopens.
      opened.addEventListener("versionchange", () => {
        opened.close();
        forget();
      });
      opened.addEventListener("close", forget);
      resolve(opened);
    });
    request.addEventListener("error", () => reject(request.error));
    request.addEventListener("blocked", () => reject(new Error("The Atelier cache is blocked.")));
  }).catch((cause: unknown) => {
    if (database === opening) database = undefined;
    throw cause;
  });
  database = opening;
  return opening;
}

class ThreadTopicsCacheError extends Schema.TaggedError<ThreadTopicsCacheError>()(
  "ThreadTopicsCacheError",
  { cause: Schema.Defect() },
) {}

function inStore<A>(mode: IDBTransactionMode, use: (store: IDBObjectStore) => IDBRequest<A>) {
  return Effect.tryPromise({
    try: async () => {
      const transaction = (await openDatabase()).transaction(THREAD_TOPICS_STORE_NAME, mode);
      const request = use(transaction.objectStore(THREAD_TOPICS_STORE_NAME));
      await new Promise<void>((resolve, reject) => {
        transaction.addEventListener("complete", () => resolve());
        transaction.addEventListener("abort", () => reject(transaction.error));
        transaction.addEventListener("error", () => reject(transaction.error));
      });
      return request.result;
    },
    catch: (cause) => new ThreadTopicsCacheError({ cause }),
  });
}

export const threadTopicsCacheStore: NonNullable<typeof ThreadTopicsCacheStore.Service> = {
  load: (environmentId) =>
    inStore("readonly", (store) => store.get(environmentId)).pipe(
      Effect.map((stored: unknown) =>
        typeof stored === "string" ? Option.some(stored) : Option.none(),
      ),
      Effect.catch(() => Effect.succeedNone),
      Effect.withSpan("ThreadTopicsCacheStore.load"),
    ),
  save: (environmentId, payload) =>
    inStore("readwrite", (store) => store.put(payload, environmentId)).pipe(
      Effect.asVoid,
      Effect.catch(() => Effect.logWarning("Could not save cached thread topics.")),
      Effect.withSpan("ThreadTopicsCacheStore.save"),
    ),
};

export function clearThreadTopicsCache(environmentId: EnvironmentId) {
  return inStore("readwrite", (store) => store.delete(environmentId)).pipe(
    Effect.asVoid,
    Effect.catch(() => Effect.logWarning("Could not clear cached thread topics.")),
  );
}
