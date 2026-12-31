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
| `krx_daily_closes` | 여러 종목 일별 종가(또는 시가총액) CSV 표 — 백테스트용, 서버 저장분 우선 (한 번에 평일 260일, KRX만 쓸 때 80일)·60종목, `max_date` 잠금 |
| `krx_market_snapshot` | 코스피·코스닥 상승률/하락률/거래대금/시총 순위 |
| `fund_backtest` | 퀄리티 롱온리 펀드 백테스트를 서버에서 계산 (KOSPI 상위 200 + KOSDAQ 상위 150 시총 근사, 1~4분 소요, 모의) |
| `strategy_backtest` | 전략 레시피(유니버스·점수 재료·종목 수·주기·비중·시장 필터·손절) 백테스트. 펀드 1호 규칙과 별개, 같은 저장 데이터 사용, `max_date`로 잠긴 기간 거절 (모의) |
| `kofia_market_funds` | 금융투자협회 신용공여 잔고(신용거래융자 등)·증시자금(투자자예탁금) 일별 추이, 공공데이터포털 키(fsc_key)에 별도 활용신청 필요 |
| `macro_index_backtest` | 매크로 신호로 KOSPI 지수의 주식 비중을 조절한 장기 백테스트(1995년~). 펀드 규칙 기본값, 환율·경기선행지수·수출 감소·BAA10Y 신호 추가, 신호 하나씩 빼기 비교 (모의) |
| `dart_events` | 기간 내 KOSPI·KOSDAQ 전체 공시를 받아 제외·점수·참고로 분류 (백테스트와 같은 규칙) |
| `dividend_check` | 배당을 줄이지 않은 KOSPI 대형주 사전 점검: 해마다 해당 회사 수, 자료 누락률, 저변동 종목과의 겹침 (DART 사업보고서 배당 항목, 수익률은 계산하지 않음, 모의) |
| `sector_momentum` | 섹터 모멘텀 점수 (DART 업종 기본, `scheme=krics`로 KRICS 산업그룹 비교) |
| `krics_sectors` | KRX 증시전용 산업분류(KRICS) 조회: 종목별 섹터·산업그룹, 그룹별 종목, 그룹 크기 (키 불필요, 2025-01-02 이후) |
| `macro_key_status` | 키 연결 확인 |

구조는 procpalee/OpenDART-MCP-Server(MIT)의 Next.js + mcp-handler 방식을 따랐습니다.
데이터 출처: 한국은행 경제통계시스템(ECOS), FRED® (Federal Reserve Bank of St. Louis), 한국거래소 KRX Open API.


## 백테스트 시세 출처
`fund_backtest`는 커넥터 URL에 `fsc_key`(공공데이터포털 '금융위원회_주식시세정보' Encoding 인증키)가 있으면 2020-01-02 이후 시세를 그 API에서 하루 1번 호출로 받고, 아직 공개되지 않은 최근 날짜와 키가 없을 때만 KRX API를 씁니다. `price_source`로 `fsc` 또는 `krx`만 쓰도록 바꿀 수 있습니다.


## 매크로 자료 저장
`fund_backtest`, `fund_picks`, `strategy_backtest`, `macro_index_backtest`가 쓰는 매크로 시계열(FRED 주간 DGS10·BAMLH0A0HYM2·T10Y2Y·BAA10Y, ECOS 일별 KOSPI·기준금리·원/달러, ECOS 월별 경기선행지수 순환변동치·수출금액)은 Vercel Blob(설정된 경우)에 지표별로 저장됩니다.
- 저장분이 요청 기간을 덮으면 원천에 묻지 않고, 더 이른 기간이나 저장된 마지막 날 이후만 새로 받습니다. 마지막 35일(ECOS 일별 10일)은 12시간이 지나면 다시 받아 수정값을 반영합니다.
- 원천이 더 이상 주지 않는 옛 값(예: FRED가 최근 3년만 보여 주는 하이일드 스프레드)은 지우지 않습니다.
- 경기선행지수는 기준 개편에 대비해 갱신할 때 전체를 다시 받고, 값이 바뀐 다운로드는 날짜별 사본(`macro/ECOS-901Y067-I16E-vintages`)으로도 남깁니다.
- 원천(FRED·ECOS)이 실패해도 저장분이 요청 기간을 덮으면 저장분으로 계산하고 출력에 표시합니다.
- 결과 끝의 "매크로 자료(저장소)" 줄에 지표별 저장분/새로 받은 행 수가 나옵니다.

## KRICS 산업분류
`krics_sectors`, `sector_momentum`(scheme=krics), `fund_picks`(sector_scheme=krics), `fund_backtest`(sector_scheme=krics, krics_test)는
KRX 지수 홈페이지의 KRICS 산업분류 > 산업별 종목현황 화면이 쓰는 공개 조회(OTP 발급 후 조회, 로그인·키 불필요)로
24개 산업그룹의 종목 목록을 받습니다. 한 날짜에 48번 요청하므로 인스턴스 메모리와 Vercel Blob(설정된 경우)에 저장해 다시 씁니다.
KRX가 화면 구조를 바꾸면 이 조회가 실패할 수 있고, 그때 KSIC 기본 규칙은 영향을 받지 않습니다.
백테스트는 종료일과 유니버스 기준일의 분류를 쓰며(2025-01-02 이전 날짜는 2025-01-02 분류), 목록에 없는 종목은 같은 KSIC 업종의 다수 KRICS 그룹으로 정합니다.
