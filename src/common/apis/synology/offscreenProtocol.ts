export const OFFSCREEN_FETCH_TARGET = "nas-download-manager:offscreen-fetch" as const;

export type SerializedFormEntry =
  | {
      type: "string";
      key: string;
      value: string;
    }
  | {
      type: "blob";
      key: string;
      filename: string;
      mimeType: string;
      base64: string;
    };

export interface OffscreenFetchRequest {
  target: typeof OFFSCREEN_FETCH_TARGET;
  url: string;
  method: "GET" | "POST";
  formEntries?: SerializedFormEntry[];
  timeoutMs: number;
}

export type OffscreenFetchResponse =
  | {
      ok: true;
      data: unknown;
    }
  | {
      ok: false;
      errorType: "bad-response";
      status: number;
      statusText: string;
    }
  | {
      ok: false;
      errorType: "timeout" | "network";
    }
  | {
      ok: false;
      errorType: "unknown";
      message: string;
    };

export interface ChromeOffscreenApi {
  createDocument(parameters: {
    url: string;
    reasons: string[];
    justification: string;
  }): Promise<void>;
  closeDocument?: () => Promise<void>;
}

export interface ChromeRuntimeApi {
  getURL?(path: string): string;
  getContexts?(filter: {
    contextTypes?: string[];
    documentUrls?: string[];
  }): Promise<Array<{ documentUrl?: string }>>;
  sendMessage<T = unknown>(message: unknown): Promise<T>;
  onMessage?: {
    addListener(
      callback: (
        message: unknown,
        sender: unknown,
        sendResponse: (response: unknown) => void,
      ) => boolean | void,
    ): void;
  };
}

export interface ChromeGlobal {
  offscreen?: ChromeOffscreenApi;
  runtime?: ChromeRuntimeApi;
}

export function getChromeApi(): ChromeGlobal | undefined {
  return (globalThis as { chrome?: ChromeGlobal }).chrome;
}

export function isOffscreenFetchRequest(message: unknown): message is OffscreenFetchRequest {
  return (
    message != null &&
    typeof message === "object" &&
    (message as Partial<OffscreenFetchRequest>).target === OFFSCREEN_FETCH_TARGET
  );
}

function bytesToBase64(bytes: Uint8Array): string {
  const CHUNK_SIZE = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += CHUNK_SIZE) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK_SIZE));
  }
  return btoa(binary);
}

function base64ToBytes(base64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(base64);
  const buffer = new ArrayBuffer(binary.length);
  const bytes = new Uint8Array(buffer);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export async function serializeFormData(formData: FormData): Promise<SerializedFormEntry[]> {
  const entries: SerializedFormEntry[] = [];
  for (const [key, value] of formData.entries()) {
    if (typeof value === "string") {
      entries.push({ type: "string", key, value });
    } else {
      const bytes = new Uint8Array(await value.arrayBuffer());
      entries.push({
        type: "blob",
        key,
        filename: value.name || "file",
        mimeType: value.type,
        base64: bytesToBase64(bytes),
      });
    }
  }
  return entries;
}

export function deserializeFormData(entries: SerializedFormEntry[]): FormData {
  const formData = new FormData();
  for (const entry of entries) {
    if (entry.type === "string") {
      formData.append(entry.key, entry.value);
    } else {
      const blob = new Blob([base64ToBytes(entry.base64)], { type: entry.mimeType });
      formData.append(entry.key, blob, entry.filename);
    }
  }
  return formData;
}
