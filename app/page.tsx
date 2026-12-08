export default function Home() {
  return (
    <main style={{ padding: "2rem", fontFamily: "system-ui", maxWidth: "720px", lineHeight: 1.6 }}>
      <h1>Macro MCP Server</h1>
      <p>한국은행 ECOS와 미국 FRED 경제 데이터를 Claude에서 바로 쓰게 해 주는 MCP 서버입니다. 이 페이지가 보이면 서버가 정상 작동 중입니다.</p>
      <h2>Claude 커넥터 주소</h2>
      <pre style={{ background: "#f3f3f3", padding: "1rem", whiteSpace: "pre-wrap", wordBreak: "break-all" }}>
        https://이-사이트-주소/api/mcp?ecos_key=ECOS키&fred_key=FRED키
      </pre>
      <ul>
        <li>ECOS 키: ecos.bok.or.kr/api (무료)</li>
        <li>FRED 키: fred.stlouisfed.org/docs/api/api_key.html (무료)</li>
      </ul>
      <h2>도구</h2>
      <ul>
        <li>macro_dashboard: 한미 핵심 지표 한 번에 보기</li>
        <li>ecos_key_statistics, ecos_preset, ecos_search_tables, ecos_list_items, ecos_get_series, ecos_word</li>
        <li>fred_search, fred_get_series</li>
        <li>macro_key_status: 키 연결 확인</li>
      </ul>
    </main>
  );
}
