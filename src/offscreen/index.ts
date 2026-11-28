import {
  OffscreenFetchRequest,
  OffscreenFetchResponse,
  deserializeFormData,
  getChromeApi,
  isOffscreenFetchRequest,
} from "../common/apis/synology/offscreenProtocol";

async function handleOffscreenFetch(
  request: OffscreenFetchRequest,
): Promise<OffscreenFetchResponse> {
  const abortController = new AbortController();
  const timeoutTimer = setTimeout(() => {
    abortController.abort();
  }, request.timeoutMs);

  try {
    const init: RequestInit = {
      method: request.method,
      credentials: "omit",
      signal: abortController.signal,
    };

    if (request.method === "POST" && request.formEntries != null) {
      init.body = deserializeFormData(request.formEntries);
    }

    const response = await fetch(request.url, init);
    if (!response.ok) {
      return {
        ok: false,
        errorType: "bad-response",
        status: response.status,
        statusText: response.statusText,
      };
    }

    return {
      ok: true,
      data: await response.json(),
    };
  } catch (e) {
    if (e instanceof DOMException && e.name === "AbortError") {
      return { ok: false, errorType: "timeout" };
    } else if (e instanceof Error && /networkerror/i.test(e.message)) {
      return { ok: false, errorType: "network" };
    } else if (e instanceof TypeError && /failed to fetch/i.test(e.message)) {
      return { ok: false, errorType: "network" };
    } else {
      return {
        ok: false,
        errorType: "unknown",
        message: e instanceof Error ? e.message : String(e),
      };
    }
  } finally {
    clearTimeout(timeoutTimer);
  }
}

const chromeApi = getChromeApi();
chromeApi?.runtime?.onMessage?.addListener((message, _sender, sendResponse) => {
  if (!isOffscreenFetchRequest(message)) {
    return false;
  }

  handleOffscreenFetch(message).then(sendResponse, (e) => {
    sendResponse({
      ok: false,
      errorType: "unknown",
      message: e instanceof Error ? e.message : String(e),
    } satisfies OffscreenFetchResponse);
  });

  return true;
});
