# Macro MCP Server (한국은행 ECOS + FRED + KRX 주가)

한국은행 ECOS와 미국 FRED 경제 데이터를 Claude 커스텀 커넥터로 쓰게 해 주는 MCP 서버입니다.
Vercel에 배포하고 아래 주소를 Claude 커넥터로 등록하면 됩니다.

```
https://<your-project>.vercel.app/api/mcp?ecos_key=ECOS_KEY&fred_key=FRED_KEY&krx_key=KRX_KEY&dart_key=DART_KEY
```

- ECOS 키: https://ecos.bok.or.kr/api (무료)
- FRED 키: https://fred.stlouisfed.org/docs/api/api_key.html (무료)
- KRX 키: https://openapi.krx.co.kr (무료). 키 발급 후 '유가증권 일별매매정보', '코스닥 일별매매정보' 서비스 이용신청이 승인되어야 합니다.
- DART 키: https://opendart.fss.or.kr (무료). `fund_backtest`와 `dart_events`에 쓰입니다.
- 키는 서버에 저장되지 않고 요청마다 따로 쓰입니다. 커넥터 주소에 키가 들어 있으니 주소를 공유하지 마세요.

## 도구

| 도구 | 설명 |
|---|---|
| `macro_dashboard` | 한미 핵심 지표(금리·환율·물가·고용·달러·스프레드)의 최신값, 1개월 전, 1년 전과 한미 금리차 |
| `ecos_key_statistics` | 한국은행 100대 통계지표 최신값 |
| `ecos_preset` | 기준금리, 국고채 1/3/5/10년, 원/달러, CPI(전년비 포함) |
| `ecos_search_tables` → `ecos_list_items` → `ecos_get_series` | ECOS 전체 통계 검색과 시계열 조회 |
| `ecos_word` | 한국은행 경제용어 설명 |
| `fred_search`, `fred_get_series` | FRED 80만 개 시계열 검색과 조회 (units=pc1 → 전년비) |
| `krx_stock_history` | 종목 일별 주가와 리스크 지표(수익률, 변동성, 고점 대비, MDD, 거래대금) |
| `krx_risk_compare` | 여러 종목 변동성·낙폭 비교와 수익률 상관계수 |
| `krx_daily_closes` | 여러 종목 일별 종가(또는 시가총액) CSV 표 — 백테스트용, 한 번에 평일 80일·60종목 |
| `krx_market_snapshot` | 코스피·코스닥 상승률/하락률/거래대금/시총 순위 |
| `fund_backtest` | 퀄리티 롱온리 펀드 백테스트를 서버에서 계산 (KOSPI 상위 200 + KOSDAQ 상위 150 시총 근사, 1~4분 소요, 모의) |
| `dart_events` | 기간 내 KOSPI·KOSDAQ 전체 공시를 받아 제외·점수·참고로 분류 (백테스트와 같은 규칙) |
| `macro_key_status` | 키 연결 확인 |

구조는 procpalee/OpenDART-MCP-Server(MIT)의 Next.js + mcp-handler 방식을 따랐습니다.
데이터 출처: 한국은행 경제통계시스템(ECOS), FRED® (Federal Reserve Bank of St. Louis), 한국거래소 KRX Open API.


## 백테스트 시세 출처
`fund_backtest`는 기본으로 GitHub의 공개 데이터셋 [FinanceData/marcap](https://github.com/FinanceData/marcap)(연도별 전 종목 일별 시세·시가총액)을 내려받아 쓰고, marcap에 아직 없는 최근 날짜만 KRX API로 받습니다. `price_source`로 `marcap` 또는 `krx`만 쓰도록 바꿀 수 있습니다.
