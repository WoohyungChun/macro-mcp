import { AsyncLocalStorage } from "node:async_hooks";

// Keys from the connector URL (?ecos_key=...&fred_key=...) must stay scoped to
// their own request. A module-level variable would outlive the request on a
// reused instance and leak one user's key into another user's calls.
interface RequestKeys {
  ecosKey?: string;
  fredKey?: string;
  krxKey?: string;
  dartKey?: string;
  fscKey?: string;
}

const requestContext = new AsyncLocalStorage<RequestKeys>();

export function runWithRequestKeys<T>(keys: RequestKeys, fn: () => T): T {
  return requestContext.run(
    {
      ecosKey: keys.ecosKey || undefined,
      fredKey: keys.fredKey || undefined,
      krxKey: keys.krxKey || undefined,
      dartKey: keys.dartKey || undefined,
      fscKey: keys.fscKey || undefined,
    },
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

export function resolveKrxKey(toolKey?: string): string {
  const key = toolKey || requestContext.getStore()?.krxKey || process.env.KRX_API_KEY;
  if (!key) {
    throw new Error(
      "KRX API 키가 없습니다. openapi.krx.co.kr 에서 발급받은 인증키를 커넥터 URL에 &krx_key=발급키 로 붙이세요. / KRX API key missing: append krx_key=YOUR_KEY to the connector URL."
    );
  }
  return key;
}

export function resolveDartKey(toolKey?: string): string {
  const key = toolKey || requestContext.getStore()?.dartKey || process.env.DART_API_KEY;
  if (!key) {
    throw new Error(
      "OpenDART API 키가 없습니다. opendart.fss.or.kr 에서 발급받은 인증키를 커넥터 URL에 &dart_key=발급키 로 붙이세요. / DART API key missing: append dart_key=YOUR_KEY to the connector URL."
    );
  }
  return key;
}

// 공공데이터포털(금융위원회_주식시세정보) key: optional, used for backtest price history.
export function optionalFscKey(): string | undefined {
  return requestContext.getStore()?.fscKey || process.env.FSC_API_KEY || undefined;
}

export function keyStatus(): { ecos: boolean; fred: boolean; krx: boolean; dart: boolean; fsc: boolean } {
  const store = requestContext.getStore();
  return {
    ecos: !!(store?.ecosKey || process.env.ECOS_API_KEY),
    fred: !!(store?.fredKey || process.env.FRED_API_KEY),
    krx: !!(store?.krxKey || process.env.KRX_API_KEY),
    dart: !!(store?.dartKey || process.env.DART_API_KEY),
    fsc: !!(store?.fscKey || process.env.FSC_API_KEY),
  };
}
