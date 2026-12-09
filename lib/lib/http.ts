const RETRY_DELAYS = [800, 2000];

// Fetch JSON with a timeout and a couple of retries on 429/5xx/network errors.
// The URL may contain an API key, so it is never put into error messages.
export async function fetchJson(url: string, label: string, timeoutMs = 25000): Promise<unknown> {
  let lastError = "";
  for (let attempt = 0; attempt <= RETRY_DELAYS.length; attempt++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
      if (res.status === 429 || res.status >= 500) {
        lastError = `${label}: HTTP ${res.status}`;
      } else {
        const text = await res.text();
        try {
          return JSON.parse(text);
        } catch {
          throw new Error(`${label}: 응답을 해석할 수 없습니다 (HTTP ${res.status})`);
        }
      }
    } catch (err) {
      if (err instanceof Error && err.message.startsWith(label)) throw err;
      lastError = `${label}: 네트워크 오류 또는 시간 초과`;
    }
    if (attempt < RETRY_DELAYS.length) {
      await new Promise((r) => setTimeout(r, RETRY_DELAYS[attempt]));
    }
  }
  throw new Error(lastError || `${label}: 요청 실패`);
}

export function textResult(text: string) {
  return { content: [{ type: "text" as const, text }] };
}

export function errorResult(err: unknown) {
  const message = err instanceof Error ? err.message : String(err);
  return { content: [{ type: "text" as const, text: `오류: ${message}` }], isError: true };
}

export function mdTable(headers: string[], rows: (string | number | null | undefined)[][]): string {
  const clean = (v: string | number | null | undefined) =>
    v === null || v === undefined || v === "" ? "-" : String(v).replace(/\|/g, "/").replace(/\n/g, " ");
  const head = `| ${headers.join(" | ")} |`;
  const sep = `| ${headers.map(() => "---").join(" | ")} |`;
  const body = rows.map((r) => `| ${r.map(clean).join(" | ")} |`).join("\n");
  return [head, sep, body].join("\n");
}
