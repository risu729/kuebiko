import type { ErrorRecord, StorageSnapshot, StorageSnapshotCounts } from "./types";

type EventCounts = Map<string, number>;

type CaptureSummary = {
  recordDownload: () => void;
  recordError: (record: ErrorRecord) => void;
  recordEventSourceMessage: () => void;
  recordRedirectHop: () => void;
  recordSavedRequestBody: (byteLength: number) => void;
  recordSavedResponseBody: (byteLength: number) => void;
  recordStorageChange: () => void;
  recordStorageSnapshot: (counts: StorageSnapshotCounts) => void;
  recordWebSocketFrame: () => void;
  // A record file that lost something, named after the writer that failed.
  // `stopped` says whether the file also stopped recording rather than only losing a line.
  recordWriterFailure: (name: string, stopped: boolean) => void;
  render: () => string;
};

const UNKNOWN_HOST = "unknown";
const MAX_ERROR_HOSTS = 20;

// Error records carry whatever URL the failing request had.
// That can be missing, relative, or a hostless scheme such as "data:".
const hostFromUrl = (url: string | undefined): string => {
  if (url === undefined) {
    return UNKNOWN_HOST;
  }

  const parsed = URL.parse(url);
  if (parsed === null || parsed.host === "") {
    return UNKNOWN_HOST;
  }

  return parsed.host;
};

// Plugin failures have no URL, so they would otherwise bury real hosts in "unknown".
const errorBucket = (record: ErrorRecord): string =>
  record.pluginId === undefined ? hostFromUrl(record.url) : `plugin:${record.pluginId}`;

const increment = (counts: EventCounts, key: string): void => {
  counts.set(key, (counts.get(key) ?? 0) + 1);
};

const totalCount = (counts: EventCounts): number =>
  [...counts.values()].reduce((total, count) => total + count, 0);

const renderHostLine = ([host, events]: [string, EventCounts]): string => {
  const byEvent = [...events.entries()]
    .toSorted(([leftEvent, leftCount], [rightEvent, rightCount]) =>
      leftCount === rightCount ? leftEvent.localeCompare(rightEvent) : rightCount - leftCount,
    )
    .map(([event, count]) => `${event}=${count}`)
    .join(" ");

  return `summary_errors host=${host} total=${totalCount(events)} ${byEvent}`;
};

const sortHosts = (entries: [string, EventCounts][]): [string, EventCounts][] =>
  entries.toSorted(([leftHost, leftEvents], [rightHost, rightEvents]) => {
    const leftTotal = totalCount(leftEvents);
    const rightTotal = totalCount(rightEvents);

    return leftTotal === rightTotal ? leftHost.localeCompare(rightHost) : rightTotal - leftTotal;
  });

const renderHostLines = (errorsByHost: Map<string, EventCounts>): string[] => {
  const hosts = sortHosts([...errorsByHost.entries()]);
  const lines = hosts.slice(0, MAX_ERROR_HOSTS).map((host) => renderHostLine(host));
  const remaining = hosts.slice(MAX_ERROR_HOSTS);
  if (remaining.length === 0) {
    return lines;
  }

  const remainingErrors = remaining.reduce((total, [, events]) => total + totalCount(events), 0);
  return [...lines, `summary_errors (${remaining.length} more hosts, ${remainingErrors} errors)`];
};

const webStorageItems = (origin: StorageSnapshot["origins"][number]): number =>
  Object.keys(origin.localStorage ?? {}).length + Object.keys(origin.sessionStorage ?? {}).length;

// Totals of a written snapshot, for the summary line and the plugin event alike.
// Both need the same numbers, and neither may carry the snapshot contents.
const countStorageSnapshot = (snapshot: StorageSnapshot): StorageSnapshotCounts => {
  const stores = snapshot.origins.flatMap((origin) =>
    origin.databases.flatMap((database) => database.objectStores),
  );
  return {
    cookies: snapshot.cookies.length,
    databases: snapshot.origins.reduce((total, origin) => total + origin.databases.length, 0),
    entries: stores.reduce((total, store) => total + store.entries.length, 0),
    items: snapshot.origins.reduce((total, origin) => total + webStorageItems(origin), 0),
    origins: snapshot.origins.length,
  };
};

// One tally keeps the counters together as more record kinds are captured.
// The failed writers ride along: they say which of those counts reached no file.
type RecordCounts = {
  downloads: number;
  errors: number;
  eventSourceMessages: number;
  // Record files that lost something, empty in a healthy run.
  // True means the file stopped recording; false means it lost a record and kept going.
  failedWriters: Map<string, boolean>;
  redirectHops: number;
  requestBodies: number;
  requestBytes: number;
  responseBodies: number;
  responseBytes: number;
  storageChanges: number;
  webSocketFrames: number;
};

// A failed writer means the run counted records that its file never received.
// The line is printed only when one failed, so a healthy run reads as before.
// `lost` is a file that missed a record and kept recording; `stopped` is one that did not.
const renderWriterFailures = (failed: Map<string, boolean>): string[] =>
  failed.size === 0
    ? []
    : [
        `summary_writers ${[...failed]
          .map(([name, stopped]) => `${name}=${stopped ? "stopped" : "lost"}`)
          .join(" ")}`,
      ];

// Saved bodies first, then the records that have no body of their own.
// Storage changes get a line of their own: the stream line is already at the width
// A terminal can hold, and both storage lines then read together.
// The snapshot line is printed only when one was taken, so a normal run is unchanged.
// The error total comes last, heading the per-host breakdown printed below it.
const renderTotals = (
  counts: RecordCounts,
  snapshot: StorageSnapshotCounts | undefined,
): string[] => [
  `summary responses=${counts.responseBodies} response_bytes=${counts.responseBytes} requests=${counts.requestBodies} request_bytes=${counts.requestBytes}`,
  `summary websocket_frames=${counts.webSocketFrames} eventsource_messages=${counts.eventSourceMessages} downloads=${counts.downloads} redirects=${counts.redirectHops}`,
  `summary storage_changes=${counts.storageChanges}`,
  ...(snapshot === undefined
    ? []
    : [
        `summary snapshot_origins=${snapshot.origins} cookies=${snapshot.cookies} items=${snapshot.items} databases=${snapshot.databases} entries=${snapshot.entries}`,
      ]),
  `summary errors=${counts.errors}`,
  ...renderWriterFailures(counts.failedWriters),
];

const createRecordCounts = (): RecordCounts => ({
  downloads: 0,
  errors: 0,
  eventSourceMessages: 0,
  failedWriters: new Map<string, boolean>(),
  redirectHops: 0,
  requestBodies: 0,
  requestBytes: 0,
  responseBodies: 0,
  responseBytes: 0,
  storageChanges: 0,
  webSocketFrames: 0,
});

// The recorders that only ever add to a tally, kept apart from the summary factory.
// What is left there is the state that is not a plain counter: the per-host error
// Buckets, the one snapshot, and the writers that failed.
const createCountRecorders = (
  counts: RecordCounts,
): Omit<
  CaptureSummary,
  "recordError" | "recordStorageSnapshot" | "recordWriterFailure" | "render"
> => ({
  // Every recorded download counts, canceled ones included: the record says which.
  recordDownload: (): void => {
    counts.downloads += 1;
  },
  // An SSE stream never finishes, so its messages reach no response total either.
  recordEventSourceMessage: (): void => {
    counts.eventSourceMessages += 1;
  },
  // Redirect hops carry no body, so they would otherwise miss every total.
  recordRedirectHop: (): void => {
    counts.redirectHops += 1;
  },
  recordSavedRequestBody: (byteLength: number): void => {
    counts.requestBodies += 1;
    counts.requestBytes += byteLength;
  },
  recordSavedResponseBody: (byteLength: number): void => {
    counts.responseBodies += 1;
    counts.responseBytes += byteLength;
  },
  // Every observed change, baselines included, so the count says how much the run
  // Watched rather than how many areas it ended up holding.
  recordStorageChange: (): void => {
    counts.storageChanges += 1;
  },
  recordWebSocketFrame: (): void => {
    counts.webSocketFrames += 1;
  },
});

const createCaptureSummary = (): CaptureSummary => {
  const errorsByHost = new Map<string, EventCounts>();
  // Left undefined until a snapshot is written, which only --snapshot-storage does.
  let snapshotCounts: StorageSnapshotCounts | undefined = undefined;
  const counts = createRecordCounts();

  return {
    ...createCountRecorders(counts),
    recordError: (record: ErrorRecord): void => {
      counts.errors += 1;
      const bucket = errorBucket(record);
      const events = errorsByHost.get(bucket) ?? new Map<string, number>();
      increment(events, record.event);
      errorsByHost.set(bucket, events);
    },
    // One snapshot per run, so a repeat replaces rather than accumulates.
    recordStorageSnapshot: (snapshot: StorageSnapshotCounts): void => {
      snapshotCounts = snapshot;
    },
    // One line per run whatever a writer failed on, so repeats do not accumulate.
    // A file reported both ways keeps the worse of the two.
    recordWriterFailure: (name: string, stopped: boolean): void => {
      counts.failedWriters.set(name, stopped || (counts.failedWriters.get(name) ?? false));
    },
    render: (): string =>
      [...renderTotals(counts, snapshotCounts), ...renderHostLines(errorsByHost)].join("\n"),
  };
};

export { countStorageSnapshot, createCaptureSummary, hostFromUrl };
export type { CaptureSummary };
