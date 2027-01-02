/** Labels are routing names, never credentials or a persisted identity. */
export class RelayLabels {
  value: string | undefined;
  generation = 0;
  reconnect: (() => Promise<void>) | undefined;
  constructor(option?: string) {
    if (option && !option.trim()) throw new Error("client label must not be blank");
    this.value = option === "auto" ? randomLabel() : option || undefined;
  }
  require(): boolean {
    if (this.value !== undefined) return false;
    this.value = randomLabel(); this.generation++; return true;
  }
  address(raw: string): string {
    if (this.value === undefined) return raw;
    const url = new URL(raw); url.searchParams.set("client", this.value); return url.toString();
  }
}

function randomLabel(): string {
  return "client-" + Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function requiresLabel(response: Response): Promise<boolean> {
  if (response.status !== 400 || !response.body) return false;
  const reader = response.clone().body!.getReader();
  const chunks: Uint8Array[] = []; let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read(); if (done) break;
      size += value.length; if (size > 16384) return false;
      chunks.push(value);
    }
    const bytes = new Uint8Array(size); let at = 0;
    for (const chunk of chunks) { bytes.set(chunk, at); at += chunk.length; }
    const body: unknown = JSON.parse(new TextDecoder().decode(bytes));
    return body !== null && typeof body === "object" && !Array.isArray(body)
      && Object.hasOwn(body, "error") && (body as { error?: unknown }).error === "client_label_required";
  } catch { return false; }
  finally { void reader.cancel().catch(() => {}); }
}

/** Only the new relay's exact refusal proves that a labelled retry is safe. */
export function relayLabelFetch(labels: RelayLabels, request: typeof fetch): typeof fetch {
  return async (input, init) => {
    const generation = labels.generation;
    const send = (resetSubscriber = false) => {
      const url = new URL(labels.address(String(input)));
      if (resetSubscriber) url.searchParams.delete("subscriber");
      return request(url, init);
    };
    const response = await send();
    if (!await requiresLabel(response) || init?.signal?.aborted) return response;
    if (!labels.require() && generation === labels.generation) return response;
    // A refused send was not queued. Open the new receive leg before retrying
    // it, and let the consumer retire any old poll subscriber or SSE reader.
    if ((init?.method ?? "GET").toUpperCase() === "POST") {
      try { await labels.reconnect?.(); } catch { return response; }
    }
    if (init?.signal?.aborted) return response;
    await response.body?.cancel().catch(() => {});
    return send(true); // One retry, never another negotiation at this label.
  };
}
