import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { keyStatus } from "@/lib/context";
import { textResult } from "@/lib/http";
import { registerDashboardTools } from "./dashboard";
import { registerEcosTools } from "./ecos-tools";
import { registerFredTools } from "./fred-tools";
import { registerKrxTools } from "./krx-tools";
import { registerBacktestTools } from "./backtest-tools";
import { registerDartEventTools } from "./dart-events-tools";
import { registerSectorTools } from "./sector-tools";
import { registerFundTools } from "./fund-tools";
import { registerBizTools } from "./biz-tools";
import { registerStrategyTools } from "./strategy-tools";
import { registerSignalTools } from "./signal-tools";
import { registerThemeStudyTools } from "./theme-study-tools";
import { registerMacroIndexTools } from "./macro-index-tools";
import { registerKofiaTools } from "./kofia-tools";
import { registerDividendTools } from "./dividend-tools";

function registerStatusTool(server: McpServer) {
  server.registerTool(
    "macro_key_status",
    {
      title: "API 키 연결 상태 (Key status)",
      description: "Check whether the ECOS, FRED, KRX and DART API keys were provided in the connector URL.",
      inputSchema: {},
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () => {
      const s = keyStatus();
      return textResult(
        [
          `한국은행 ECOS: ${s.ecos ? "연결됨" : "키 없음 (URL에 ecos_key=... 추가)"}`,
          `FRED: ${s.fred ? "연결됨" : "키 없음 (URL에 fred_key=... 추가)"}`,
          `KRX 주가: ${s.krx ? "연결됨" : "키 없음 (URL에 krx_key=... 추가)"}`,
          `OpenDART (백테스트용): ${s.dart ? "연결됨" : "키 없음 (URL에 dart_key=... 추가)"}`,
          `공공데이터포털 주식시세 (백테스트 시세용): ${s.fsc ? "연결됨" : "키 없음 (URL에 fsc_key=... 추가, 없으면 KRX로 받음)"}`,
          `백테스트 데이터 저장소: ${process.env.R2_ACCOUNT_ID && process.env.R2_ACCESS_KEY_ID && process.env.R2_SECRET_ACCESS_KEY && process.env.R2_BUCKET ? `Cloudflare R2 연결됨 (버킷 ${process.env.R2_BUCKET})${process.env.BLOB_READ_WRITE_TOKEN ? " · 옛 Vercel Blob 자료는 읽을 때 R2로 옮김" : ""}` : process.env.BLOB_READ_WRITE_TOKEN ? "Vercel Blob 연결됨" : "없음 (R2 환경 변수 또는 Vercel Blob 연결 필요)"}`,
        ].join("\n")
      );
    }
  );
}

export function registerAllTools(server: McpServer) {
  registerStatusTool(server);
  registerDashboardTools(server);
  registerEcosTools(server);
  registerFredTools(server);
  registerKrxTools(server);
  registerBacktestTools(server);
  registerDartEventTools(server);
  registerSectorTools(server);
  registerBizTools(server);
  registerFundTools(server);
  registerStrategyTools(server);
  registerSignalTools(server);
  registerThemeStudyTools(server);
  registerMacroIndexTools(server);
  registerKofiaTools(server);
  registerDividendTools(server);
}
