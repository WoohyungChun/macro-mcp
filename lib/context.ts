import { AsyncLocalStorage } from "node:async_hooks";

// Keys from the connector URL (?ecos_key=...&fred_key=...) must stay scoped to
// their own request. A module-level variable would outlive the request on a
// reused instance and leak one user's key into another user's calls.
interface RequestKeys {
  ecosKey?: string;
  fredKey?: string;
}

const requestContext = new AsyncLocalStorage<RequestKeys>();

export function runWithRequestKeys<T>(keys: RequestKeys, fn: () => T): T {
  return requestContext.run(
    { ecosKey: keys.ecosKey || undefined, fredKey: keys.fredKey || undefined },
    fn
  );
}

export function resolveEcosKey(toolKey?: string): string {
  const key = toolKey || requestContext.getStore()?.ecosKey || process.env.ECOS_API_KEY;
  if (!key) {
    throw new Error(
      "한국은행 ECOS API 키가 없습니다. https://ecos.bok.or.kr/api 에서 무료로 발급받은 뒤 커넥터 URL에 &ecos_key=발급키 를 붙이세요. / ECOS API key missing: append ecos_key=YOUR_KEY to the connector URL."
    );
  }
  return key;
}

export function resolveFredKey(toolKey?: string): string {
  const key = toolKey || requestContext.getStore()?.fredKey || process.env.FRED_API_KEY;
  if (!key) {
    throw new Error(
      "FRED API 키가 없습니다. https://fred.stlouisfed.org/docs/api/api_key.html 에서 무료로 발급받은 뒤 커넥터 URL에 &fred_key=발급키 를 붙이세요. / FRED API key missing: append fred_key=YOUR_KEY to the connector URL."
    );
  }
  return key;
}

export function keyStatus(): { ecos: boolean; fred: boolean } {
  const store = requestContext.getStore();
  return {
    ecos: !!(store?.ecosKey || process.env.ECOS_API_KEY),
    fred: !!(store?.fredKey || process.env.FRED_API_KEY),
  };
}
