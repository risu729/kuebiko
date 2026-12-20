import { afterEach, describe } from "bun:test";

import {
  assertCapturedApi,
  assertCapturedDownload,
  assertCapturedEventSourceMessages,
  assertCapturedRawHeaders,
  assertCapturedStorageChanges,
  assertCapturedStorageSnapshot,
  assertCapturedWebSocketFrames,
  assertNetLog,
  assertRunSummary,
  readCapturedBodies,
  readNetLog,
} from "./assertions";
import {
  cleanupRuns,
  closeContext,
  findCapturedApiRecord,
  findDownloads,
  findEventSourceMessages,
  findStorageChanges,
  findWebSocketFrames,
  loadPageAndWaitForCapture,
  maybeBrowserIt,
  startContext,
  waitForStorageWrites,
} from "./cdp-fixture";
import type { TestContext } from "./cdp-fixture";
import { DOWNLOAD_CSV } from "./fixture-server";

const BROWSER_E2E_TIMEOUT_MS = 30_000;

const assertCapturedTraffic = async (context: TestContext, pageOrigin: string): Promise<void> => {
  const metadata = await findCapturedApiRecord(context.captureDirectory);
  assertCapturedApi(metadata, await readCapturedBodies(context.captureDirectory, metadata));
  assertCapturedRawHeaders(metadata);
  assertCapturedWebSocketFrames(
    await findWebSocketFrames(context.captureDirectory),
    `ws://127.0.0.1:${context.fixtureServer.port}/socket`,
  );
  assertCapturedEventSourceMessages(
    await findEventSourceMessages(context.captureDirectory),
    `http://127.0.0.1:${context.fixtureServer.port}/events`,
  );
  await assertCapturedDownload(await findDownloads(context.captureDirectory), {
    captureDirectory: context.captureDirectory,
    contents: DOWNLOAD_CSV,
    url: `http://127.0.0.1:${context.fixtureServer.port}/statement.csv`,
  });
  assertCapturedStorageChanges(await findStorageChanges(context.captureDirectory), pageOrigin);
};

// Everything the run only produces once it has shut down: the snapshot file, the
// Summary the logger prints last, and the NetLog Chrome finalizes on exit.
const assertShutdownOutputs = async (context: TestContext, pageOrigin: string): Promise<void> => {
  const summaryOutput = await context.loggerStdout.completed;
  await assertCapturedStorageSnapshot(context.captureDirectory, pageOrigin, summaryOutput);
  assertRunSummary(summaryOutput);
  assertNetLog(await readNetLog(context.netLogPath));
};

describe("CDP launch-mode browser e2e", () => {
  afterEach(cleanupRuns);

  maybeBrowserIt(
    "captures localhost payloads and writes Chromium NetLog from the CLI",
    async () => {
      const context = await startContext();
      // The fixture server reports no port once it is stopped in closeContext.
      const pageOrigin = `http://127.0.0.1:${context.fixtureServer.port}`;

      try {
        await loadPageAndWaitForCapture(context);
        await assertCapturedTraffic(context, pageOrigin);
        // The snapshot is taken during shutdown, so the writes must land first.
        await waitForStorageWrites(context.captureDirectory);
      } finally {
        await closeContext(context);
      }

      await assertShutdownOutputs(context, pageOrigin);
    },
    BROWSER_E2E_TIMEOUT_MS,
  );
});
