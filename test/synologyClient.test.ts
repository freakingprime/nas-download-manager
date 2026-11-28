import {
  ConnectionFailure,
  LoginFailure,
  SessionName,
  SynologyClient,
  SynologyLoginParameters,
  SynologyLoginResult,
} from "../src/common/apis/synology";
import { setFetchFallback } from "../src/common/apis/synology/shared";

const LOGIN_PARAMS: SynologyLoginParameters = {
  baseUrl: "https://192.168.1.10:5001",
  username: "admin",
  password: "secret",
  session: SessionName.DownloadStation,
};

function makeJsonResponse(body: object): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

describe("SynologyClient", () => {
  const originalFetch = globalThis.fetch;
  const originalPermissions = globalThis.browser.permissions;

  beforeEach(() => {
    setFetchFallback(undefined);
    Object.assign(globalThis.browser, {
      permissions: {
        contains: jest.fn(async () => true),
      },
    });
  });

  afterAll(() => {
    globalThis.fetch = originalFetch;
    Object.assign(globalThis.browser, { permissions: originalPermissions });
  });

  describe("LoginFailure.requiresUserIntervention", () => {
    it("treats transient network/certificate failures as recoverable without manual re-login", () => {
      expect(
        LoginFailure.requiresUserIntervention({
          type: "probable-wrong-url-or-no-connection-or-cert-error",
        }),
      ).toBe(false);
      expect(LoginFailure.requiresUserIntervention({ type: "timeout" })).toBe(false);
      expect(LoginFailure.requiresUserIntervention({ type: "unknown" })).toBe(false);
    });

    it("still requires user intervention for configuration, protocol, permission, and credential errors", () => {
      expect(
        LoginFailure.requiresUserIntervention({ type: "missing-config", which: "password" }),
      ).toBe(true);
      expect(LoginFailure.requiresUserIntervention({ type: "probable-wrong-protocol" })).toBe(true);
      expect(LoginFailure.requiresUserIntervention({ type: "missing-host-permission" })).toBe(true);
      expect(LoginFailure.requiresUserIntervention({ type: "internal-error" })).toBe(true);
      expect(
        LoginFailure.requiresUserIntervention({
          success: false,
          meta: { apiGroup: "Auth", method: "login", version: 3 },
          error: { code: 400 },
        }),
      ).toBe(true);
    });
  });

  it("does not permanently cache transient network/cert login failures and recovers automatically", async () => {
    let storedAuth: SynologyLoginResult | undefined;
    const onAuthChange = jest.fn(async (_key, auth: SynologyLoginResult | undefined) => {
      storedAuth = auth;
    });

    const client = new SynologyClient(
      async () => LOGIN_PARAMS,
      async () => storedAuth,
      onAuthChange,
    );

    // First attempt fails with a Chrome NetworkError (e.g. cert or temporary disconnect).
    const fetchMock = jest
      .fn()
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      // Second attempt: login succeeds, then Task.List succeeds.
      .mockResolvedValueOnce(makeJsonResponse({ success: true, data: { sid: "sid-123" } }))
      .mockResolvedValueOnce(
        makeJsonResponse({ success: true, data: { tasks: [], total: 0, offset: 0 } }),
      );
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const firstResult = await client.DownloadStation.Task.List();
    expect(ConnectionFailure.is(firstResult as any)).toBe(true);
    expect(firstResult).toEqual({ type: "probable-wrong-url-or-no-connection-or-cert-error" });
    // Failure was NOT cached into storedAuth, and did not double-hit the NAS during a single call.
    expect(storedAuth).toBeUndefined();
    expect(onAuthChange).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Subsequent poll automatically retries login and succeeds without user re-login.
    const secondResult = await client.DownloadStation.Task.List();
    expect(secondResult).toMatchObject({ success: true, data: { tasks: [] } });
    expect(storedAuth).toEqual({ sid: "sid-123" });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("still caches invalid-credential login failures so it does not lock out the account", async () => {
    let storedAuth: SynologyLoginResult | undefined;
    const client = new SynologyClient(
      async () => LOGIN_PARAMS,
      async () => storedAuth,
      async (_key, auth) => {
        storedAuth = auth;
      },
    );

    const fetchMock = jest
      .fn()
      .mockResolvedValueOnce(makeJsonResponse({ success: false, error: { code: 400 } }));
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const first = await client.DownloadStation.Task.List();
    expect(first).toMatchObject({ success: false, error: { code: 400 } });
    expect(storedAuth).toMatchObject({ success: false, error: { code: 400 } });

    // Next request returns cached auth failure without hitting the NAS again.
    const second = await client.DownloadStation.Task.List();
    expect(second).toMatchObject({ success: false, error: { code: 400 } });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("automatically re-authenticates when DSM reports an expired session (error 106/119)", async () => {
    let storedAuth: SynologyLoginResult | undefined = { sid: "expired-sid" };
    const client = new SynologyClient(
      async () => LOGIN_PARAMS,
      async () => storedAuth,
      async (_key, auth) => {
        storedAuth = auth;
      },
    );

    const fetchMock = jest
      .fn()
      .mockResolvedValueOnce(makeJsonResponse({ success: false, error: { code: 106 } }))
      .mockResolvedValueOnce(makeJsonResponse({ success: true, data: { sid: "fresh-sid" } }))
      .mockResolvedValueOnce(
        makeJsonResponse({ success: true, data: { tasks: [], total: 0, offset: 0 } }),
      );
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const result = await client.DownloadStation.Task.List();
    expect(result).toMatchObject({ success: true, data: { tasks: [] } });
    expect(storedAuth).toEqual({ sid: "fresh-sid" });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });
});
