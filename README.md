# bedrock-claude-compare

같은 요청 바디를 **Claude API**와 **Amazon Bedrock**에 번갈아 보내서 latency·토큰·추출 결과를 비교하는 스크립트입니다.

실습 과정과 삽질 기록: [Claude API와 Amazon Bedrock: 직접 호출해 본 기록](https://wobble-doodle.vercel.app/blog/claude-api-vs-amazon-bedrock)

측정 결과 요약(fixture 5건 × 2플랫폼 × 3회 = 30회, `claude-opus-4-6`):

- 30/30 성공, 스키마 파싱 30/30
- 입력 토큰이 플랫폼별로 **완전히 동일**(56,616 / 56,616) — 같은 바디가 갔다는 근거
- 추출 필드 60쌍 중 59쌍 일치, 불일치 1건은 `requiredSkills`
- latency는 claude 2,373ms / bedrock 2,283ms이지만 **n=15로는 결론을 낼 수 없음**(리전이 다름)

> 이 저장소의 fixture는 가상 공고 1건뿐입니다. 위 숫자는 실제 공고 5건으로 측정한 것이고, 그 입력 데이터는 포함하지 않았습니다.

## 목차

1. [무엇을 비교하나](#1-무엇을-비교하나)
2. [요구사항](#2-요구사항)
3. [설치와 실행](#3-설치와-실행)
4. [AWS 쪽 준비](#4-aws-쪽-준비)
5. [fixture 포맷](#5-fixture-포맷)
6. [출력 읽는 법](#6-출력-읽는-법)
7. [측정 설계에서 일부러 정한 것](#7-측정-설계에서-일부러-정한-것)
8. [알게 된 것과 한계](#8-알게-된-것과-한계)
9. [라이선스](#9-라이선스)

---

## 1. 무엇을 비교하나

한국어 채용 공고 본문에서 네 필드(`title`, `company`, `deadline`, `requiredSkills`)를 구조화 출력으로 뽑는 요청을 두 경로로 보냅니다.

|            | Claude API          | Bedrock                        |
| ---------- | ------------------- | ------------------------------ |
| 클라이언트 | `@anthropic-ai/sdk` | `@anthropic-ai/bedrock-sdk`    |
| 인증       | API 키              | SigV4 (IAM)                    |
| 모델 ID    | `claude-opus-4-6`   | `anthropic.claude-opus-4-6-v1` |

**같은 바디임을 어떻게 보장하나**: `prompt.ts`의 `buildParams()` 하나에서 바디가 나오고, 호출부는 거기에 모델 ID만 끼웁니다. 플랫폼별 분기가 없으므로 바디가 어긋날 수 없습니다. `--dry-run`으로 눈으로 확인할 수 있고, 측정 후에는 입력 토큰 수가 플랫폼별로 같은지로 교차 검증합니다.

두 SDK는 코어가 같습니다. `AnthropicBedrock`은 `BaseAnthropic`을 상속하므로 `beta.messages.parse`와 `zodOutputFormat`을 그대로 씁니다. 전송 직전에 Bedrock용으로 바디를 바꾸는 부분만 다릅니다(§4 아래 `--dry-run` 출력 참고).

## 2. 요구사항

- **Node 22.18 이상.** 이 버전부터 `.ts` 파일을 플래그 없이 바로 실행합니다(타입 스트리핑). 그래서 `tsx`·`ts-node`·빌드 단계가 없습니다.
  - 더 낮은 Node에서는 `npx tsx compare.ts --dry-run` 으로 돌리세요.
- Anthropic API 키
- AWS 자격증명과 Bedrock 모델 접근 권한 (§4)

Node는 타입을 지우기만 하고 검사하지 않습니다. 타입 검사는 `npm run typecheck`가 합니다.

## 3. 설치와 실행

```bash
npm install
cp .env.example .env.local   # 값을 채웁니다
```

| 명령                | 유료 호출         | 용도                                              |
| ------------------- | ----------------- | ------------------------------------------------- |
| `npm run dry`       | **0회**           | 요청 바디만 출력. 자격증명도 네트워크도 쓰지 않음 |
| `npm run smoke`     | 2회               | fixture 1건 × 2플랫폼. 권한·파라미터 확인         |
| `npm run compare`   | fixture수 × 2 × 3 | 본 측정(기본 3회 반복)                            |
| `npm run typecheck` | 0회               | `tsc --noEmit`                                    |

옵션(`npm run compare -- --옵션` 또는 `node compare.ts --옵션`):

| 옵션                             | 뜻                                                                         |
| -------------------------------- | -------------------------------------------------------------------------- |
| `--dry-run`                      | 호출하지 않고 바디만 출력                                                  |
| `--smoke`                        | fixture 1건, 1회만                                                         |
| `--platform=claude` \| `bedrock` | 한쪽만 호출. 결과 파일명에 `-<platform>-only`가 붙어 본 측정과 섞이지 않음 |
| `--repeats=N`                    | 반복 횟수(기본 3)                                                          |

`.env.local`은 스크립트가 직접 읽습니다. `node --env-file=.env.local compare.ts`로 넘겨도 됩니다.

돈을 쓰기 전에: `--dry-run`으로 바디를, `--smoke`로 권한을 확인하고 나서 본 측정을 돌리는 순서를 권합니다. 호출 수와 입력 길이는 `--dry-run` 출력에 나옵니다.

## 4. AWS 쪽 준비

Bedrock에서 Anthropic 모델을 처음 호출하기까지 걸리는 관문이 여러 개입니다. 아래는 실제로 겪은 순서입니다.

**(1) 계정 리전.** 새 AWS 가입 경험(_Sign up for AWS (new)_)으로 만든 계정은 **프로젝트 리전이 자동으로 배정되고 나중에 바꿀 수 없습니다.** 다만 리소스를 만들지 않는 Bedrock 호출은 다른 리전으로도 됩니다. 이 스크립트가 그 경우라 `AWS_REGION`으로 다른 리전을 지정해 썼습니다.

**(2) 계정 인증 대기.** 가입 직후에는 계정 인증이 끝날 때까지 모델 호출이 거부됩니다. 권한 설정 문제가 아니라 시간 문제이므로 정책을 고치지 말고 기다리세요.

**(3) 모델 선택.** 신규 계정에서 Opus 5는 `not available for this account`로 거부됐습니다. 원인에 대한 공식 설명은 찾지 못했습니다 — **신규 계정에 상위 모델이 바로 열리지 않는 것으로 보이지만 추정입니다.** 그래서 비교는 Opus 4.6으로 했습니다.

**(4) Free plan은 cross-Region 추론이 안 됩니다.** In-Region으로 호출해야 하므로, 쓰려는 모델의 **모델 카드에서 In-Region을 지원하는 리전과 모델 조합**을 먼저 확인하세요.

**(5) Anthropic 첫 사용 신청서(FTU, use case details).** **Opus 4.7 이전 모델에만 필요합니다.** 제출 후 반영까지 15분쯤 걸립니다. 모델을 바꾸면 이 요구사항도 달라지므로 다시 확인하세요.

**(6) IAM 정책.** `iam-policy.example.json`을 참고하세요. `<REGION>`과 `<AWS_ACCOUNT_ID>`는 자리표시자입니다.

- `bedrock:InvokeModel` — foundation model ARN에는 **계정 번호가 들어가지 않습니다**(`arn:aws:bedrock:<REGION>::foundation-model/...`, 계정 자리가 빈칸).
- `aws-marketplace:ViewSubscriptions`, `aws-marketplace:Subscribe` — Bedrock이 모델 접근을 Marketplace 구독으로 처리하기 때문에 필요하고, `Resource`는 `*`여야 합니다. 이게 없으면 403이 납니다.
- 세 번째 statement(`inference-profile`)는 **inference profile을 쓸 때만** 필요합니다. 여기에만 계정 번호가 들어갑니다. 모델 ID로 직접 호출하는 이 스크립트에는 필요하지 않습니다.

정책을 고친 뒤 **반영까지 몇 분 걸립니다.** 바꾼 직후의 403은 정책이 틀린 것이 아닐 수 있습니다.

### 자주 만나는 에러

| 증상                                                                                                                                    | 뜻                                     | 할 일                                                                                                        |
| --------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `404 Model use case details have not been submitted for this account`                                                                   | FTU 양식 미제출 (계정 단위 게이트)     | 양식 제출 후 15분 대기. 파라미터 문제가 아님                                                                 |
| `403 ... not authorized to perform the required AWS Marketplace actions (aws-marketplace:ViewSubscriptions, aws-marketplace:Subscribe)` | IAM에 Marketplace 액션 없음            | 정책 추가 후 몇 분 대기. 같은 에러가 반복되면 정책이 붙은 주체가 맞는지 `aws sts get-caller-identity`로 확인 |
| 가입 직후 호출이 거부됨                                                                                                                 | 계정 인증 미완료                       | 인증이 끝날 때까지 대기. 정책을 고쳐도 해결되지 않음                                                         |
| `not available for this account` (모델)                                                                                                 | 그 계정에서 해당 모델이 열려 있지 않음 | 다른 모델로 바꾸거나(§4-3) 모델 카드에서 지원 리전 확인                                                      |
| `ValidationException`                                                                                                                   | 모델 ID나 리전이 잘못됨                | 리전별 모델 ID 확인. 서명 문제는 403으로 나옴                                                                |
| `It looks like you're running in a browser-like environment`                                                                            | 테스트 러너가 jsdom 환경               | Node 환경에서 실행. 이 스크립트는 해당 없음                                                                  |

## 5. fixture 포맷

`fixtures/*.json`을 전부 읽습니다. 모양은 이렇습니다:

```json
{
  "id": "sample-frontend",
  "known": {
    "title": "프론트엔드 개발자 (가상 공고)",
    "company": null,
    "deadline": null,
    "requiredSkills": []
  },
  "text": "공고 본문 전체..."
}
```

| 키      | 뜻                                                                                                      |
| ------- | ------------------------------------------------------------------------------------------------------- |
| `id`    | 결과 표에 쓰이는 이름                                                                                   |
| `known` | 이미 알아낸 값. 빈 필드(`null`·`[]`)만 LLM이 채웁니다. JSON-LD나 OG 메타태그로 먼저 긁은 값을 넣는 자리 |
| `text`  | 공고 페이지 본문                                                                                        |

`_note` 같은 추가 키는 무시됩니다.

**들어 있는 fixture는 가상 공고 1건(`sample-frontend.json`)뿐입니다.** 실제 회사도 실제 공고도 아니고, 이 저장소를 위해 지어낸 글입니다. 파일 안에도 `_note`로 밝혀 두었습니다.

자기 데이터로 측정하려면 같은 모양의 JSON을 `fixtures/`에 넣으세요. `.gitignore`가 `fixtures/*.json`을 제외하고 `fixtures/sample-*.json`만 추적하므로, 실제 공고 본문이 실수로 커밋되지 않습니다.

## 6. 출력 읽는 법

콘솔에 진행 상황이 한 줄씩 찍히고, 끝나면 `results/<타임스탬프>.json`과 `.md`가 생깁니다(`results/`도 gitignore 대상 — 입력 본문과 추출값이 그대로 들어갑니다).

표 세 개가 나옵니다.

1. **플랫폼 요약** — 호출 수, 성공, 스키마 파싱, latency(평균/최소/최대), 토큰 평균
2. **호출별** — 한 줄에 한 호출. `stop_reason`, `in/out` 토큰, 채운 필드, 에러
3. **필드 일치** — 같은 입력에 대해 두 플랫폼 결과가 같은지 반복별 쌍으로 셉니다. 다르면 `### 불일치`에 양쪽 값을 그대로 적습니다. `requiredSkills`는 순서를 무시하고 값 집합으로 비교합니다

latency 평균을 **"전체"와 "반복 1회 제외"** 두 개로 내는 이유: 첫 호출이 느릴 수 있어서, 그 영향을 받은 평균과 받지 않은 평균을 같이 보려는 것입니다.

## 7. 측정 설계에서 일부러 정한 것

| 결정                                  | 이유                                                                                         |
| ------------------------------------- | -------------------------------------------------------------------------------------------- |
| `maxRetries = 0`                      | 재시도가 섞이면 latency가 오염되고 실패가 평균에 가려집니다                                  |
| 호출 사이 500ms                       | 레이트리밋 버스트 회피                                                                       |
| 같은 입력의 두 호출을 붙여서 보냄     | 두 플랫폼이 비슷한 네트워크 조건을 만나게                                                    |
| 플랫폼 순서를 반복·fixture마다 뒤집음 | "먼저 호출한 쪽이 느리다" 같은 순서 편향 제거                                                |
| 같은 플랫폼 연속 3회 실패 시 중단     | 한쪽이 계속 죽으면 남은 호출은 돈만 씁니다                                                   |
| `betas`/`fallbacks` 미사용            | Bedrock은 서버사이드 폴백을 지원하지 않습니다. 한쪽만 켜면 비교가 깨집니다                   |
| 모델은 `claude-opus-4-6`              | 측정 당시 Bedrock에서 접근 가능한 모델이었습니다. 운영 서비스가 쓰는 모델과 다를 수 있습니다 |

## 8. 알게 된 것과 한계

**직접 확인한 것**

- 두 플랫폼에서 `beta.messages.parse` + `zodOutputFormat`(구조화 출력)과 `output_config.effort`가 모두 동작합니다.
- 입력 토큰 수가 플랫폼별로 정확히 같았습니다 → 같은 바디가 전송된다는 근거.
- 실패는 대부분 **계정·IAM 관문**에서 나고, 파라미터 문제로는 거의 나지 않았습니다. 404(FTU)와 403(Marketplace)이 그렇습니다.
- `deadline`은 양쪽 모두 모든 입력에서 `null`이었습니다. "상시채용"류 표기를 날짜로 만들지 않는다는 뜻으로, 프롬프트 지시대로 동작한 것입니다.

**한계**

- 리전이 다릅니다(Bedrock은 `AWS_REGION`, Claude API는 Anthropic 엔드포인트). **latency 차이에는 모델 외 요인이 섞여 있습니다.**
- n=15는 latency 결론을 내기에 부족합니다. 위 숫자는 "크게 다르지 않았다" 정도로만 읽어야 합니다.
- 모델이 `opus-4-6`이므로 다른 모델에서 그대로 성립하지 않습니다.

### `@anthropic-ai/bedrock-sdk`를 0.36.0으로 고정한 이유

캐럿 없이 `"0.36.0"`으로 박아 두었습니다. 1.x로 올리면 **Bedrock에 보내는 API 버전이 바뀝니다.**

|                            | 0.36.0                              | 1.x                                           |
| -------------------------- | ----------------------------------- | --------------------------------------------- |
| 요구하는 코어 SDK          | `@anthropic-ai/sdk >=0.115.1 <1`    | `>=1.16.0 <2`                                 |
| 바디의 `anthropic_version` | `'bedrock-2023-05-31'` **하드코딩** | `anthropic-version` **헤더 값을 그대로 옮김** |

1.0.0 CHANGELOG(2026-10-21)에 `BREAKING CHANGES: add support for new API version 2026-10-21`로 적혀 있고, 코어 SDK 1.x는 `anthropic-version: 2026-10-21`을 보냅니다. 1.x 클라이언트는 그 값을 Bedrock 바디의 `anthropic_version`으로 옮기므로, 0.36.0과는 다른 API 버전으로 호출하게 됩니다.

**Claude 공식 문서도 이 모델들에는 메이저 0을 설치하라고 안내합니다.** [Claude on Amazon Bedrock (bedrock-runtime)](https://platform.claude.com/docs/en/build-with-claude/claude-on-amazon-bedrock-legacy) 페이지의 TypeScript 탭 설치 명령이 이렇습니다:

```bash
npm install @anthropic-ai/bedrock-sdk@0
```

같은 페이지의 경고가 이유를 밝힙니다 — 최신 SDK는 기본으로 API 버전 `2026-10-21`을 보내는데, 그 페이지 모델 표에서 **4.6 이하 번호의 모델은 Bedrock에서 `2026-10-21`을 지원하지 않고, 그 버전을 보낸 요청은 400을 받을 수 있습니다.** 이 저장소가 쓰는 `claude-opus-4-6`이 바로 그 범위입니다. (Boto3처럼 AWS SDK로 `InvokeModel`을 직접 부를 때는 `anthropic_version`을 요청 바디에 직접 넣으므로 이 기본값이 적용되지 않습니다.)

올리려면 코어 SDK도 1.x로 함께 올려야 하고(두 버전 범위가 겹치지 않음), 모델도 `2026-10-21`을 지원하는 쪽으로 함께 바꿔야 합니다. **1.x로 직접 호출해 확인하지는 않았습니다** — 위 내용은 SDK 소스·CHANGELOG와 공식 문서를 읽은 결과입니다.

## 9. 라이선스

MIT. `LICENSE` 참고.
