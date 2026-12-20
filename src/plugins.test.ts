import { describe, expect, it, mock } from "bun:test";
import type { Mock } from "bun:test";
import { mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { createPluginHost } from "./plugins";
import type { HookEvent } from "./plugins";
import type {
  BodySaveResult,
  DownloadRecord,
  ErrorRecord,
  EventSourceMessageRecord,
  LoggerStorage,
  RequestBodySaveResult,
  RequestState,
  WebSocketFrameRecord,
} from "./types";

const packageEntryUrl = pathToFileURL(join(process.cwd(), "src/index.ts")).href;

const createResponseEvent = (runDirectory: string): HookEvent => ({
  event: "response.completed",
  request: {
    method: "GET",
    requestId: "request-1",
    sessionId: "session-1",
    url: "https://example.test/api",
  },
  response: {
    bodyFile: "bodies/response.json",
    bodyLength: 11,
    bodySaved: true,
    bodySha256: "hash",
    mimeType: "application/json",
    status: 200,
  },
  run: {
    runDirectory,
    runTimestamp: "2026-07-06T12:34:56Z",
  },
  target: {
    targetId: "target-1",
    targetType: "page",
    targetUrl: "https://example.test",
  },
  timestamp: "2026-07-06T12:34:57Z",
  version: 1,
});

const createStorage = (runDirectory: string): LoggerStorage & { errors: ErrorRecord[] } => {
  const errors: ErrorRecord[] = [];

  return {
    close: mock(() => Promise.resolve()),
    errors,
    recordBody: mock((): Promise<BodySaveResult & { base64Encoded: boolean }> =>
      Promise.resolve({ base64Encoded: false, bodySaved: true }),
    ),
    recordBodyBytes: mock((): Promise<BodySaveResult> => Promise.resolve({ bodySaved: true })),
    recordCompletedResponse: mock(() => Promise.resolve()),
    recordDownload: mock((download: DownloadRecord) => Promise.resolve(download)),
    recordError: mock((error) => {
      errors.push(error);
      return Promise.resolve();
    }),
    recordEventSourceMessage: mock((_message: EventSourceMessageRecord) => Promise.resolve()),
    recordRequestBody: mock((_state: RequestState): Promise<RequestBodySaveResult> =>
      Promise.resolve({ bodySaved: true, source: "requestWillBeSent" }),
    ),
    recordStorageChange: mock(() => Promise.resolve()),
    recordStorageSnapshot: mock(() => Promise.resolve("storage-snapshot.json")),
    recordWebSocketFrame: mock((_frame: WebSocketFrameRecord) => Promise.resolve()),
    runDirectory,
    runTimestamp: "2026-07-06T12:34:56Z",
  };
};

describe("createPluginHost", () => {
  it("loads a TS plugin and publishes path-based response events", async () => {
    const dir = await mkdtemp(join(tmpdir(), "kuebiko-plugin-"));
    const runDirectory = join(dir, "run");
    await Bun.write(
      join(dir, "config.ts"),
      `import { defineConfig } from ${JSON.stringify(packageEntryUrl)};

export default defineConfig({
      plugins: [{ module: "./json-api-mirror.ts" }]
    });`,
    );
    await Bun.write(
      join(dir, "json-api-mirror.ts"),
      `
      import { mkdir } from "node:fs/promises";
      import { dirname } from "node:path";
      import type { LoggerPlugin } from "kuebiko";

      export default {
        id: "json-api-mirror",
        name: "JSON API Mirror",
        version: "0.1.0",
        events: ["response.completed"],
        async onEvent(event, ctx) {
          if (event.event !== "response.completed") return;
          const source = ctx.resolveRunPath(event.response.bodyFile);
          const output = ctx.resolvePluginPath("last.json");
          await mkdir(dirname(output), { recursive: true });
          await Bun.write(output, Bun.file(source));
        },
      } satisfies LoggerPlugin;
    `,
    );
    await mkdir(join(runDirectory, "bodies"), { recursive: true });
    await Bun.write(join(runDirectory, "bodies", "response.json"), `{"ok":true}`);

    const storage = createStorage(runDirectory);
    const host = await createPluginHost({
      configPath: join(dir, "config.ts"),
      disabled: false,
      storage,
      verbose: false,
    });

    await host.publish(createResponseEvent(runDirectory));
    await host.close();

    await expect(
      Bun.file(join(runDirectory, "plugins", "json-api-mirror", "last.json")).text(),
    ).resolves.toBe(`{"ok":true}`);
    expect(storage.errors).toEqual([]);
  });

  it("fails startup on duplicate plugin IDs", async () => {
    const dir = await mkdtemp(join(tmpdir(), "kuebiko-plugin-"));
    await Bun.write(
      join(dir, "config.ts"),
      `import { defineConfig } from ${JSON.stringify(packageEntryUrl)};

export default defineConfig({
      plugins: [
        { module: "./one.ts" },
        { module: "./two.ts" },
      ],
    });`,
    );
    const plugin = `export default {
      id: "duplicate-plugin",
      version: "0.1.0",
      events: ["response.completed"],
      onEvent() {},
    };`;
    await Bun.write(join(dir, "one.ts"), plugin);
    await Bun.write(join(dir, "two.ts"), plugin);

    await expect(
      createPluginHost({
        configPath: join(dir, "config.ts"),
        disabled: false,
        storage: createStorage(join(dir, "run")),
        verbose: false,
      }),
    ).rejects.toThrow("Duplicate plugin id: duplicate-plugin");
  });

  it("rejects zero timeout plugin config", async () => {
    const dir = await mkdtemp(join(tmpdir(), "kuebiko-plugin-"));
    await Bun.write(
      join(dir, "config.ts"),
      `import { defineConfig } from ${JSON.stringify(packageEntryUrl)};

export default defineConfig({
      plugins: [{ module: "./plugin.ts", timeoutMs: 0 }],
    });`,
    );
    await Bun.write(
      join(dir, "plugin.ts"),
      `export default {
      id: "timeout-plugin",
      version: "0.1.0",
      events: ["response.completed"],
      onEvent() {},
    };`,
    );

    await expect(
      createPluginHost({
        configPath: join(dir, "config.ts"),
        disabled: false,
        storage: createStorage(join(dir, "run")),
        verbose: false,
      }),
    ).rejects.toThrow();
  });

  // The drain promise is stored un-awaited until shutdown.
  // A rejection from the error record it writes used to take the process down first.
  // Whatever is still queued has to be delivered even when that happens while closing.
  it("keeps draining when the error record for a plugin failure cannot be written", async () => {
    const dir = await mkdtemp(join(tmpdir(), "kuebiko-plugin-"));
    const runDirectory = join(dir, "run");
    await Bun.write(
      join(dir, "config.ts"),
      `import { defineConfig } from ${JSON.stringify(packageEntryUrl)};

export default defineConfig({
      plugins: [{ module: "./failing.ts" }]
    });`,
    );
    await Bun.write(
      join(dir, "failing.ts"),
      `import { appendFile } from "node:fs/promises";

      export default {
        id: "failing-plugin",
        version: "0.1.0",
        events: ["response.completed"],
        async onEvent(event, ctx) {
          await appendFile(ctx.resolvePluginPath("calls.log"), "call\\n");
          throw new Error("plugin failed");
        },
      };`,
    );
    const storage = createStorage(runDirectory);
    const recordError = storage.recordError as Mock<LoggerStorage["recordError"]>;
    // An errors.ndjson that is no longer writable is what rejects here.
    recordError.mockImplementation(() => Promise.reject(new Error("write after end")));
    const host = await createPluginHost({
      configPath: join(dir, "config.ts"),
      disabled: false,
      storage,
      verbose: false,
    });
    const event = createResponseEvent(runDirectory);

    await host.publish(event);
    await host.publish(event);
    await expect(host.close()).resolves.toBeUndefined();

    // Both events reached the plugin: the second was still queued when the first failed.
    await expect(
      Bun.file(join(runDirectory, "plugins", "failing-plugin", "calls.log")).text(),
    ).resolves.toBe("call\ncall\n");
  });

  // One call is bounded by callWithTimeout, and nothing bounded the backlog behind it.
  // A full queue of slow calls held close() for queueSize times timeoutMs.
  // That is over an hour at the defaults, with the writers open and the summary unprinted.
  it("bounds the shutdown drain and records what its budget dropped", async () => {
    const dir = await mkdtemp(join(tmpdir(), "kuebiko-plugin-"));
    const runDirectory = join(dir, "run");
    await Bun.write(
      join(dir, "config.ts"),
      `import { defineConfig } from ${JSON.stringify(packageEntryUrl)};

export default defineConfig({
      plugins: [{ module: "./hanging.ts", queueSize: 20, timeoutMs: 100 }]
    });`,
    );
    await Bun.write(
      join(dir, "hanging.ts"),
      `export default {
      id: "hanging-plugin",
      version: "0.1.0",
      events: ["response.completed"],
      onEvent() {
        return new Promise(() => {});
      },
    };`,
    );
    const storage = createStorage(runDirectory);
    const host = await createPluginHost({
      configPath: join(dir, "config.ts"),
      disabled: false,
      storage,
      verbose: false,
    });
    const event = createResponseEvent(runDirectory);

    for (let index = 0; index < 20; index += 1) {
      await host.publish(event);
    }
    const started = Date.now();
    await host.close();

    // One budget for the whole backlog, not the 20 times timeoutMs it used to take.
    expect(Date.now() - started).toBeLessThan(1000);
    const dropped = storage.errors.find((error) => error.event === "Plugin.shutdownTimeout");
    expect(dropped?.pluginId).toBe("hanging-plugin");
    // Every call to this plugin runs the full 100ms before callWithTimeout ends it.
    // The 100ms budget fits two of them at the very most, and a slower machine fits one.
    // The drain shifts its first event before close() sets the budget, so one is taken.
    // That leaves 18 or 19 dropped, whatever the scheduling.
    const count = Number(
      /dropped (?<count>\d+) queued/u.exec(dropped?.error ?? "")?.groups?.["count"],
    );
    expect(count).toBeGreaterThan(17);
    expect(count).toBeLessThan(20);
  });

  // The drain checks the deadline before a call, and callWithTimeout bounded it separately.
  // A call starting just short of the deadline held close() for a whole timeout past it.
  // The budget is the wait a shutdown promises, so the in-flight call has to fit inside it.
  it("caps the in-flight drain call at what is left of the shutdown budget", async () => {
    const dir = await mkdtemp(join(tmpdir(), "kuebiko-plugin-"));
    const runDirectory = join(dir, "run");
    await Bun.write(
      join(dir, "config.ts"),
      `import { defineConfig } from ${JSON.stringify(packageEntryUrl)};

export default defineConfig({
      plugins: [{ module: "./late-hang.ts", queueSize: 20, timeoutMs: 1000 }]
    });`,
    );
    // The first call spends most of the budget, and the next one starts inside what is left.
    // That second call is the one that used to run its own full timeout past the deadline.
    await Bun.write(
      join(dir, "late-hang.ts"),
      `let calls = 0;

    export default {
      id: "late-hang-plugin",
      version: "0.1.0",
      events: ["response.completed"],
      onEvent() {
        calls += 1;
        if (calls === 1) {
          return Bun.sleep(700);
        }
        return new Promise(() => {});
      },
    };`,
    );
    const storage = createStorage(runDirectory);
    const host = await createPluginHost({
      configPath: join(dir, "config.ts"),
      disabled: false,
      storage,
      verbose: false,
    });
    const event = createResponseEvent(runDirectory);

    await host.publish(event);
    await host.publish(event);
    await host.publish(event);
    const started = Date.now();
    await host.close();

    // The budget is 1000ms, and the old bound was that plus another full 1000ms.
    expect(Date.now() - started).toBeLessThan(1400);
    expect(storage.errors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ event: "Plugin.onEvent", pluginId: "late-hang-plugin" }),
        expect.objectContaining({ event: "Plugin.shutdownTimeout", pluginId: "late-hang-plugin" }),
      ]),
    );
  });

  it("records plugin queue overflow and timeout errors without throwing", async () => {
    const dir = await mkdtemp(join(tmpdir(), "kuebiko-plugin-"));
    const runDirectory = join(dir, "run");
    await Bun.write(
      join(dir, "config.ts"),
      `import { defineConfig } from ${JSON.stringify(packageEntryUrl)};

export default defineConfig({
      plugins: [{ module: "./slow.ts", queueSize: 1, timeoutMs: 1 }]
    });`,
    );
    await Bun.write(
      join(dir, "slow.ts"),
      `export default {
      id: "slow-plugin",
      version: "0.1.0",
      events: ["response.completed"],
      onEvent() {
        return new Promise(() => {});
      },
    };`,
    );
    const storage = createStorage(runDirectory);
    const host = await createPluginHost({
      configPath: join(dir, "config.ts"),
      disabled: false,
      storage,
      verbose: false,
    });
    const event = createResponseEvent(runDirectory);

    await host.publish(event);
    await host.publish(event);
    await host.publish(event);
    await host.close();

    expect(storage.errors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ event: "Plugin.queueOverflow", pluginId: "slow-plugin" }),
        expect.objectContaining({ event: "Plugin.onEvent", pluginId: "slow-plugin" }),
      ]),
    );
  });
});
