// Business themes: groups of companies by what they actually make or sell, read from the "II. 사업의 내용"
// section of each company's annual report (사업보고서). A theme is a set of keywords with weights; a company gets
// the theme whose keywords its text uses most (lead of the section counts double, each keyword at most 6 hits),
// when that score reaches MIN_SCORE. Companies that match nothing keep their KSIC 3-digit sector.
//
// Keywords are matched with all whitespace removed and in upper case, so "증착 장비" and "증착장비" are the same.
// Theme keys used by the engine are "T:<id>".

export interface Theme {
  id: string;
  name: string;
  kw: Record<string, number>;
}

export const MIN_SCORE = 6;
export const LEAD_CHARS = 2000;
const CAP_HITS = 6;

export const THEMES: Theme[] = [
  { id: "semi_chip", name: "반도체 칩·설계", kw: { DRAM: 3, 디램: 3, 낸드: 3, NAND: 2, 파운드리: 4, 팹리스: 4, 디자인하우스: 4, 시스템반도체: 2, SOC: 2, DDI: 3, 디스플레이구동칩: 3, 이미지센서: 2, 반도체설계: 4, 메모리반도체: 2, HBM: 1, 전력반도체: 2, 마이크로컨트롤러: 3, MCU: 2, 엑시노스: 4, 모바일AP: 3 } },
  { id: "semi_equip", name: "반도체 전공정 장비", kw: { 증착장비: 4, 식각장비: 4, 세정장비: 3, 열처리장비: 4, CVD: 2, ALD: 2, PECVD: 3, 에피택셜: 3, 어닐링: 3, 반도체장비: 3, 반도체제조장비: 3, CMP장비: 4, 플라즈마: 1, EFEM: 4, 계측장비: 2, 레이저어닐: 3, 웨이퍼이송: 3, 반도체제조용장비: 3, 전공정: 3, CMP: 2, 웨이퍼세정: 3, 고압어닐링: 5, 고압수소어닐링: 5 } },
  { id: "semi_back", name: "반도체 검사·후공정", kw: { 테스트소켓: 5, 프로브카드: 5, 번인: 3, 테스트핸들러: 5, 핸들러: 2, 후공정: 3, 패키징: 2, 본더: 4, 본딩장비: 4, 검사장비: 2, 테스트서비스: 4, 반도체테스트: 4, 러버소켓: 5, 포고핀: 4, 쏘잉: 3, 몰딩장비: 3, 비메모리테스트: 4, 검사용소켓: 5, HANDLER: 3, PROBECARD: 4, TESTSOCKET: 4, 웨이퍼테스트: 4, 패키지테스트: 4, 웨이퍼레벨패키지: 5, WLP: 4, FOWLP: 5 } },
  { id: "semi_mat", name: "반도체 소재·부품", kw: { 프리커서: 4, 전구체: 1, 특수가스: 3, 식각액: 4, 슬러리: 3, 블랭크마스크: 5, 포토레지스트: 4, 포토마스크: 3, 쿼츠: 4, 실리콘링: 4, SIC링: 5, 실리콘부품: 4, 부품세정: 4, 반도체소재: 3, 펠리클: 4, 하드마스크: 4, 리드프레임: 3, 고순도: 2, 반도체용: 1, 공정가스: 3, 세라믹부품: 2, SLURRY: 3, SICRING: 5, SIC부품: 5 } },
  { id: "display", name: "디스플레이", kw: { OLED: 2, 유기발광: 3, 디스플레이패널: 3, 발광재료: 4, 증착재료: 3, LCD: 1, 편광: 3, 디스플레이장비: 4, 마이크로LED: 3, 디스플레이: 1, 유기재료: 3, 터치스크린: 3, 백라이트: 3 } },
  { id: "elec_parts", name: "전자부품·PCB", kw: { 인쇄회로기판: 4, PCB: 3, "FC-BGA": 4, FCBGA: 4, 패키지기판: 4, MLCC: 4, 적층세라믹: 4, 카메라모듈: 4, 커넥터: 3, 수동부품: 3, 전자부품: 2, 연성회로: 4, FPCB: 4, 반도체기판: 3, 광학렌즈: 3, 액츄에이터: 3, 스마트폰부품: 4, 휴대폰부품: 4, 기판: 1, 인덕터: 3 } },
  { id: "telecom_eq", name: "통신장비", kw: { 기지국: 3, 안테나: 3, RF: 2, 중계기: 4, 광트랜시버: 5, 광모듈: 3, 통신장비: 4, 네트워크장비: 3, GAN: 3, 위성통신: 3, 무선통신: 1, 광통신: 3, 필터: 1, 전력증폭기: 4 } },
  { id: "battery", name: "2차전지", kw: { 양극재: 4, 음극재: 4, 분리막: 4, 전해액: 4, 전해질: 2, 동박: 4, 리튬: 2, 이차전지: 3, "2차전지": 3, 배터리셀: 4, 리튬이온: 2, 니켈: 1, 도전재: 4, CNT: 3, 전구체: 1, 파우치: 2, 배터리: 2, 전지: 1, 중대형전지: 4, 소형전지: 4, 이차전지장비: 4, "2차전지장비": 4, 화성장비: 4, 노칭: 4, 스태킹: 3, 와인딩: 3, 전기차배터리: 4 } },
  { id: "power", name: "전력기기·전선", kw: { 변압기: 5, 전력기기: 4, 차단기: 4, 배전반: 4, 전선: 3, 케이블: 2, 초고압: 4, 가스절연개폐장치: 5, 송배전: 4, 전력망: 2, 배전: 2, 전력변환: 2, 전동기: 2, 발전기: 2, 전력설비: 3, 해저케이블: 4, 리액터: 3 } },
  { id: "energy_eq", name: "원전·발전설비·신재생", kw: { 원자력: 4, 원전: 4, 원자로: 4, 핵연료: 4, SMR: 4, 발전설비: 3, 가스터빈: 4, 보일러: 2, 풍력: 3, 태양광: 2, 수소: 2, 연료전지: 3, 풍력타워: 5, 해상풍력: 4, 신재생: 2, 태양전지: 3, 폴리실리콘: 4, 수전해: 4 } },
  { id: "ship", name: "조선·조선기자재", kw: { 선박: 2, 조선: 3, LNG운반선: 4, 컨테이너선: 3, 해양플랜트: 3, 선박엔진: 4, 보냉재: 5, 선박블록: 4, 건조: 2, 친환경선박: 3, 선박용: 3, 조선기자재: 5, 조선소: 3, 선가: 3, 탱커: 3 } },
  { id: "defense", name: "방산·항공우주", kw: { 방산: 4, 방위산업: 4, 유도무기: 5, 자주포: 5, 전차: 3, 탄약: 4, 군수: 3, 국방: 2, 방위사업청: 4, 항공기: 2, 항공우주: 4, 위성: 2, 기체부품: 4, 항공엔진: 4, 레이더: 3, 무기체계: 5, 함정: 3, 우주: 1, 방산수출: 5, 인공위성: 5, 위성시스템: 5, 지구관측: 4 } },
  { id: "machinery", name: "기계·로봇·자동화", kw: { 굴착기: 5, 건설기계: 5, 공작기계: 5, 산업용로봇: 4, 협동로봇: 5, 로봇: 2, 자동화설비: 3, 공장자동화: 4, 지게차: 5, 농기계: 5, 공기압축기: 4, 유압: 3, 감속기: 4, 서보: 3, 물류자동화: 4, 컨베이어: 3, 엔진: 1, 기계: 1, 크레인: 3, 엘리베이터: 5, 승강기: 5 } },
  { id: "construction", name: "건설·건자재", kw: { 건축: 3, 주택: 4, 토목: 3, 플랜트: 1, 분양: 3, 시공: 2, 아파트: 3, 재건축: 4, 시멘트: 4, 레미콘: 4, 건자재: 4, 도급: 2, 건설업: 3, 인테리어: 2, 창호: 4, 주택사업: 4, 해외건설: 3, 석고보드: 4, EPC: 3, 화공플랜트: 4, 설계조달시공: 3 } },
  { id: "auto", name: "자동차·부품", kw: { 완성차: 3, 자동차부품: 4, 자동차: 1, 차량용: 1, 타이어: 4, 섀시: 4, 파워트레인: 4, 범퍼: 4, 변속기: 4, 브레이크: 3, 차체: 3, 램프: 2, 공조: 2, 전장: 2, 자동차용: 2, 승용차: 3, 현대자동차: 1 } },
  { id: "steel", name: "철강·비철금속", kw: { 철강: 4, 열연: 4, 냉연: 4, 강판: 3, 강관: 4, 철근: 4, 비철: 4, 아연: 3, 알루미늄: 2, 제련: 4, 스테인리스: 3, 특수강: 4, 형강: 4, 주물: 3, 단조: 3, 금속: 1, 전기동: 4, 고철: 3, 관이음쇠: 5, 플랜지: 4, 벤드: 2 } },
  { id: "chem", name: "화학·정유", kw: { 석유화학: 4, 에틸렌: 3, 프로필렌: 3, 합성수지: 3, PVC: 3, 나프타: 3, 정유: 4, 윤활유: 3, 합성고무: 4, 폴리에틸렌: 3, 가성소다: 4, 정밀화학: 3, 화학제품: 2, 도료: 3, 페인트: 3, 탄소섬유: 3, 비료: 3, LPG: 3, 원유: 2, 석유제품: 4, 스판덱스: 4, 타이어코드: 4 } },
  { id: "pharma", name: "제약", kw: { 전문의약품: 5, 일반의약품: 4, 제네릭: 4, 원료의약품: 3, 처방: 2, 개량신약: 4, 의약품: 3, 처방의약품: 4, 제약: 2, 약가: 3, 영업품목: 3, 수액: 3, 제약사: 3 } },
  { id: "bio_dev", name: "신약개발 바이오", kw: { 신약: 2, 임상: 2, 임상1상: 3, 임상2상: 3, 임상3상: 3, 기술이전: 4, 라이선스아웃: 4, 파이프라인: 3, 항체: 2, ADC: 3, 플랫폼기술: 3, 항암: 2, 신약후보: 4, 세포치료: 4, 유전자치료: 4, 마일스톤: 2, 기술수출: 4, 전임상: 3, 신약개발: 4 } },
  { id: "bio_cdmo", name: "바이오시밀러·CDMO·백신", kw: { 바이오시밀러: 5, CDMO: 5, CMO: 3, 위탁생산: 4, 위탁개발: 4, 백신: 3, 올리고: 3, 올리고뉴클레오티드: 5, 혈장: 3, 혈액제제: 4, 바이오의약품: 2, 원료의약품위탁: 3 } },
  { id: "aesthetic", name: "미용의료", kw: { 보툴리눔: 5, 톡신: 4, 필러: 4, 리프팅: 4, 피부미용: 4, HIFU: 5, 고주파: 3, 스킨부스터: 5, PDRN: 5, 에너지기반: 4, 미용의료: 5, 시술: 2, 레이저: 1, 미용기기: 5, 피부과: 3, 히알루론산: 3 } },
  { id: "meddev", name: "의료기기·진단", kw: { 임플란트: 3, 치과: 3, 진단키트: 3, 체외진단: 4, 분자진단: 4, 영상진단: 3, 엑스레이: 3, 내시경: 3, 수술로봇: 4, 의료기기: 2, 보청기: 4, 의료AI: 4, 디지털헬스: 3, 진단: 1, 의료영상: 4, 혈당: 3, 콘택트렌즈: 4 } },
  { id: "appliance", name: "가전·생활가전", kw: { 가전: 4, 생활가전: 5, 냉장고: 4, 세탁기: 4, TV: 1, 정수기: 5, 렌탈: 3, 비데: 4, 공기청정기: 4, 에어컨: 3, 밥솥: 5, 가전제품: 4 } },
  { id: "cosmetics", name: "화장품", kw: { 화장품: 5, 기초화장품: 4, 색조화장품: 4, 색조: 2, 스킨케어: 4, ODM: 2, 마스크팩: 4, 선크림: 3, 뷰티: 2, 뷰티디바이스: 4, 더마: 2, 코스메틱: 3, 헤어케어: 3 } },
  { id: "food", name: "음식료·담배", kw: { 식품사업: 3, 식품제조: 3, 라면: 4, 음료: 3, 주류: 4, 맥주: 4, 소주: 4, 제과: 4, 가공식품: 4, 사료: 3, 담배: 4, 궐련: 4, 육가공: 4, 유가공: 4, 우유: 3, 제분: 4, 제당: 4, 식자재: 3, 급식: 3, 간편식: 3, 냉동식품: 3, 커피: 2, 건강기능식품: 2, 스낵: 3, 조미료: 3 } },
  { id: "retail", name: "유통", kw: { 백화점: 4, 할인점: 4, 대형마트: 4, 면세점: 4, 편의점: 4, 홈쇼핑: 4, 이커머스: 3, 온라인쇼핑: 3, 아울렛: 3, 쇼핑몰: 2, 소매: 2, 유통업: 3, 가맹점: 2, 슈퍼마켓: 3, 역직구: 3 } },
  { id: "apparel", name: "의류·패션", kw: { 의류: 3, 패션: 3, 의류OEM: 5, 아웃도어: 4, 신발: 3, 스포츠웨어: 4, 니트: 3, 원단: 2, 봉제: 4, 골프웨어: 4, 핸드백: 4, 캐주얼: 3, 의류제조: 4, 섬유: 1, 의복: 3 } },
  { id: "leisure", name: "레저·여행·카지노", kw: { 카지노: 5, 호텔: 3, 리조트: 4, 여행: 3, 골프장: 3, 테마파크: 4, 여행사: 4, 관광: 2, 콘도: 3, 스크린골프: 5, 레저: 2, 외국인전용: 4, 숙박: 2, 패키지여행: 4 } },
  { id: "game", name: "게임", kw: { 게임: 3, MMORPG: 5, 모바일게임: 5, 온라인게임: 4, PC게임: 4, 퍼블리싱: 3, 게임개발: 4, 콘솔: 3, 소셜카지노: 5, 웹보드: 4, 인게임: 3, 게임사: 3 } },
  { id: "ent", name: "엔터·미디어콘텐츠", kw: { 음반: 4, 음원: 4, 아티스트: 4, 매니지먼트: 3, 콘서트: 4, 공연: 2, 드라마: 4, 영화: 3, 방송: 2, 제작사: 3, 엔터테인먼트: 3, 아이돌: 4, 팬덤: 4, 콘텐츠제작: 4, OTT: 3, 극장: 3, 웹툰: 3, 영상콘텐츠: 3, 광고대행: 3 } },
  { id: "internet", name: "인터넷·플랫폼", kw: { 포털: 4, 검색: 2, 플랫폼: 2, 메신저: 4, 커머스: 2, 핀테크: 3, 간편결제: 4, 온라인광고: 4, 디지털광고: 4, 광고플랫폼: 4, 모바일광고: 4, 디지털마케팅: 3, 가격비교: 4, 선불카드: 4, 지역화폐: 5, 인터넷: 1, 모바일플랫폼: 4 } },
  { id: "software", name: "소프트웨어·IT서비스", kw: { 소프트웨어: 3, 시스템통합: 4, 클라우드: 2, 정보보안: 4, 보안: 2, ERP: 4, IT서비스: 4, 데이터센터: 2, SAAS: 4, 그룹웨어: 4, 전자결제: 3, 솔루션: 1, 인공지능: 1, 전자문서: 3, IT아웃소싱: 4 } },
  { id: "telecom_svc", name: "통신서비스", kw: { 이동통신: 4, 무선통신서비스: 4, 초고속인터넷: 4, IPTV: 4, 유선: 2, 가입자: 2, 통신서비스: 4, 알뜰폰: 4, 이동전화: 4 } },
  { id: "bank", name: "은행·카드", kw: { 은행: 3, 대출: 2, 예금: 3, 여신: 3, 수신: 2, 순이자마진: 5, NIM: 4, 금융지주: 4, 저축은행: 4, 신용카드: 3, 캐피탈: 2, 대손: 2, 이자이익: 4 } },
  { id: "securities", name: "증권·창투", kw: { 증권업: 4, 증권사: 4, 금융투자업: 4, 투자매매업: 4, 투자중개업: 4, 위탁매매: 4, 브로커리지: 4, 투자은행: 3, 자산관리: 2, 벤처캐피탈: 5, 창업투자: 5, 투자조합: 4, 신기술사업금융: 4, 펀드: 1, 수탁고: 3, 자산운용: 3 } },
  { id: "insurance", name: "보험", kw: { 보험료: 4, 손해보험: 5, 생명보험: 5, 보험계약: 3, 재보험: 4, 보장성: 4, 자동차보험: 4, 손해율: 4, 보험금: 3 } },
  { id: "transport", name: "해운·항공·물류", kw: { 해운: 4, 벌크선: 4, 운임: 3, 항공운송: 4, 여객: 3, 화물운송: 3, 물류: 2, 택배: 4, 포워딩: 4, "3PL": 4, 항만: 3, 해상운송: 4, 항공사: 4, 저비용항공: 5, LCC: 3, 정기선: 4, 컨테이너운임: 4 } },
  { id: "utilities", name: "전력·가스 공급", kw: { 전력판매: 5, 발전사업: 3, 도시가스: 4, 가스공급: 4, 천연가스: 2, 전기요금: 4, 집단에너지: 4, 열공급: 3, 발전소: 1, 가스요금: 4, 전기판매: 5, 전력공급: 3 } },
  { id: "paper", name: "종이·포장", kw: { 제지: 4, 골판지: 4, 포장재: 3, 펄프: 4, 인쇄용지: 4, 백판지: 4, 포장용기: 3 } },
  { id: "education", name: "교육", kw: { 교육: 2, 학원: 4, 이러닝: 4, 온라인강의: 4, 교재: 3, 수능: 4, 학습지: 4, 에듀테크: 4, 입시: 4 } },
];

export const THEME_NAME: Record<string, string> = Object.fromEntries(THEMES.map((t) => [t.id, t.name]));
export const themeKey = (id: string) => `T:${id}`;
export const isTheme = (s: string) => s.startsWith("T:");
export const themeLabel = (s: string) => THEME_NAME[s.replace(/^T:/, "")] ?? s;

const norm = (s: string) => s.replace(/\s+/g, "").toUpperCase();

function count(hay: string, needle: string): number {
  if (!needle) return 0;
  let n = 0, i = 0;
  while (n < CAP_HITS && (i = hay.indexOf(needle, i)) >= 0) {
    n++;
    i += needle.length;
  }
  return n;
}

// Theme dictionary with optional changes: { themeId: { keyword: weight } } (weight 0 removes a keyword; an unknown id with
// a "_name" keyword adds a theme).
export function themesWith(patch?: Record<string, Record<string, number | string>>): Theme[] {
  const out = THEMES.map((t) => ({ ...t, kw: { ...t.kw } }));
  if (!patch) return out;
  for (const [id, kws] of Object.entries(patch)) {
    let t = out.find((x) => x.id === id);
    if (!t) {
      t = { id, name: String(kws._name ?? id), kw: {} };
      out.push(t);
    }
    for (const [k, w] of Object.entries(kws)) {
      if (k === "_name") {
        t.name = String(w);
        continue;
      }
      const nk = norm(k);
      if (Number(w) === 0) delete t.kw[nk];
      else t.kw[nk] = Number(w);
    }
  }
  return out;
}

export interface ThemeScore {
  id: string;
  score: number;
}
// Scores of every theme for one company's text (sorted, best first).
export function scoreThemes(text: string, themes: Theme[] = THEMES): ThemeScore[] {
  const all = norm(text);
  const lead = norm(text.slice(0, LEAD_CHARS));
  const out: ThemeScore[] = [];
  for (const t of themes) {
    let s = 0;
    for (const [k, w] of Object.entries(t.kw)) {
      const nk = norm(k);
      const nl = count(lead, nk);
      const na = count(all, nk);
      s += w * Math.min(CAP_HITS, na + nl); // lead hits count twice (they are also in `all`)
    }
    if (s > 0) out.push({ id: t.id, score: Math.round(s * 10) / 10 });
  }
  return out.sort((a, b) => b.score - a.score);
}

export function classify(text: string | null | undefined, themes: Theme[] = THEMES): { id: string | null; scores: ThemeScore[] } {
  if (!text) return { id: null, scores: [] };
  const scores = scoreThemes(text, themes);
  return { id: scores.length && scores[0].score >= MIN_SCORE ? scores[0].id : null, scores };
}
