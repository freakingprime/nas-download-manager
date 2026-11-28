import {
  canUseOffscreenFetch,
  executeOffscreenFetch,
  registerOffscreenFetchFallback,
  resetOffscreenFetchStateForTests,
} from "../src/background/offscreenFetch";
import {
  ChromeGlobal,
  OFFSCREEN_FETCH_TARGET,
  OffscreenFetchRequest,
  OffscreenFetchResponse,
  deserializeFormData,
  isOffscreenFetchRequest,
  serializeFormData,
} from "../src/common/apis/synology/offscreenProtocol";
import {
  BadResponseError,
  NetworkError,
  TimeoutError,
  get,
  post,
  setFetchFallback,
} from "../src/common/apis/synology/shared";

describe("offscreen fetch fallback", () => {
  const originalFetch = globalThis.fetch;
  const originalChrome = (globalThis as { chrome?: ChromeGlobal }).chrome;
  const originalStorage = globalThis.browser.storage;

  beforeEach(() => {
    resetOffscreenFetchStateForTests();
    setFetchFallback(undefined);
    delete (globalThis as { chrome?: ChromeGlobal }).chrome;
    Object.assign(globalThis.browser, { storage: undefined });
  });

  afterAll(() => {
    globalThis.fetch = originalFetch;
    if (originalChrome === undefined) {
      delete (globalThis as { chrome?: ChromeGlobal }).chrome;
    } else {
      (globalThis as { chrome?: ChromeGlobal }).chrome = originalChrome;
    }
    Object.assign(globalThis.browser, { storage: originalStorage });
    setFetchFallback(undefined);
  });

  describe("offscreenProtocol", () => {
    it("identifies offscreen fetch requests", () => {
      expect(
        isOffscreenFetchRequest({
          target: OFFSCREEN_FETCH_TARGET,
          url: "https://nas:5001/webapi/auth.cgi",
          method: "GET",
          timeoutMs: 1000,
        }),
      ).toBe(true);
      expect(isOffscreenFetchRequest({ type: "fetch-tasks" })).toBe(false);
      expect(isOffscreenFetchRequest(null)).toBe(false);
    });

    it("round-trips FormData strings and binary blobs in exact order", async () => {
      const formData = new FormData();
      formData.append("api", "SYNO.DownloadStation2.Task");
      formData.append("method", "create");
      formData.append("version", "2");
      const binaryPayload = new Uint8Array([0, 1, 2, 127, 128, 254, 255]);
      formData.append(
        "torrent",
        new Blob([binaryPayload], { type: "application/x-bittorrent" }),
        "ubuntu.torrent",
      );

      const serialized = await serializeFormData(formData);
      const restored = deserializeFormData(serialized);
      const entries = Array.from(restored.entries());

      expect(entries.map(([key]) => key)).toEqual(["api", "method", "version", "torrent"]);
      expect(entries[0][1]).toBe("SYNO.DownloadStation2.Task");
      expect(entries[1][1]).toBe("create");
      expect(entries[2][1]).toBe("2");

      const restoredFile = entries[3][1];
      expect(restoredFile).toBeInstanceOf(File);
      expect((restoredFile as File).name).toBe("ubuntu.torrent");
      expect((restoredFile as File).type).toBe("application/x-bittorrent");
      expect(new Uint8Array(await (restoredFile as File).arrayBuffer())).toEqual(binaryPayload);
    });
  });

  describe("service worker fallback lifecycle", () => {
    function installMockChrome(sendMessageImpl: jest.Mock) {
      const contexts: Array<{ documentUrl?: string }> = [];
      const createDocument = jest.fn(async ({ url }: { url: string }) => {
        contexts.push({ documentUrl: url });
      });
      const getContexts = jest.fn(async () => [...contexts]);
      const getURL = jest.fn((path: string) => `chrome-extension://ext-id/${path}`);

      (globalThis as { chrome?: ChromeGlobal }).chrome = {
        offscreen: { createDocument },
        runtime: {
          getURL,
          getContexts,
          sendMessage: sendMessageImpl,
        },
      };

      const sessionStore: Record<string, unknown> = {};
      Object.assign(globalThis.browser, {
        storage: {
          session: {
            get: jest.fn(async () => ({ ...sessionStore })),
            set: jest.fn(async (values: Record<string, unknown>) => {
              Object.assign(sessionStore, values);
            }),
          },
        },
      });

      return { createDocument, getContexts, getURL, sessionStore };
    }

    it("falls back to offscreen on Chrome NetworkError and prefers offscreen afterwards", async () => {
      const fetchMock = jest.fn(async () => {
        throw new TypeError("Failed to fetch");
      });
      globalThis.fetch = fetchMock as unknown as typeof fetch;

      const sendMessage = jest.fn(
        async (_msg: OffscreenFetchRequest): Promise<OffscreenFetchResponse> => ({
          ok: true,
          data: { success: true, data: { tasks: [] } },
        }),
      );
      const { createDocument, sessionStore } = installMockChrome(sendMessage);

      expect(canUseOffscreenFetch()).toBe(true);
      registerOffscreenFetchFallback();

      const first = await get("https://192.168.1.10:5001", "DownloadStation/task", {
        api: "SYNO.DownloadStation.Task",
        version: 1,
        method: "list",
        sid: "abc",
        meta: { apiGroup: "DownloadStation" },
      });

      expect(first.success).toBe(true);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(createDocument).toHaveBeenCalledTimes(1);
      expect(sendMessage).toHaveBeenCalledTimes(1);
      expect(sessionStore.preferOffscreenFetch).toBe(true);

      // Second request should go straight to offscreen without failing native fetch again or
      // recreating the already-open offscreen document.
      const second = await get("https://192.168.1.10:5001", "DownloadStation/task", {
        api: "SYNO.DownloadStation.Task",
        version: 1,
        method: "list",
        sid: "abc",
        meta: { apiGroup: "DownloadStation" },
      });

      expect(second.success).toBe(true);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(createDocument).toHaveBeenCalledTimes(1);
      expect(sendMessage).toHaveBeenCalledTimes(2);
    });

    it("forwards POST FormData payloads through offscreen fallback", async () => {
      globalThis.fetch = jest.fn(async () => {
        throw new TypeError("Failed to fetch");
      }) as unknown as typeof fetch;

      const sendMessage = jest.fn(
        async (msg: OffscreenFetchRequest): Promise<OffscreenFetchResponse> => {
          expect(msg.method).toBe("POST");
          expect(msg.formEntries).toBeDefined();
          const restored = deserializeFormData(msg.formEntries!);
          expect(restored.get("api")).toBe("SYNO.DownloadStation.Task");
          expect((restored.get("file") as File).name).toBe("test.torrent");
          return { ok: true, data: { success: true, data: {} } };
        },
      );
      installMockChrome(sendMessage);
      registerOffscreenFetchFallback();

      const response = await post("https://192.168.1.10:5001", "DownloadStation/task", {
        api: "SYNO.DownloadStation.Task",
        version: 1,
        method: "create",
        sid: "abc",
        file: {
          content: new Blob(["torrent-bytes"], { type: "application/x-bittorrent" }),
          filename: "test.torrent",
        },
        meta: { apiGroup: "DownloadStation" },
      });

      expect(response.success).toBe(true);
      expect(sendMessage).toHaveBeenCalledTimes(1);
    });

    it("does not mark offscreen preferred when offscreen fetch also fails with NetworkError", async () => {
      globalThis.fetch = jest.fn(async () => {
        throw new TypeError("Failed to fetch");
      }) as unknown as typeof fetch;

      const sendMessage = jest.fn(async (): Promise<OffscreenFetchResponse> => ({
        ok: false,
        errorType: "network",
      }));
      const { sessionStore } = installMockChrome(sendMessage);
      registerOffscreenFetchFallback();

      await expect(
        get("https://192.168.1.10:5001", "auth", {
          api: "SYNO.API.Auth",
          version: 3,
          method: "login",
          meta: { apiGroup: "Auth" },
        }),
      ).rejects.toBeInstanceOf(NetworkError);

      expect(sessionStore.preferOffscreenFetch).toBeUndefined();
    });

    it("retries once if offscreen document receiver is momentarily unavailable", async () => {
      const sendMessage = jest
        .fn()
        .mockRejectedValueOnce(
          new Error("Could not establish connection. Receiving end does not exist."),
        )
        .mockResolvedValueOnce({ ok: true, data: { success: true, data: {} } });

      installMockChrome(sendMessage);

      const data = await executeOffscreenFetch(
        "https://192.168.1.10:5001/webapi/auth.cgi",
        { method: "GET" },
        5000,
      );

      expect(data).toEqual({ success: true, data: {} });
      expect(sendMessage).toHaveBeenCalledTimes(2);
    });

    it("maps offscreen error responses to matching error types", async () => {
      const sendMessage = jest
        .fn()
        .mockResolvedValueOnce({
          ok: false,
          errorType: "bad-response",
          status: 400,
          statusText: "Bad Request",
        } satisfies OffscreenFetchResponse)
        .mockResolvedValueOnce({
          ok: false,
          errorType: "timeout",
        } satisfies OffscreenFetchResponse);

      installMockChrome(sendMessage);

      await expect(
        executeOffscreenFetch("https://192.168.1.10:5001/webapi/auth.cgi", { method: "GET" }, 5000),
      ).rejects.toSatisfy(
        (e: unknown) => e instanceof BadResponseError && e.response.status === 400,
      );

      await expect(
        executeOffscreenFetch("https://192.168.1.10:5001/webapi/auth.cgi", { method: "GET" }, 5000),
      ).rejects.toBeInstanceOf(TimeoutError);
    });
  });
});
