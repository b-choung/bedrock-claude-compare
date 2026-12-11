/**
 * 양쪽 플랫폼이 보낼 요청 바디를 한 곳에서 만든다.
 *
 * 이 파일이 비교의 전제다. Claude API용 바디와 Bedrock용 바디를 각각 쓰면
 * 언젠가 어긋나고, 그러면 측정값이 무엇의 차이인지 알 수 없게 된다.
 * 그래서 buildParams() 하나만 두고 모델 ID만 바꿔 끼운다.
 *
 * 프롬프트와 스키마는 한국어 채용 공고에서 네 필드를 뽑는 실제 서비스의
 * 것을 가져왔다. 비교 대상이 "현실적인 요청"이어야 의미가 있기 때문이다.
 *
 * 의도적으로 정한 것 세 가지:
 *  (1) betas / fallbacks 안 씀 — Bedrock은 서버사이드 폴백을 지원하지 않는다.
 *      한쪽만 켜면 비교가 깨지므로 양쪽에서 뺀다.
 *  (2) 모델은 opus-4-6 — 측정 당시 Bedrock IAM에서 열려 있던 모델이다.
 *      더 새 모델로 바꿀 때는 README 4장의 FTU 양식 항목을 다시 확인할 것.
 *  (3) maxRetries = 0 — 재시도가 섞이면 latency가 오염되고 실패가 가려진다.
 */
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { z } from "zod";

export const extractionSchema = z.object({
  title: z.string().nullable(),
  company: z.string().nullable(),
  deadline: z.string().nullable(),
  requiredSkills: z.array(z.string()),
});

export type Extraction = z.infer<typeof extractionSchema>;

/** 1단계(JSON-LD·OG 메타)에서 이미 알아낸 값. 빈 필드만 LLM이 채운다. */
export interface KnownFields {
  title: string | null;
  company: string | null;
  deadline: string | null;
  requiredSkills: string[];
}

export const EXTRACTED_FIELDS = [
  "title",
  "company",
  "deadline",
  "requiredSkills",
] as const satisfies readonly (keyof Extraction)[];

const SYSTEM_PROMPT = `당신은 한국 채용 공고 페이지의 본문에서 정보를 추출하는 도구입니다.

규칙:
- 본문에 실제로 있는 내용만 채웁니다. 추측하거나 만들어내지 않습니다.
- 찾을 수 없는 값은 null(배열은 빈 배열)로 둡니다.
- company는 채용하는 회사 이름입니다. 공고를 게시한 채용 플랫폼 이름(사람인, 원티드, 잡플래닛)이 아닙니다.
- deadline은 YYYY-MM-DD 형식입니다. "상시채용", "채용 시 마감"처럼 날짜가 없으면 null입니다.
- requiredSkills는 기술 스택만 담습니다. 통용되는 표기를 씁니다(예: TypeScript, React, Next.js).
  "커뮤니케이션 능력", "성장 의지" 같은 소프트 스킬이나 학력·경력 조건은 넣지 않습니다.`;

export const MAX_TOKENS = 16_000;
export const TIMEOUT_MS = 60_000;

/** 모델과 리전은 env로 덮어쓸 수 있다. 기본값은 측정에 쓴 조합이다. */
export const CLAUDE_MODEL = process.env.CLAUDE_MODEL ?? "claude-opus-4-6";
export const BEDROCK_MODEL =
  process.env.BEDROCK_MODEL ?? "anthropic.claude-opus-4-6-v1";
export const BEDROCK_REGION = process.env.AWS_REGION ?? "eu-west-2";

/** 모델 ID를 뺀 요청 바디. 양쪽이 이걸 그대로 쓴다. */
export function buildParams(input: { text: string; known: KnownFields }) {
  return {
    max_tokens: MAX_TOKENS,
    system: SYSTEM_PROMPT,
    output_config: {
      format: zodOutputFormat(extractionSchema),
      effort: "low" as const,
    },
    messages: [
      {
        role: "user" as const,
        content: [
          `이미 알아낸 값(그대로 두거나, 본문과 다르면 바로잡아 주세요):`,
          JSON.stringify(input.known, null, 2),
          "",
          "공고 페이지 본문:",
          input.text,
        ].join("\n"),
      },
    ],
  };
}
