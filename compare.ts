/**
 * Claude API 직접 호출 vs Amazon Bedrock 호출 비교.
 *
 * 같은 프롬프트·같은 모델·같은 입력으로 양쪽을 번갈아 호출해서 latency,
 * 성공률, 토큰, 추출 결과를 기록한다. 요청 바디는 prompt.ts 하나에서
 * 나오므로 양쪽이 어긋날 수 없다.
 *
 * 실행:
 *   node compare.ts --dry-run              # 유료 0회. 바디만 출력
 *   node compare.ts --smoke                # 유료 2회 (fixture 1건 × 2플랫폼)
 *   node compare.ts --repeats=3            # fixture 전체 × 2플랫폼 × 3회
 *   node compare.ts --platform=bedrock     # 한쪽만
 *
 * Node 22.18+ 는 .ts를 그대로 실행한다(타입 스트리핑). 그보다 낮으면 README 참고.
 */
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { AnthropicBedrock } from "@anthropic-ai/bedrock-sdk";
import Anthropic from "@anthropic-ai/sdk";
import {
  BEDROCK_MODEL,
  BEDROCK_REGION,
  CLAUDE_MODEL,
  EXTRACTED_FIELDS,
  TIMEOUT_MS,
  buildParams,
  type Extraction,
  type KnownFields,
} from "./prompt.ts";

// 키는 SDK가 env에서 직접 집어간다. 이 스크립트는 키를 변수로 들고 있지 않다.
// `node --env-file=.env.local compare.ts`로 넘겨도 되고, 이 호출에 맡겨도 된다.
try {
  process.loadEnvFile(".env.local");
} catch {
  // 없으면 클라이언트 생성 시점에 터진다. 그게 더 분명하다. --dry-run은 키가 필요 없다.
}

const FIXTURE_DIR = path.join(import.meta.dirname, "fixtures");
const OUT_DIR = path.join(import.meta.dirname, "results");
/** 연속 호출 사이 간격. 레이트리밋 버스트를 피한다. */
const GAP_MS = 500;
const PLATFORMS = ["claude", "bedrock"] as const;
/** 같은 플랫폼에서 이만큼 연속 실패하면 멈춘다. 돈만 쓰고 비교도 못 하기 때문. */
const FAIL_LIMIT = 3;

type Platform = (typeof PLATFORMS)[number];
type Field = (typeof EXTRACTED_FIELDS)[number];

/** fixtures/*.json 의 모양. 포맷 설명은 README 5장. */
interface Fixture {
  id: string;
  known: KnownFields;
  text: string;
}

interface CallRecord {
  platform: Platform;
  id: string;
  rep: number;
  latencyMs: number;
  ok: boolean;
  error: { name: string; status: number | null; message: string } | null;
  stopReason: string | null;
  usage: { input: number; output: number } | null;
  /** 스키마대로 파싱된 결과를 받았는지. */
  schemaOk: boolean;
  parsed: Extraction | null;
  filled: Record<Field, boolean>;
}

interface Options {
  dryRun: boolean;
  smoke: boolean;
  platforms: readonly Platform[];
  reps: number;
}

const write = (text: string) => process.stdout.write(text);

function parseArgs(argv: string[]): Options {
  const has = (flag: string) => argv.includes(flag);
  const value = (name: string) =>
    argv.find((a) => a.startsWith(`--${name}=`))?.split("=")[1];

  const only = value("platform");
  if (only && !PLATFORMS.includes(only as Platform)) {
    throw new Error(`--platform은 ${PLATFORMS.join(" 또는 ")} 중 하나입니다.`);
  }
  const smoke = has("--smoke");
  return {
    dryRun: has("--dry-run"),
    smoke,
    platforms: only ? [only as Platform] : PLATFORMS,
    reps: smoke ? 1 : Math.max(1, Number(value("repeats") ?? 3)),
  };
}

function loadFixtures(): Fixture[] {
  const files = readdirSync(FIXTURE_DIR)
    .filter((f) => f.endsWith(".json"))
    .sort();
  if (files.length === 0) {
    throw new Error(`fixtures/ 에 .json이 없습니다. README 5장을 보세요.`);
  }
  return files.map((file) => {
    const fixture = JSON.parse(
      readFileSync(path.join(FIXTURE_DIR, file), "utf8"),
    ) as Partial<Fixture>;
    if (!fixture.id || !fixture.text || !fixture.known) {
      throw new Error(`${file}: id / known / text 가 모두 있어야 합니다.`);
    }
    return { id: fixture.id, known: fixture.known, text: fixture.text };
  });
}

const clients: { [P in Platform]?: Anthropic | AnthropicBedrock } = {};

function clientFor(platform: Platform): Anthropic | AnthropicBedrock {
  clients[platform] ??=
    platform === "claude"
      ? new Anthropic({ timeout: TIMEOUT_MS, maxRetries: 0 })
      : new AnthropicBedrock({
          awsRegion: BEDROCK_REGION,
          timeout: TIMEOUT_MS,
          maxRetries: 0,
        });
  return clients[platform];
}

const modelFor = (platform: Platform) =>
  platform === "claude" ? CLAUDE_MODEL : BEDROCK_MODEL;

function describeError(error: unknown) {
  const status =
    error && typeof error === "object" && "status" in error
      ? Number((error as { status: unknown }).status)
      : null;
  return {
    name: error instanceof Error ? error.name : typeof error,
    status: Number.isFinite(status) ? status : null,
    // 키는 SDK 에러 메시지에 들어가지 않지만, 길이를 잘라 바디 덤프를 막는다.
    message: (error instanceof Error ? error.message : String(error)).slice(
      0,
      400,
    ),
  };
}

function filledOf(parsed: Extraction | null): Record<Field, boolean> {
  return {
    title: !!parsed?.title?.trim(),
    company: !!parsed?.company?.trim(),
    deadline: !!parsed?.deadline?.trim(),
    requiredSkills: (parsed?.requiredSkills?.length ?? 0) > 0,
  };
}

async function callOnce(
  platform: Platform,
  fixture: Fixture,
  rep: number,
): Promise<CallRecord> {
  const base = { platform, id: fixture.id, rep };
  const startedAt = performance.now();
  try {
    const response = await clientFor(platform).beta.messages.parse({
      model: modelFor(platform),
      ...buildParams(fixture),
    });
    const latencyMs = Math.round(performance.now() - startedAt);
    // 거절이면 content가 비어 있을 수 있어 먼저 본다.
    const parsed =
      response.stop_reason === "refusal"
        ? null
        : (response.parsed_output ?? null);
    return {
      ...base,
      latencyMs,
      ok: true,
      error: null,
      stopReason: response.stop_reason ?? null,
      usage: {
        input: response.usage.input_tokens,
        output: response.usage.output_tokens,
      },
      schemaOk: parsed !== null,
      parsed,
      filled: filledOf(parsed),
    };
  } catch (error) {
    return {
      ...base,
      latencyMs: Math.round(performance.now() - startedAt),
      ok: false,
      error: describeError(error),
      stopReason: null,
      usage: null,
      schemaOk: false,
      parsed: null,
      filled: filledOf(null),
    };
  }
}

/**
 * 유료 호출 없이 "양쪽이 같은 바디를 보내는가"만 확인한다.
 * 자격증명도 네트워크도 쓰지 않는다(클라이언트를 만들지 않는다).
 */
function dryRun(fixtures: Fixture[], platforms: readonly Platform[]): void {
  write(`# --dry-run: 요청 바디만 출력합니다. 유료 호출 0회.\n\n`);
  for (const fixture of fixtures) {
    const params = buildParams(fixture);
    const bodyChars = JSON.stringify(params).length;
    write(`## fixture: ${fixture.id}\n`);
    write(`- 본문 ${fixture.text.length}자, 바디 전체 ${bodyChars}자\n`);
    write(`- known: ${JSON.stringify(fixture.known)}\n`);
    for (const platform of platforms) {
      write(`- ${platform} 모델: ${modelFor(platform)}\n`);
    }
    write(
      `\n모델 ID를 뺀 바디(양쪽 공통):\n\`\`\`json\n${JSON.stringify(params, null, 2)}\n\`\`\`\n\n`,
    );
  }
  write(
    [
      `전송 직전에 Bedrock SDK가 추가로 바꾸는 것(바디를 여기서 볼 수는 없다):`,
      `  - anthropic_version: "bedrock-2023-05-31" 을 바디에 주입`,
      `  - model 을 바디에서 빼고 경로로 옮김 (/model/{model}/invoke)`,
      `  - anthropic-beta 헤더가 있으면 바디의 anthropic_beta 로 이동`,
      `  - SigV4 서명`,
      `Claude API는 위 변환 없이 model 을 바디에 담아 보낸다.`,
      ``,
    ].join("\n"),
  );
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const all = loadFixtures();
  const fixtures = options.smoke ? all.slice(0, 1) : all;

  if (options.dryRun) {
    dryRun(fixtures, options.platforms);
    return;
  }

  const { platforms, reps } = options;
  const calls = fixtures.length * reps * platforms.length;
  write(
    `${options.smoke ? "스모크" : "본 측정"}: fixture ${fixtures.length}건 × ` +
      `${platforms.length}플랫폼 × ${reps}회 = 유료 ${calls}회\n\n`,
  );

  const records: CallRecord[] = [];
  const streak: Record<Platform, number> = { claude: 0, bedrock: 0 };
  let aborted: string | null = null;
  let n = 0;

  for (let rep = 1; rep <= reps; rep += 1) {
    for (const [index, fixture] of fixtures.entries()) {
      // 같은 입력의 두 호출을 붙여 보내고(네트워크 조건을 비슷하게),
      // 순서는 반복·fixture마다 뒤집어 순서 편향을 줄인다.
      const order =
        (rep + index) % 2 === 0 ? platforms : [...platforms].reverse();
      for (const platform of order) {
        if (n > 0) await new Promise((r) => setTimeout(r, GAP_MS));
        n += 1;
        const record = await callOnce(platform, fixture, rep);
        records.push(record);
        write(
          `[${n}/${calls}] ${record.platform} ${record.id} rep${rep} ` +
            `${record.latencyMs}ms ${record.ok ? "ok" : `실패(${record.error?.name})`}\n`,
        );
        streak[platform] = record.ok ? 0 : streak[platform] + 1;
        if (streak[platform] >= FAIL_LIMIT) {
          aborted = `${platform} 연속 ${FAIL_LIMIT}회 실패로 ${n}/${calls}회에서 중단`;
          break;
        }
      }
      if (aborted) break;
    }
    if (aborted) break;
  }
  if (aborted) write(`\n!! ${aborted}\n`);

  const stamp =
    new Date().toISOString().replace(/[:.]/g, "-") +
    (platforms.length === 1 ? `-${platforms[0]}-only` : "");
  const markdown =
    (aborted ? `> 중단: ${aborted}\n\n` : "") +
    report(records, fixtures, platforms, reps);

  mkdirSync(OUT_DIR, { recursive: true });
  writeFileSync(
    path.join(OUT_DIR, `${stamp}.json`),
    JSON.stringify(
      {
        startedAt: stamp,
        label: options.smoke ? "스모크" : "본 측정",
        platforms,
        models: { claude: CLAUDE_MODEL, bedrock: BEDROCK_MODEL },
        region: BEDROCK_REGION,
        reps,
        aborted,
        records,
      },
      null,
      2,
    ),
  );
  writeFileSync(path.join(OUT_DIR, `${stamp}.md`), markdown);
  write(`\n${markdown}\n→ results/${stamp}.{json,md}\n`);
  if (aborted) process.exitCode = 1;
}

/** 마크다운 표 한 장. */
function md(head: string[], rows: string[][]): string {
  return [
    `| ${head.join(" | ")} |`,
    `| ${head.map(() => "---").join(" | ")} |`,
    ...rows.map((r) => `| ${r.join(" | ")} |`),
  ].join("\n");
}

const mean = (xs: number[]) =>
  xs.length ? Math.round(xs.reduce((a, b) => a + b, 0) / xs.length) : null;
const show = (value: number | null) => (value === null ? "-" : String(value));

/** requiredSkills는 순서를 보지 않는다. 값 집합이 같으면 일치로 센다. */
function sameField(
  field: Field,
  a: Extraction | null,
  b: Extraction | null,
): boolean {
  if (!a || !b) return false;
  if (field === "requiredSkills") {
    return (
      JSON.stringify([...a.requiredSkills].sort()) ===
      JSON.stringify([...b.requiredSkills].sort())
    );
  }
  return a[field] === b[field];
}

function report(
  records: CallRecord[],
  fixtures: Fixture[],
  platforms: readonly Platform[],
  reps: number,
): string {
  const sections: string[] = [];

  sections.push(
    `## 플랫폼 요약\n\n` +
      md(
        [
          "플랫폼",
          "호출",
          "성공",
          "스키마 OK",
          "latency 평균(전체)",
          "latency 평균(반복1 제외)",
          "최소",
          "최대",
          "입력토큰 평균",
          "출력토큰 평균",
        ],
        platforms.map((platform) => {
          const rows = records.filter((r) => r.platform === platform);
          const ok = rows.filter((r) => r.ok);
          const later = ok.filter((r) => r.rep > 1).map((r) => r.latencyMs);
          const lat = ok.map((r) => r.latencyMs);
          return [
            platform,
            String(rows.length),
            `${ok.length}/${rows.length}`,
            `${rows.filter((r) => r.schemaOk).length}/${rows.length}`,
            show(mean(lat)),
            reps > 1 ? show(mean(later)) : "-",
            show(lat.length ? Math.min(...lat) : null),
            show(lat.length ? Math.max(...lat) : null),
            show(mean(ok.map((r) => r.usage?.input ?? 0))),
            show(mean(ok.map((r) => r.usage?.output ?? 0))),
          ];
        }),
      ) +
      `\n\n리전이 다르므로(${BEDROCK_REGION} vs Anthropic 엔드포인트) latency 차이에는 모델 외 요인이 섞인다.`,
  );

  sections.push(
    `## 호출별\n\n` +
      md(
        [
          "플랫폼",
          "id",
          "rep",
          "ms",
          "stop_reason",
          "in/out",
          "채운 필드",
          "에러",
        ],
        records.map((r) => [
          r.platform,
          r.id,
          String(r.rep),
          String(r.latencyMs),
          r.stopReason ?? "-",
          r.usage ? `${r.usage.input}/${r.usage.output}` : "-",
          EXTRACTED_FIELDS.filter((f) => r.filled[f]).join(",") || "-",
          r.error
            ? `${r.error.name}${r.error.status ? ` ${r.error.status}` : ""}: ${r.error.message.slice(0, 80)}`
            : "-",
        ]),
      ),
  );

  if (platforms.length === 2) {
    const mismatches: string[] = [];
    sections.push(
      `## 같은 입력, 두 플랫폼 필드 일치 (반복별 쌍 기준)\n\n` +
        md(
          ["id", ...EXTRACTED_FIELDS],
          fixtures.map((fixture) => {
            const pairs = Array.from({ length: reps }, (_, i) => i + 1).map(
              (rep) => ({
                rep,
                claude:
                  records.find(
                    (r) =>
                      r.id === fixture.id &&
                      r.rep === rep &&
                      r.platform === "claude",
                  )?.parsed ?? null,
                bedrock:
                  records.find(
                    (r) =>
                      r.id === fixture.id &&
                      r.rep === rep &&
                      r.platform === "bedrock",
                  )?.parsed ?? null,
              }),
            );
            return [
              fixture.id,
              ...EXTRACTED_FIELDS.map((field) => {
                const agree = pairs.filter((p) =>
                  sameField(field, p.claude, p.bedrock),
                );
                for (const p of pairs) {
                  if (!sameField(field, p.claude, p.bedrock)) {
                    mismatches.push(
                      `- ${fixture.id} rep${p.rep} ${field}: claude=${JSON.stringify(p.claude?.[field] ?? null)} / bedrock=${JSON.stringify(p.bedrock?.[field] ?? null)}`,
                    );
                  }
                }
                return `${agree.length}/${pairs.length}`;
              }),
            ];
          }),
        ) +
        (mismatches.length
          ? `\n\n### 불일치\n${mismatches.join("\n")}`
          : `\n\n불일치 없음.`),
    );
  }

  return sections.join("\n\n");
}

await main();
