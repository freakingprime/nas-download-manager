import offscreenDocumentPath from "url:../../html/offscreen.html";

import {
  ChromeGlobal,
  OFFSCREEN_FETCH_TARGET,
  OffscreenFetchRequest,
  OffscreenFetchResponse,
  getChromeApi,
  serializeFormData,
} from "../common/apis/synology/offscreenProtocol";
import {
  BadResponseError,
  NetworkError,
  TimeoutError,
  setFetchFallback,
} from "../common/apis/synology/shared";
import { SessionState } from "../common/state/SessionState";

export function canUseOffscreenFetch(): boolean {
  const chromeApi = getChromeApi();
  return (
    typeof window === "undefined" &&
    typeof chromeApi?.offscreen?.createDocument === "function" &&
    typeof chromeApi?.runtime?.sendMessage === "function"
  );
}

function resolveOffscreenDocumentUrl(chromeApi: ChromeGlobal): string {
  if (/^[a-z-]+:\/\//i.test(offscreenDocumentPath)) {
    return offscreenDocumentPath;
  }
  const normalizedPath = offscreenDocumentPath.replace(/^\.?\//, "");
  if (typeof chromeApi.runtime?.getURL === "function") {
    return chromeApi.runtime.getURL(normalizedPath);
  }
  return normalizedPath;
}

let creatingOffscreenDocument: Promise<void> | undefined;
let preferOffscreenCache: boolean | undefined;

export function resetOffscreenFetchStateForTests(): void {
  creatingOffscreenDocument = undefined;
  preferOffscreenCache = undefined;
}

export async function isOffscreenFetchPreferred(): Promise<boolean> {
  if (preferOffscreenCache !== undefined) {
    return preferOffscreenCache;
  }
  try {
    if (typeof browser !== "undefined" && browser.storage?.session != null) {
      const state = await SessionState.get();
      preferOffscreenCache = Boolean(state.preferOffscreenFetch);
      return preferOffscreenCache;
    }
  } catch {
    // Ignore storage read errors; default to native fetch first.
  }
  return false;
}

export async function markOffscreenFetchPreferred(): Promise<void> {
  preferOffscreenCache = true;
  try {
    if (typeof browser !== "undefined" && browser.storage?.session != null) {
      await SessionState.set({ preferOffscreenFetch: true });
    }
  } catch {
    // Best-effort persistence; the in-memory flag is already updated.
  }
}

async function hasOffscreenDocument(
  chromeApi: ChromeGlobal,
  offscreenUrl: string,
): Promise<boolean> {
  if (typeof chromeApi.runtime?.getContexts !== "function") {
    return false;
  }
  const contexts = await chromeApi.runtime.getContexts({
    contextTypes: ["OFFSCREEN_DOCUMENT"],
    documentUrls: [offscreenUrl],
  });
  return contexts.length > 0;
}

async function ensureOffscreenDocument(chromeApi: ChromeGlobal): Promise<void> {
  const offscreenUrl = resolveOffscreenDocumentUrl(chromeApi);
  if (await hasOffscreenDocument(chromeApi, offscreenUrl)) {
    return;
  }

  if (creatingOffscreenDocument != null) {
    await creatingOffscreenDocument;
    return;
  }

  creatingOffscreenDocument = (async () => {
    try {
      await chromeApi.offscreen!.createDocument({
        url: offscreenUrl,
        reasons: ["DOM_PARSER"],
        justification:
          "Perform HTTPS requests to Synology NAS in a document context so browser-accepted self-signed certificates continue working after the MV3 service worker wakes from idle.",
      });
    } catch (e) {
      // Another wake/call may have created the document concurrently.
      if (!(e instanceof Error && /single offscreen document/i.test(e.message))) {
        throw e;
      }
    } finally {
      creatingOffscreenDocument = undefined;
    }
  })();

  await creatingOffscreenDocument;
}

function isMissingReceiverError(error: unknown): boolean {
  return (
    error instanceof Error &&
    /receiving end does not exist|message port closed/i.test(error.message)
  );
}

export async function sendOffscreenFetch(
  request: Omit<OffscreenFetchRequest, "target">,
): Promise<OffscreenFetchResponse> {
  const chromeApi = getChromeApi();
  if (!chromeApi?.offscreen || !chromeApi?.runtime) {
    return { ok: false, errorType: "network" };
  }

  const message: OffscreenFetchRequest = {
    target: OFFSCREEN_FETCH_TARGET,
    ...request,
  };

  await ensureOffscreenDocument(chromeApi);

  try {
    const response = await chromeApi.runtime.sendMessage<OffscreenFetchResponse | undefined>(
      message,
    );
    if (response != null) {
      return response;
    }
  } catch (e) {
    if (!isMissingReceiverError(e)) {
      throw e;
    }
  }

  // Retry once in case the offscreen document closed or finished loading right as we messaged it.
  await ensureOffscreenDocument(chromeApi);
  const retryResponse = await chromeApi.runtime.sendMessage<OffscreenFetchResponse | undefined>(
    message,
  );
  if (retryResponse == null) {
    return { ok: false, errorType: "network" };
  }
  return retryResponse;
}

export async function executeOffscreenFetch(
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<unknown> {
  const method = init.method === "POST" ? "POST" : "GET";
  const formEntries =
    method === "POST" && init.body instanceof FormData
      ? await serializeFormData(init.body)
      : undefined;

  const response = await sendOffscreenFetch({
    url,
    method,
    formEntries,
    timeoutMs,
  });

  if (response.ok) {
    return response.data;
  }

  switch (response.errorType) {
    case "bad-response":
      throw new BadResponseError(
        new Response(null, { status: response.status, statusText: response.statusText }),
      );
    case "timeout":
      throw new TimeoutError();
    case "network":
      throw new NetworkError();
    case "unknown":
      throw new Error(response.message);
  }
}

export function registerOffscreenFetchFallback(): void {
  if (!canUseOffscreenFetch()) {
    return;
  }

  setFetchFallback({
    isPreferred: isOffscreenFetchPreferred,
    markPreferred: markOffscreenFetchPreferred,
    fetchJson: executeOffscreenFetch,
  });
}
