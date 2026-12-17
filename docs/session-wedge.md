# 레인 세션 교착: 판별 신호와 복구

**상태: 구현.** duty는 이제 팬 화면 한 줄만 보고 교착을 선언하지 않는다. 세 가지 증거가 같은 창 동안 함께 맞을 때만
`[WEDGED <key>]`로 리드에게 한 번 알리고, 복구는 `dori recover <key>`가 체크포인트 보존부터 대체 레인 시작까지
수행한다.

## 판별 신호

`src/lane-wedge.ts`의 `WEDGE_SILENT_MS`(10분) 동안 다음 세 조건이 **모두** 참이어야 한다.

| 조건 | 측정 | 근거가 없을 때 |
| --- | --- | --- |
| (a) 트랜스크립트 무기록 | 레인 레코드의 `lastTranscriptAt`(mtime)이 `WEDGE_SILENT_MS`보다 오래됨 | 트랜스크립트 파일을 못 찾으면 교착 판정 없음 |
| (b) 워크트리 자식 프로세스 없음 | 팬 foreground/agent 프로세스 아래의 **비에이전트** 자손 프로세스가 0개 (`worktreeChildren`) | 프로세스 표를 못 읽으면 의심(doubt), 교착 판정 없음 |
| (c) 팬 turn 상태 정지 | `probe.status === "working"`이고 화면 출력 영역 다이제스트가 `WEDGE_SILENT_MS` 동안 변하지 않음. `probe.turn`을 보고하는 런타임(hc)은 turn 값도 같은 동안 유지되어야 하고, `herdr`는 turn을 제공하지 않으므로 화면 다이제스트만으로 판정 | 화면을 못 읽으면 의심, 교착 판정 없음 |

- 트랜스크립트는 `~/.omo/agent/sessions/<project>/*.jsonl` 중 헤더의 `cwd`가 레인의 체크아웃과 같고 파일 앞 64KB 안에
  그 레인의 kickoff(`Your lane key is <key>`와 키 경계 문자)가 있는 가장 최근 파일이다(`src/lane-transcript.ts`).
  레인 레코드에 `transcriptPath`, `lastTranscriptAt`을 남긴다.
- `src/lane-wedge.ts`의 `judgeWedge`는 화면이 바뀌거나(`hc`는 turn도) 바뀌면 `lane.wedge.movedAt`을 다시 찍어 동결 시계를 초기화하고,
  조건이 하나라도 깨지면 `wedge.alertedAt`을 지운다.
- `duty`는 (1) working에서 5분 정지해 `waiting`으로 강등된 레인(`demotedAt` 있음), (2) 스스로 WAITING을 보고했다가
  `probe.status === "working"`으로 돌아온 레인, (3) follow-up 턴이 도는 `ready` 레인이
  `probe.status === "working"`일 때 이 신호를 평가한다. 맞으면 그 턴에서 한 번만
  `{ lane, action: "wedged" }` 이벤트와 로그 `kind: "wedged"`를 남기고 리드에게
  `[WEDGED <key>] agent loop wedged: ... dori recover <key>`를 보낸다. 교착으로 판정된 레인은 일반 넛지/ESCALATE
  경로를 타지 않는다.
- 트랜스크립트가 계속 쓰이면 그 mtime을 활동으로 반영해 `lastActivityAt`을 갱신한다. 따라서 **팬 리페인트만
  멈추고 에이전트 루프는 살아 있는** 레인은 working으로 남고 교착으로 불리지 않는다. 긴 eval이 실제 자식
  프로세스를 돌리고 있거나(예: `bun test`, `bun run`), 팬 타이머가 계속 리페인트하거나, 트랜스크립트가 자라는
  동안에는 조건이 깨져 오탐하지 않는다.

## 2026-12-13 두 사례에서 좁힌 재현 조건

원본 기록: `~/.dori/lanes/<key>.json`, `~/.omo/agent/sessions/<project>/*.jsonl`(트랜스크립트 mtime 포함).

### 사례 A — `omostats-monthly-windows` (`hc:t2x`)

- 관측(기록): 트랜스크립트 마지막 쓰기 `2026-12-13T03:23:01.402Z`(12:23 KST), 레인은 `04:50:01Z`에 drop될 때까지
  87분 무기록. 마지막 트랜스크립트 엔트리는 assistant의 `eval` toolCall이고, 그 코드는
  `tool.bash({ command: "cd .../worktrees/omostats-monthly-windows && bun run .../capture.ts 2>&1 | tail -40", timeout: 300 })`로
  시작한다. 그 뒤 toolResult 엔트리가 없다. 직전 toolResult는 `capture.ts`의 `WebView.cdp(): no session` 오류였다.
- `capture.ts`는 `new Bun.WebView({ backend: "chrome" })`로 페이지를 열고 `navigate`/`evaluate`/CDP 스크린샷을 수행한다.
  `eval` 출력은 `out.text.slice(0, 4000)`으로 자르는 작은 출력이고 `capture.ts`도 캡처당 한 줄만 찍는다.
- 같은 시각 팬 화면은 `Running eval (33s • esc to interrupt)`에서 멈춰 있었고, 워크트리에는 실행 중인 bun/node 자식
  프로세스가 없었다.
- 추론: 큰 eval 출력이나 순수 출력 크기가 아니라, **eval/js 셸 안에서 `tool.bash`로 장기 실행 자식(`bun run
  capture.ts`, Chrome WebView/CDP)을 돌리던 포그라운드 호출 경로**가 교착 후보였다. 자식 프로세스가 사라진 뒤에도
  eval 결과가 에이전트 루프로 돌아오지 않았고 트랜스크립트와 TUI 타이머가 함께 멈췄다. 다만 세션 자체가 왜 그
  시점에 멈췄는지에 대한 근거는 기록에 없으므로(`record is silent`), 재현은 "이 호출 형태에서 발생했다"는
  상관까지다.

### 사례 B — `lead-inbound-swallowed-2` (`hc:t2s`)

- 관측(기록): 트랜스크립트 마지막 쓰기 `2026-12-13T03:20:21.932Z`(12:20 KST)의 assistant 텍스트 응답이고, 그
  뒤 90분 넘게 새 엔트리가 없다. 레인은 `02:52:24Z`에 이미 READY였다. 워크트리는 clean이었고, 팬은
  `Working (7s)`를 표시했다.
- 마지막 엔트리에는 진행 중인 toolCall이 없다. 즉 이 교착은 도구 실행 중이 아니라 **새 턴이 시작된 직후, 모델 응답이나
  도구 호출이 트랜스크립트에 한 줄도 쓰이기 전에** 걸린 것이다. 어떤 입력이 그 follow-up 턴을 시작했는지는 기록에
  없다(`record is silent`).
- 추론: 사례 A와 달리 도구 출력 크기·장기 실행 서버·자식 프로세스와 무관한 **에이전트 루프 정지**다. 그래서 판별식은
  트랜스크립트 무기록과 무자식 프로세스만으로는 부족하고, 팬 turn 상태 정지까지 함께 봐야 하며, `ready` 레인의
  working 턴도 감시해야 한다.

### 리페인트 정지와 루프 정지의 구분

- 팬 리페인트만 멈춤: 화면 다이제스트는 고정인데 트랜스크립트 mtime이 전진 → 루프는 살아 있음. 교착 아님.
- 에이전트 루프 정지: 트랜스크립트 mtime이 멈춤(또는 새 턴 기록 없음) + 비에이전트 자식 프로세스 없음 + 팬
  화면 다이제스트(및 hc의 `probe.turn`) 고정 → 교착 신호 성립.
- 정상적인 긴 eval: 트랜스크립트는 eval 결과가 나올 때까지 조용할 수 있지만, (b) 자식 프로세스가 있거나
  (c) 타이머/출력이 계속 그려지므로 교착이 아니다.

## 복구 절차

### 자동: `dori recover`

```
dori recover <key> [--brief FILE] [--as NEWKEY] [--model M] [--category C] [--cwd DIR] [--group G]
```

`src/lane-recover.ts`가 다음을 순서대로 수행한다(실패하면 그 단계에서 멈추고 이유를 출력).

1. **대상 확인과 브리프 확보**: 원격(`machine` 있는 `--on`) 레인과 `herdr`/`hc`가 아닌 런타임(`omo-host`)은
   아무것도 바꾸지 않고 거부한다. 대체 키(`--as`, 기본 `<key>-N`)는 기존 레인 레코드나
   `$DORI_HOME/briefs/<newkey>.md` 파일이 있으면 변경 전에 거부하고, 기본 키는 둘 다 비어 있는 후보를 고른다.
   대체 브리프(`--brief`, 없으면 원래 `lane.brief`)를 먼저 읽고 원래 레인 브리프의 이전 `## Lane rules` 꼬리는
   잘라낸다.
2. **체크포인트 커밋 보존**: 레인 워크트리가 dirty면 `git add -A` + `git commit --no-verify -m "wip: <key>
   checkpoint before wedge recovery"`로 보존한다(WIP 체크포인트는 최종 포맷/린트 pre-commit 훅에 막히면 안 된다).
   HEAD가 `baseSha`와 다르면 레포에 `refs/dori/checkpoints/<key>/<sha12>` ref를 만들어 체크포인트를 고정한다.
   커밋이 없으면 checkpoint=none으로 계속한다. 이 단계는 `done --drop`이 브랜치를 지우기 전에 해야 한다.
3. **세션 종료 + 레인 drop(사유 포함)**: `done --drop` 경로로 팬 세션을 닫고, 워크트리와 `lane/<key>` 브랜치를
   제거하고, 레인 레코드에 사유를 남긴다:
   `wedge recovery: session ended; checkpoint <sha12> preserved at refs/dori/checkpoints/<key>/<sha12>`.
   새 레인은 기본으로 `<key>-2`, `<key>-3`처럼 비어 있는 새 키를 쓰므로(`--as`로 지정 가능) 원래 키의 dropped
   레코드와 사유가 이력으로 남는다.
4. **체크포인트 보존 확인**: drop 후 레포에서 `git rev-parse --verify <ref>^{commit}`이 그 sha를 돌려주는지
   확인한다.
5. **대체 레인 시작**: `$DORI_HOME/briefs/<newkey>.md`에 대체 브리프를 배타적 생성(덮어쓰기 금지)으로 쓰고
   `dori start` 경로로 새 레인을 연다.
   브리프에는 명시적으로 다음이 들어간다:
   `Merge the prior checkpoint first, then do only what remains:` → `git merge --no-edit <sha>` → 원래 브리프 전문.
   모델/카테고리/레포는 원래 레인에서 상속하고, 그룹은 `--group` 또는 호출자 기본값을 쓴다.
   성공 출력:
   `RECOVERED <key> replacement=<newkey> pane=<ref> checkpoint=<sha|none> ref=<ref|none> brief=<path>`.

### 수동 절차 (같은 순서)

```sh
# 1. 체크포인트 커밋 (dirty 일 때만; clean 이면 현재 HEAD가 체크포인트)
git -C <worktree> status --porcelain
git -C <worktree> add -A && git -C <worktree> commit --no-verify -m "wip: <key> checkpoint before wedge recovery"
git -C <worktree> rev-parse HEAD

# 2. 브랜치 삭제 전에 체크포인트 ref 보존
git -C <repo> update-ref refs/dori/checkpoints/<key>/<sha12> <sha>

# 3. 세션 종료 + 레인 drop (사유 포함)
dori done --drop <key> --reason "wedge recovery: session ended; checkpoint <sha12> preserved at refs/dori/checkpoints/<key>/<sha12>"

# 4. 체크포인트 보존 확인
git -C <repo> rev-parse --verify refs/dori/checkpoints/<key>/<sha12>^{commit}   # == <sha>

# 5. 대체 레인 브리프 작성: "Merge the prior checkpoint first, then do only what remains" + git merge --no-edit <sha> + 원래 브리프
dori start <newkey> --brief <replacement-brief> --cwd <repo>
```

리드는 레인 워크트리에 코드를 직접 쓰지 않는다. 복구는 이미 워크트리에 있는 변경을 커밋·보존하고, 남은 작업은
대체 레인이 수행한다.

## 한계

- 로컬 hc/herdr TUI omo 레인의 로컬 트랜스크립트만 읽는다. `--on` 원격 레인과 `omo-host` 레인은 로컬 트랜스크립트
  증거가 없어 교착으로 판정하지 않는다(의심으로 남김). `dori recover`도 같은 경계로 로컬 `herdr`/`hc` 레인만
  허용하고 원격·`omo-host` 레인은 변경 전에 거부한다.
- (b)는 팬 foreground/agent 프로세스의 자손 기준이다. 워크트리에서 시작했지만 부모가 바뀌어(reparented)
  떨어진 프로세스는 보지 않는다.
- duty는 교착을 자동으로 닫지 않는다. 리드에게 한 번 알리고, 복구는 `dori recover`로 명시적으로 실행한다.
- `dori done --drop`은 브랜치를 삭제한다. 수동 복구에서 체크포인트 ref를 먼저 만들지 않으면 커밋이 사라진다.

## 테스트

- `test/lane-wedge.test.ts`: 세 조건 조합(`judgeWedge`), 에이전트 엔진 스택 제외와 실제 자식 프로세스 검출, 의심 처리,
  트랜스크립트 선택(정확한 lane key 경계 포함), `defaultDeps`의 `DORI_OMO_SESSIONS` 연결.
- `test/lane-wedge-duty.test.ts`: 관측된 두 사례, 긴 eval 자식 프로세스 오탐 방지, 타이머 리페인트, 트랜스크립트가
  자라는 리페인트 정지, 프로세스 표/트랜스크립트 부재, idle 레인의 일반 ESCALATE, 경고 1회/해제/재경고 수명주기.
- `test/lane-wedge-hc.test.ts`: hc 레인의 `probe.turn`으로 동결 판정, turn이 전진하면 동결 시계 재시작,
  WAITING 뒤 working 턴에서 교착한 레인 감지, 팬 read 중 migration이 시작된 레인 무변경.
- `test/lane-recover.test.ts`: dirty 체크포인트 커밋·보존·drop 사유·대체 브리프, clean 체크포인트 보존과 대체
  레인의 실제 `git merge`, CLI `RECOVERED` 출력(`ref=none` 포함), `--as`/기존 brief 충돌 사전 거부, 원격·
  `omo-host` 레인 거부, 실패하는 pre-commit 훅을 우회하는 체크포인트 커밋.
