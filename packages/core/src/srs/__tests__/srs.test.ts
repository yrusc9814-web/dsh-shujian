/**
 * SRS 复习队列重放的回归测试（VAN-230）。
 *
 * 只从 `../index` 导入，确保 barrel 对外出口完整，并让覆盖率统计落在实现文件上。
 * 测试不依赖系统时间：所有期望日期均以固定 `YYYY-MM-DD` 字面量断言。
 */
import { describe, expect, it } from 'vitest';

import {
  addCalendarDays,
  getDueReviewItems,
  isAnswerCorrect,
  isValidCalendarDate,
  MAX_REVIEW_STAGE,
  replayReviewItems,
  reviewIntervalForStage,
  sortReviewEvents,
  type QuizAttemptReplayPayload,
  type ReviewItemState,
  type ReviewReplayEvent,
} from '../index';

/** 客观题答题载荷（默认单选题、已判分）。 */
function objectivePayload(
  questionId: string,
  isCorrect: boolean | null,
  overrides: Partial<QuizAttemptReplayPayload> = {},
): QuizAttemptReplayPayload {
  return {
    questionId,
    questionType: 'single_choice',
    status: 'graded',
    isCorrect,
    aiScore: null,
    selfRatedMastered: false,
    ...overrides,
  };
}

/** 构造答题事件。 */
function quizEvent(
  clientEventId: string,
  serverSeq: number | null,
  localSeq: number,
  localDate: string,
  payload: QuizAttemptReplayPayload,
): ReviewReplayEvent {
  return {
    clientEventId,
    serverSeq,
    localSeq,
    localDate,
    type: 'quiz_attempt',
    payload,
  };
}

/** 构造复习控制事件。 */
function controlEvent(
  clientEventId: string,
  serverSeq: number | null,
  localSeq: number,
  localDate: string,
  questionId: string,
  action: 'pause' | 'resume',
): ReviewReplayEvent {
  return {
    clientEventId,
    serverSeq,
    localSeq,
    localDate,
    type: 'review_control',
    payload: { questionId, action },
  };
}

/** 首次答错：2026-03-10 答错，创建 stage 0、次日历 +2 天的复习项。 */
const FIRST_WRONG = quizEvent('ev-wrong-1', 1, 1, '2026-03-10', objectivePayload('q1', false));

/** 复练答对。 */
const REVIEW_CORRECT = quizEvent('ev-correct-2', 2, 2, '2026-03-20', objectivePayload('q1', true));

describe('replayReviewItems -- 首答即对不入队', () => {
  it('首答即对绝不创建复习项（返回空数组）', () => {
    const events = [quizEvent('ev-first-right', 1, 1, '2026-03-10', objectivePayload('q1', true))];
    expect(replayReviewItems(events)).toEqual([]);
  });

  it('主观题首答即对（AI 分 >= 7）同样不入队', () => {
    const events = [
      quizEvent(
        'ev-first-subjective',
        1,
        1,
        '2026-03-10',
        objectivePayload('q2', null, {
          questionType: 'subjective',
          status: 'graded',
          aiScore: 8,
          selfRatedMastered: false,
        }),
      ),
    ];
    expect(replayReviewItems(events)).toEqual([]);
  });
});

describe('replayReviewItems -- 首次答错创建复习项', () => {
  it('首次答错：stage=0、active、+2 天、wrongCount=1', () => {
    expect(replayReviewItems([FIRST_WRONG])).toEqual([
      {
        questionId: 'q1',
        stage: 0,
        status: 'active',
        nextReviewDate: '2026-03-12',
        wrongCount: 1,
      },
    ]);
  });

  it('证据不足（insufficient_evidence）按答错入队', () => {
    const events = [
      quizEvent('ev-insufficient', null, 1, '2026-03-10', {
        ...objectivePayload('q1', true),
        status: 'insufficient_evidence',
      }),
    ];
    expect(replayReviewItems(events)).toEqual([
      {
        questionId: 'q1',
        stage: 0,
        status: 'active',
        nextReviewDate: '2026-03-12',
        wrongCount: 1,
      },
    ]);
  });
});

describe('sortReviewEvents -- 确定性排序', () => {
  it('已确认事件严格排在离线事件之前', () => {
    const confirmed = quizEvent(
      'ev-confirmed',
      7,
      9,
      '2026-03-05',
      objectivePayload('q1', true),
    );
    const offline = quizEvent('ev-offline', null, 0, '2026-03-01', objectivePayload('q1', false));
    const sorted = sortReviewEvents([offline, confirmed]);
    expect(sorted.map((event) => event.clientEventId)).toEqual(['ev-confirmed', 'ev-offline']);
  });

  it('同 serverSeq 按 localSeq，同 localSeq 按 clientEventId 码点序', () => {
    const a = quizEvent(
      'a-correct',
      5,
      3,
      '2026-03-10',
      objectivePayload('q1', true),
    );
    const b = quizEvent('b-wrong', 5, 3, '2026-03-10', objectivePayload('q1', false));
    const c = quizEvent('c-late-local', 5, 4, '2026-03-11', objectivePayload('q1', false));
    const d = quizEvent('d-other-seq', 4, 0, '2026-03-12', objectivePayload('q1', false));
    const sorted = sortReviewEvents([c, b, a, d]);
    expect(sorted.map((event) => event.clientEventId)).toEqual([
      'd-other-seq',
      'a-correct',
      'b-wrong',
      'c-late-local',
    ]);
    // 反向输入也必须得到同一顺序（比较器双向都被调用）。
    const reversed = sortReviewEvents([b, a]);
    expect(reversed.map((event) => event.clientEventId)).toEqual(['a-correct', 'b-wrong']);
  });

  it('离线事件之间按 localSeq，同值再按 clientEventId', () => {
    const late = quizEvent('zz-late', null, 5, '2026-03-05', objectivePayload('q1', false));
    const earlyB = quizEvent('b-early', null, 2, '2026-03-02', objectivePayload('q1', false));
    const earlyA = quizEvent('a-early', null, 2, '2026-03-02', objectivePayload('q1', false));
    const sorted = sortReviewEvents([late, earlyB, earlyA]);
    expect(sorted.map((event) => event.clientEventId)).toEqual(['a-early', 'b-early', 'zz-late']);
  });

  it('不修改输入数组，返回新数组', () => {
    const events = [REVIEW_CORRECT, FIRST_WRONG];
    const snapshot = [...events];
    const sorted = sortReviewEvents(events);
    expect(sorted).not.toBe(events);
    expect(events).toEqual(snapshot);
  });
});

describe('replayReviewItems -- 排序决定应用顺序', () => {
  it('已确认严格在前：确认的答对不推进较晚的离线答错', () => {
    // 若已确认的答对先应用（无复习项 → 直接忽略），离线答错随后创建 stage 0；
    // 若顺序反了，离线答错先建项、已确认答对再推进到 stage 1。
    const confirmedCorrect = quizEvent(
      'ev-confirmed-correct',
      9,
      5,
      '2026-03-05',
      objectivePayload('q1', true),
    );
    const offlineWrong = quizEvent(
      'ev-offline-wrong',
      null,
      1,
      '2026-03-01',
      objectivePayload('q1', false),
    );
    expect(replayReviewItems([confirmedCorrect, offlineWrong])).toEqual([
      {
        questionId: 'q1',
        stage: 0,
        status: 'active',
        nextReviewDate: '2026-03-03',
        wrongCount: 1,
      },
    ]);
  });

  it('同 serverSeq 按 localSeq 应用', () => {
    const wrong = quizEvent('ev-wrong', 4, 1, '2026-03-01', objectivePayload('q1', false));
    const correct = quizEvent('ev-correct', 4, 2, '2026-03-09', objectivePayload('q1', true));
    expect(replayReviewItems([correct, wrong])[0]).toEqual({
      questionId: 'q1',
      stage: 1,
      status: 'active',
      nextReviewDate: '2026-03-13',
      wrongCount: 1,
    });
  });

  it('同 serverSeq 同 localSeq 按 clientEventId 应用', () => {
    const correct = quizEvent('a-correct', 5, 3, '2026-03-09', objectivePayload('q1', true));
    const wrong = quizEvent('b-wrong', 5, 3, '2026-03-01', objectivePayload('q1', false));
    // 'a-correct' 先应用（无项 → 忽略），'b-wrong' 再创建 stage 0。
    expect(replayReviewItems([wrong, correct])[0]).toEqual({
      questionId: 'q1',
      stage: 0,
      status: 'active',
      nextReviewDate: '2026-03-03',
      wrongCount: 1,
    });
  });

  it('只有离线事件且 localSeq 乱序输入时仍按 localSeq 重放（防 serverSeq NULL 排最前 Bug）', () => {
    const late = quizEvent('ev-late', null, 9, '2026-03-30', objectivePayload('q1', true));
    const middle = quizEvent('ev-middle', null, 5, '2026-03-20', objectivePayload('q1', true));
    const first = quizEvent('ev-first', null, 1, '2026-03-10', objectivePayload('q1', false));
    expect(replayReviewItems([late, middle, first])[0]).toEqual({
      questionId: 'q1',
      stage: 2,
      status: 'active',
      nextReviewDate: '2026-04-06',
      wrongCount: 1,
    });
  });
});

describe('sortReviewEvents -- clientEventId 幂等去重', () => {
  it('同一 id 只保留排序后的第一条（已确认优先）', () => {
    const confirmedWrong = quizEvent(
      'dup-id',
      2,
      1,
      '2026-03-10',
      objectivePayload('q1', false),
    );
    const offlineCorrect = quizEvent(
      'dup-id',
      null,
      0,
      '2026-03-01',
      objectivePayload('q1', true),
    );
    const sorted = sortReviewEvents([offlineCorrect, confirmedWrong]);
    expect(sorted).toHaveLength(1);
    expect(sorted[0]).toBe(confirmedWrong);
    // 保留的是答错 → 创建 stage 0；若保留离线答对则结果为空。
    expect(replayReviewItems([offlineCorrect, confirmedWrong])).toEqual([
      {
        questionId: 'q1',
        stage: 0,
        status: 'active',
        nextReviewDate: '2026-03-12',
        wrongCount: 1,
      },
    ]);
  });

  it('完全相同的排序键（同 id 同 serverSeq 同 localSeq）也只应用一次', () => {
    const wrong = quizEvent('same-id', 3, 3, '2026-03-10', objectivePayload('q1', false));
    const correct = quizEvent('same-id', 3, 3, '2026-03-10', objectivePayload('q1', true));
    const sorted = sortReviewEvents([wrong, correct]);
    expect(sorted).toHaveLength(1);
    // 保留排序后第一条：两条排序键完全相等，稳定排序保留先入者（答错）。
    expect(sorted[0]).toBe(wrong);
    expect(replayReviewItems([wrong, correct])).toHaveLength(1);
  });

  it('不同 id 的事件不会被去重', () => {
    const a = quizEvent('id-a', 1, 1, '2026-03-10', objectivePayload('q1', false));
    const b = quizEvent('id-b', 2, 2, '2026-03-11', objectivePayload('q2', false));
    expect(sortReviewEvents([a, b])).toHaveLength(2);
    expect(replayReviewItems([a, b])).toHaveLength(2);
  });
});

describe('replayReviewItems -- 升阶与掌握', () => {
  it('4 级封顶进入 mastered，nextReviewDate 为 null，之后再答对状态不变', () => {
    const events: ReviewReplayEvent[] = [
      FIRST_WRONG,
      quizEvent('ev-c2', 2, 2, '2026-03-20', objectivePayload('q1', true)),
      quizEvent('ev-c3', 3, 3, '2026-03-30', objectivePayload('q1', true)),
      quizEvent('ev-c4', 4, 4, '2026-04-10', objectivePayload('q1', true)),
      quizEvent('ev-c5', 5, 5, '2026-04-30', objectivePayload('q1', true)),
      quizEvent('ev-c6', 6, 6, '2026-05-30', objectivePayload('q1', true)),
    ];
    expect(replayReviewItems(events)).toEqual([
      {
        questionId: 'q1',
        stage: MAX_REVIEW_STAGE,
        status: 'mastered',
        nextReviewDate: null,
        wrongCount: 1,
      },
    ]);
  });

  it('升阶按 1 -> 4 天、2 -> 7 天、3 -> 14 天排期', () => {
    const stageOne = replayReviewItems([FIRST_WRONG, REVIEW_CORRECT])[0];
    expect(stageOne).toEqual({
      questionId: 'q1',
      stage: 1,
      status: 'active',
      nextReviewDate: '2026-03-24',
      wrongCount: 1,
    });
    const stageTwo = replayReviewItems([
      FIRST_WRONG,
      REVIEW_CORRECT,
      quizEvent('ev-c3', 3, 3, '2026-04-01', objectivePayload('q1', true)),
    ])[0];
    expect(stageTwo?.nextReviewDate).toBe('2026-04-08');
    const stageThree = replayReviewItems([
      FIRST_WRONG,
      REVIEW_CORRECT,
      quizEvent('ev-c3', 3, 3, '2026-04-01', objectivePayload('q1', true)),
      quizEvent('ev-c4', 4, 4, '2026-04-20', objectivePayload('q1', true)),
    ])[0];
    expect(stageThree).toEqual({
      questionId: 'q1',
      stage: 3,
      status: 'active',
      nextReviewDate: '2026-05-04',
      wrongCount: 1,
    });
  });

  it('主观题复练按 AI 分 / 自评晋级', () => {
    const subjectiveWrong = quizEvent(
      'ev-sub-wrong',
      1,
      1,
      '2026-03-10',
      objectivePayload('q1', null, { questionType: 'subjective', aiScore: 3 }),
    );
    const subjectivePass = quizEvent(
      'ev-sub-pass',
      2,
      2,
      '2026-03-20',
      objectivePayload('q1', null, { questionType: 'subjective', aiScore: 7 }),
    );
    expect(replayReviewItems([subjectiveWrong, subjectivePass])[0]?.stage).toBe(1);
    const selfRated = quizEvent(
      'ev-sub-self',
      3,
      3,
      '2026-03-20',
      objectivePayload('q1', null, {
        questionType: 'subjective',
        aiScore: 2,
        selfRatedMastered: true,
      }),
    );
    expect(replayReviewItems([subjectiveWrong, selfRated])[0]?.stage).toBe(1);
  });

  it('paused 状态下答对完全不变（绝不丢失手动暂停）', () => {
    const pause = controlEvent('ev-pause', 2, 2, '2026-03-13', 'q1', 'pause');
    const answer = quizEvent('ev-c', 3, 3, '2026-03-14', objectivePayload('q1', true));
    const paused = replayReviewItems([FIRST_WRONG, pause])[0];
    expect(paused?.status).toBe('paused');
    expect(replayReviewItems([FIRST_WRONG, pause, answer])).toEqual([
      {
        questionId: 'q1',
        stage: 0,
        status: 'paused',
        nextReviewDate: '2026-03-12',
        wrongCount: 1,
      },
    ]);
  });

  it('mastered 状态下答对继续不变', () => {
    const events: ReviewReplayEvent[] = [
      FIRST_WRONG,
      quizEvent('ev-c2', 2, 2, '2026-03-20', objectivePayload('q1', true)),
      quizEvent('ev-c3', 3, 3, '2026-03-30', objectivePayload('q1', true)),
      quizEvent('ev-c4', 4, 4, '2026-04-10', objectivePayload('q1', true)),
      quizEvent('ev-c5', 5, 5, '2026-04-30', objectivePayload('q1', true)),
    ];
    expect(replayReviewItems(events)[0]?.status).toBe('mastered');
    expect(replayReviewItems(events)[0]?.nextReviewDate).toBeNull();
  });
});

describe('replayReviewItems -- 答错降阶与重新激活', () => {
  it('答错降阶 max(0, stage-1)、按新间隔重排、wrongCount+1', () => {
    const events: ReviewReplayEvent[] = [
      FIRST_WRONG,
      REVIEW_CORRECT,
      quizEvent('ev-c3', 3, 3, '2026-04-01', objectivePayload('q1', true)),
      quizEvent('ev-w3', 4, 4, '2026-04-20', objectivePayload('q1', false)),
    ];
    expect(replayReviewItems(events)[0]).toEqual({
      questionId: 'q1',
      stage: 1,
      status: 'active',
      nextReviewDate: '2026-04-24',
      wrongCount: 2,
    });
  });

  it('stage 0 再答错保持 stage 0（不出现负数）', () => {
    const events = [
      FIRST_WRONG,
      quizEvent('ev-w2', 2, 2, '2026-03-12', objectivePayload('q1', null, { isCorrect: false })),
    ];
    expect(replayReviewItems(events)[0]).toEqual({
      questionId: 'q1',
      stage: 0,
      status: 'active',
      nextReviewDate: '2026-03-14',
      wrongCount: 2,
    });
  });

  it('从 mastered 答错重新激活为 stage 3、active、按 14 天排期', () => {
    const events: ReviewReplayEvent[] = [
      FIRST_WRONG,
      quizEvent('ev-c2', 2, 2, '2026-03-20', objectivePayload('q1', true)),
      quizEvent('ev-c3', 3, 3, '2026-03-30', objectivePayload('q1', true)),
      quizEvent('ev-c4', 4, 4, '2026-04-10', objectivePayload('q1', true)),
      quizEvent('ev-c5', 5, 5, '2026-04-30', objectivePayload('q1', true)),
      quizEvent('ev-w6', 6, 6, '2026-05-10', objectivePayload('q1', false)),
    ];
    expect(replayReviewItems(events)[0]).toEqual({
      questionId: 'q1',
      stage: 3,
      status: 'active',
      nextReviewDate: '2026-05-24',
      wrongCount: 2,
    });
  });

  it('从 paused 答错重新激活', () => {
    const events = [
      FIRST_WRONG,
      controlEvent('ev-pause', 2, 2, '2026-03-12', 'q1', 'pause'),
      quizEvent('ev-w3', 3, 3, '2026-03-15', objectivePayload('q1', false)),
    ];
    expect(replayReviewItems(events)[0]).toEqual({
      questionId: 'q1',
      stage: 0,
      status: 'active',
      nextReviewDate: '2026-03-17',
      wrongCount: 2,
    });
  });
});

describe('replayReviewItems -- review_control 暂停 / 恢复', () => {
  it('pause 保留 stage、nextReviewDate、wrongCount', () => {
    const pause = controlEvent('ev-pause', 2, 2, '2026-03-11', 'q1', 'pause');
    expect(replayReviewItems([FIRST_WRONG, pause])).toEqual([
      {
        questionId: 'q1',
        stage: 0,
        status: 'paused',
        nextReviewDate: '2026-03-12',
        wrongCount: 1,
      },
    ]);
  });

  it('mastered 上的 pause 被忽略', () => {
    const events: ReviewReplayEvent[] = [
      FIRST_WRONG,
      quizEvent('ev-c2', 2, 2, '2026-03-20', objectivePayload('q1', true)),
      quizEvent('ev-c3', 3, 3, '2026-03-30', objectivePayload('q1', true)),
      quizEvent('ev-c4', 4, 4, '2026-04-10', objectivePayload('q1', true)),
      quizEvent('ev-c5', 5, 5, '2026-04-30', objectivePayload('q1', true)),
      controlEvent('ev-pause', 6, 6, '2026-05-01', 'q1', 'pause'),
    ];
    expect(replayReviewItems(events)[0]).toEqual({
      questionId: 'q1',
      stage: MAX_REVIEW_STAGE,
      status: 'mastered',
      nextReviewDate: null,
      wrongCount: 1,
    });
  });

  it('无复习项时 pause / resume 都被忽略', () => {
    const events = [
      controlEvent('ev-pause-none', 1, 1, '2026-03-10', 'q-ghost', 'pause'),
      controlEvent('ev-resume-none', 2, 2, '2026-03-10', 'q-ghost', 'resume'),
    ];
    expect(replayReviewItems(events)).toEqual([]);
  });

  it('重复 pause 幂等', () => {
    const events = [
      FIRST_WRONG,
      controlEvent('ev-pause-1', 2, 2, '2026-03-11', 'q1', 'pause'),
      controlEvent('ev-pause-2', 3, 3, '2026-03-11', 'q1', 'pause'),
    ];
    expect(replayReviewItems(events)).toEqual([
      {
        questionId: 'q1',
        stage: 0,
        status: 'paused',
        nextReviewDate: '2026-03-12',
        wrongCount: 1,
      },
    ]);
  });

  it('resume 仅对 paused 生效，恢复为 active 且保留其他字段', () => {
    const events = [
      FIRST_WRONG,
      controlEvent('ev-pause', 2, 2, '2026-03-11', 'q1', 'pause'),
      controlEvent('ev-resume', 3, 3, '2026-03-11', 'q1', 'resume'),
    ];
    expect(replayReviewItems(events)).toEqual([
      {
        questionId: 'q1',
        stage: 0,
        status: 'active',
        nextReviewDate: '2026-03-12',
        wrongCount: 1,
      },
    ]);
  });

  it('非 paused（active / mastered / 无项）上的 resume 幂等忽略', () => {
    const activeResume = [
      FIRST_WRONG,
      controlEvent('ev-resume-active', 2, 2, '2026-03-11', 'q1', 'resume'),
    ];
    expect(replayReviewItems(activeResume)[0]).toEqual({
      questionId: 'q1',
      stage: 0,
      status: 'active',
      nextReviewDate: '2026-03-12',
      wrongCount: 1,
    });
    const masteredResume: ReviewReplayEvent[] = [
      FIRST_WRONG,
      quizEvent('ev-c2', 2, 2, '2026-03-20', objectivePayload('q1', true)),
      quizEvent('ev-c3', 3, 3, '2026-03-30', objectivePayload('q1', true)),
      quizEvent('ev-c4', 4, 4, '2026-04-10', objectivePayload('q1', true)),
      quizEvent('ev-c5', 5, 5, '2026-04-30', objectivePayload('q1', true)),
      controlEvent('ev-resume-mastered', 6, 6, '2026-05-01', 'q1', 'resume'),
    ];
    expect(replayReviewItems(masteredResume)[0]?.status).toBe('mastered');
  });
});

describe('replayReviewItems -- 事件日期校验', () => {
  it('任一事件 localDate 非法即在应用前抛 RangeError', () => {
    const bad = quizEvent('ev-bad', 2, 2, '2026-02-30', objectivePayload('q2', false));
    expect(() => replayReviewItems([FIRST_WRONG, bad])).toThrow(RangeError);
    expect(() => replayReviewItems([FIRST_WRONG, bad])).toThrow(/2026-02-30/);
  });

  it('空事件流返回空数组', () => {
    expect(replayReviewItems([])).toEqual([]);
  });

  it('返回按 questionId 码点升序，且不修改输入', () => {
    const events = [
      quizEvent('ev-b', 1, 1, '2026-03-10', objectivePayload('q-b', false)),
      quizEvent('ev-a', 2, 2, '2026-03-10', objectivePayload('q-a', false)),
    ];
    const snapshot = [...events];
    expect(replayReviewItems(events).map((item) => item.questionId)).toEqual(['q-a', 'q-b']);
    expect(events).toEqual(snapshot);
  });
});

describe('reviewIntervalForStage', () => {
  it('0 / -1 => 2 天', () => {
    expect(reviewIntervalForStage(0)).toBe(2);
    expect(reviewIntervalForStage(-1)).toBe(2);
  });

  it('1 => 4；2 => 7；3 / 99 => 14', () => {
    expect(reviewIntervalForStage(1)).toBe(4);
    expect(reviewIntervalForStage(2)).toBe(7);
    expect(reviewIntervalForStage(3)).toBe(14);
    expect(reviewIntervalForStage(99)).toBe(14);
  });

  it('非整数先 floor，NaN / Infinity 兜底为 stage 0', () => {
    expect(reviewIntervalForStage(1.9)).toBe(4);
    expect(reviewIntervalForStage(0.5)).toBe(2);
    expect(reviewIntervalForStage(2.9)).toBe(7);
    expect(reviewIntervalForStage(Number.NaN)).toBe(2);
    expect(reviewIntervalForStage(Number.POSITIVE_INFINITY)).toBe(2);
    expect(reviewIntervalForStage(Number.NEGATIVE_INFINITY)).toBe(2);
  });
});

describe('isValidCalendarDate', () => {
  it('接受真实存在的日期（含闰日）', () => {
    expect(isValidCalendarDate('2024-02-29')).toBe(true);
    expect(isValidCalendarDate('2000-02-29')).toBe(true);
    expect(isValidCalendarDate('2026-01-01')).toBe(true);
    expect(isValidCalendarDate('2026-12-31')).toBe(true);
    expect(isValidCalendarDate('2026-04-30')).toBe(true);
    expect(isValidCalendarDate('2026-06-30')).toBe(true);
    expect(isValidCalendarDate('2026-09-30')).toBe(true);
    expect(isValidCalendarDate('2026-11-30')).toBe(true);
  });

  it('拒绝不存在的日期与非规范格式', () => {
    expect(isValidCalendarDate('2026-02-30')).toBe(false);
    expect(isValidCalendarDate('2026-13-01')).toBe(false);
    expect(isValidCalendarDate('2026-00-10')).toBe(false);
    expect(isValidCalendarDate('2026-04-31')).toBe(false);
    expect(isValidCalendarDate('2026-06-31')).toBe(false);
    expect(isValidCalendarDate('2026-09-31')).toBe(false);
    expect(isValidCalendarDate('2026-11-31')).toBe(false);
    expect(isValidCalendarDate('2026-01-00')).toBe(false);
    expect(isValidCalendarDate('2026-1-1')).toBe(false);
    expect(isValidCalendarDate(' 2026-01-01')).toBe(false);
    expect(isValidCalendarDate('')).toBe(false);
    expect(isValidCalendarDate('1900-02-29')).toBe(false);
  });
});

describe('addCalendarDays', () => {
  it('跨月：2026-01-31 + 1 => 2026-02-01', () => {
    expect(addCalendarDays('2026-01-31', 1)).toBe('2026-02-01');
  });

  it('跨年：2026-12-31 + 1 => 2027-01-01', () => {
    expect(addCalendarDays('2026-12-31', 1)).toBe('2027-01-01');
  });

  it('闰年：2024-02-28 + 1 => 2024-02-29，再 + 1 => 2024-03-01', () => {
    expect(addCalendarDays('2024-02-28', 1)).toBe('2024-02-29');
    expect(addCalendarDays('2024-02-29', 1)).toBe('2024-03-01');
  });

  it('世纪年规则：2000-02-28 + 1 => 02-29，1900-02-28 + 1 => 03-01', () => {
    expect(addCalendarDays('2000-02-28', 1)).toBe('2000-02-29');
    expect(addCalendarDays('1900-02-28', 1)).toBe('1900-03-01');
  });

  it('负数：2026-03-01 - 1 => 2026-02-28', () => {
    expect(addCalendarDays('2026-03-01', -1)).toBe('2026-02-28');
    expect(addCalendarDays('2026-01-01', -1)).toBe('2025-12-31');
  });

  it('跨多年的正负偏移保持确定性', () => {
    expect(addCalendarDays('2026-03-10', 14)).toBe('2026-03-24');
    expect(addCalendarDays('2020-02-29', 365)).toBe('2021-02-28');
  });

  it('非法日期或非法天数抛 RangeError，message 含原始值', () => {
    expect(() => addCalendarDays('2026-02-30', 1)).toThrow(RangeError);
    expect(() => addCalendarDays('', 1)).toThrow(RangeError);
    expect(() => addCalendarDays('2026-03-01', 1.5)).toThrow(RangeError);
    expect(() => addCalendarDays('2026-03-01', Number.NaN)).toThrow(RangeError);
    expect(() => addCalendarDays('2026-02-30', 1)).toThrow(/2026-02-30/);
    expect(() => addCalendarDays('2026-03-01', 1.5)).toThrow(/1\.5/);
  });

  it('结果年份超出 0000-9999 时抛 RangeError', () => {
    expect(() => addCalendarDays('9999-12-31', 1)).toThrow(RangeError);
    expect(() => addCalendarDays('0000-01-01', -1)).toThrow(RangeError);
  });
});

describe('isAnswerCorrect', () => {
  it('客观题：isCorrect true => 对，false / null => 错', () => {
    expect(isAnswerCorrect(objectivePayload('q1', true))).toBe(true);
    expect(isAnswerCorrect(objectivePayload('q1', false))).toBe(false);
    expect(isAnswerCorrect(objectivePayload('q1', null))).toBe(false);
  });

  it('true_false 同样只看 isCorrect', () => {
    expect(
      isAnswerCorrect(objectivePayload('q1', true, { questionType: 'true_false' })),
    ).toBe(true);
  });

  it('主观题：aiScore 6 => 错，7 / 10 => 对', () => {
    const subjective = (aiScore: number | null): QuizAttemptReplayPayload =>
      objectivePayload('q1', null, { questionType: 'subjective', aiScore });
    expect(isAnswerCorrect(subjective(6))).toBe(false);
    expect(isAnswerCorrect(subjective(7))).toBe(true);
    expect(isAnswerCorrect(subjective(10))).toBe(true);
    expect(isAnswerCorrect(subjective(null))).toBe(false);
  });

  it('主观题：selfRatedMastered 为 true 时通过', () => {
    expect(
      isAnswerCorrect(
        objectivePayload('q1', null, {
          questionType: 'subjective',
          aiScore: null,
          selfRatedMastered: true,
        }),
      ),
    ).toBe(true);
  });

  it('status=insufficient_evidence 一律 false', () => {
    expect(
      isAnswerCorrect({ ...objectivePayload('q1', true), status: 'insufficient_evidence' }),
    ).toBe(false);
    expect(
      isAnswerCorrect(
        objectivePayload('q1', null, {
          questionType: 'subjective',
          status: 'insufficient_evidence',
          aiScore: 10,
          selfRatedMastered: true,
        }),
      ),
    ).toBe(false);
  });

  it('subjective 但 isCorrect=true 仍按 aiScore / 自评判定', () => {
    expect(
      isAnswerCorrect(
        objectivePayload('q1', true, {
          questionType: 'subjective',
          aiScore: 3,
          selfRatedMastered: false,
        }),
      ),
    ).toBe(false);
  });
});

describe('getDueReviewItems', () => {
  const items: readonly ReviewItemState[] = [
    { questionId: 'q-b', stage: 1, status: 'active', nextReviewDate: '2026-03-10', wrongCount: 1 },
    { questionId: 'q-a', stage: 1, status: 'active', nextReviewDate: '2026-03-10', wrongCount: 1 },
    { questionId: 'q-c', stage: 2, status: 'active', nextReviewDate: '2026-03-05', wrongCount: 2 },
    { questionId: 'q-d', stage: 1, status: 'active', nextReviewDate: '2026-03-11', wrongCount: 1 },
    { questionId: 'q-p', stage: 1, status: 'paused', nextReviewDate: '2026-03-01', wrongCount: 1 },
    {
      questionId: 'q-m',
      stage: MAX_REVIEW_STAGE,
      status: 'mastered',
      nextReviewDate: null,
      wrongCount: 1,
    },
    {
      questionId: 'q-n',
      stage: 1,
      status: 'active',
      nextReviewDate: null,
      wrongCount: 1,
    },
  ];

  it('仅 active 且 nextReviewDate <= asOf，边界相等命中', () => {
    expect(getDueReviewItems(items, '2026-03-10').map((item) => item.questionId)).toEqual([
      'q-c',
      'q-a',
      'q-b',
    ]);
  });

  it('paused / mastered / nextReviewDate null 全部排除', () => {
    const ids = getDueReviewItems(items, '2026-12-31').map((item) => item.questionId);
    expect(ids).toEqual(['q-c', 'q-a', 'q-b', 'q-d']);
    expect(ids).not.toContain('q-p');
    expect(ids).not.toContain('q-m');
    expect(ids).not.toContain('q-n');
  });

  it('排序：nextReviewDate ASC，再 questionId 码点升序', () => {
    expect(getDueReviewItems(items, '2026-12-31').map((item) => item.questionId)).toEqual([
      'q-c',
      'q-a',
      'q-b',
      'q-d',
    ]);
  });

  it('非法 asOf 抛 RangeError', () => {
    expect(() => getDueReviewItems(items, '2026-02-30')).toThrow(RangeError);
    expect(() => getDueReviewItems([], '')).toThrow(RangeError);
  });

  it('不修改输入，返回新数组', () => {
    const snapshot = items.map((item) => ({ ...item }));
    const due = getDueReviewItems(items, '2026-03-10');
    expect(due).not.toBe(items);
    expect(items).toEqual(snapshot);
  });

  it('无到期项时返回空数组', () => {
    expect(getDueReviewItems(items, '2026-01-01')).toEqual([]);
  });
});
