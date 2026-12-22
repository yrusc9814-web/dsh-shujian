/**
 * 冲榜赛可用性修复单测（阻断-1 中途离开确认 / 小问题-3 倒计时口径 / 任务 9 草稿持久化）。
 *
 * 覆盖：
 * - `resolveSprintExitAction` 三态决策（答题中开确认 / 答题中收确认 / 其他阶段直接关）；
 * - `computeSprintDisplayRemainingSeconds` 扣宽限与钳制（330→300、315→285、300→270、30→0、0→0、非法→0）；
 * - 草稿序列化 / 反序列化 / 按当前题目过滤（roundtrip、坏 JSON、未知题、sprintId 不符、清空）；
 * - 草稿落盘生命周期（Node `node:sqlite` 真库：save / load / clear）。
 */
import { describe, expect, it } from 'vitest';

import {
  applySprintAnswer,
  computeSprintDisplayRemainingSeconds,
  computeSprintRemainingSeconds,
  deserializeSprintQuizDraft,
  resolveSprintExitAction,
  restoreSprintQuizDraft,
  SPRINT_INELIGIBLE_RESULT_COPY,
  serializeSprintQuizDraft,
  stepSprintIndex,
} from '../sprint-view-model';
import type { SprintQuizDraft } from '../sprint-view-model';
import {
  APP_META_KEY_SPRINT_QUIZ_DRAFT,
  clearSprintQuizDraft,
  loadSprintQuizDraft,
  saveSprintQuizDraft,
} from '../sprint-progress-store';
import { runLocalMigrations } from '../../db/migrations';
import { readAppMeta } from '../../db/app-meta';
import { openNodeSqliteTestDriver } from '../../db/__tests__/node-sqlite-driver';


// ---------------------------------------------------------------------------
// 0) 同步答题 / 切题（离开后最后一题也不丢）
// ---------------------------------------------------------------------------

describe('applySprintAnswer / stepSprintIndex', () => {
  it('选择答案后同一份新 Map 立刻包含该题（供落盘用，不依赖 setState 时序）', () => {
    const before = new Map<string, { selectedOptionIndex?: number; selectedBoolean?: boolean }>();
    const after = applySprintAnswer(
      before,
      { id: 'q1', type: 'single_choice' },
      { selectedOptionIndex: 2 },
    );
    expect(before.size).toBe(0);
    expect(after.get('q1')).toEqual({ selectedOptionIndex: 2 });
    expect(after.size).toBe(1);
  });

  it('判断题写入 selectedBoolean，再次选择覆盖同一题', () => {
    const first = applySprintAnswer(
      new Map(),
      { id: 'q1', type: 'true_false' },
      { selectedBoolean: true },
    );
    const second = applySprintAnswer(first, { id: 'q1', type: 'true_false' }, { selectedBoolean: false });
    expect(second.get('q1')).toEqual({ selectedBoolean: false });
    expect(second.size).toBe(1);
  });

  it('切题索引钳制在 0..题数-1', () => {
    expect(stepSprintIndex(0, -1, 10)).toBe(0);
    expect(stepSprintIndex(3, 1, 10)).toBe(4);
    expect(stepSprintIndex(9, 1, 10)).toBe(9);
    expect(stepSprintIndex(0, 5, 10)).toBe(5);
    expect(stepSprintIndex(Number.NaN, 1, 10)).toBe(1);
    expect(stepSprintIndex(0, 1, 0)).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// 1) 中途离开决策（resolveSprintExitAction）
// ---------------------------------------------------------------------------

describe('resolveSprintExitAction', () => {
  it('答题中且确认未开 → show_confirm', () => {
    expect(resolveSprintExitAction({ quizActive: true, confirmOpen: false })).toBe('show_confirm');
  });

  it('答题中且确认已开 → dismiss_confirm', () => {
    expect(resolveSprintExitAction({ quizActive: true, confirmOpen: true })).toBe('dismiss_confirm');
  });

  it('非答题阶段（加载 / 交卷 / 结果 / 错误）→ close', () => {
    expect(resolveSprintExitAction({ quizActive: false, confirmOpen: false })).toBe('close');
    expect(resolveSprintExitAction({ quizActive: false, confirmOpen: true })).toBe('close');
  });
});

// ---------------------------------------------------------------------------
// 2) 倒计时展示口径（扣 30 秒宽限、钳 300）
// ---------------------------------------------------------------------------

describe('computeSprintDisplayRemainingSeconds', () => {
  const GRACE = 30;
  const BASE = 300;

  it('服务端剩余 330（300+30 刚开赛）→ 显示 300（05:00）', () => {
    expect(
      computeSprintDisplayRemainingSeconds(330_000, 0, 0, GRACE, BASE),
    ).toBe(300);
  });

  it('服务端剩余 315 → 显示 285', () => {
    expect(
      computeSprintDisplayRemainingSeconds(315_000, 0, 0, GRACE, BASE),
    ).toBe(285);
  });

  it('服务端剩余 300 → 显示 270', () => {
    expect(
      computeSprintDisplayRemainingSeconds(300_000, 0, 0, GRACE, BASE),
    ).toBe(270);
  });

  it('服务端剩余 30（宽限尾部）→ 显示 0，但服务端口径仍 > 0（显示 00:00 时立即自动交卷，仍计成绩）', () => {
    expect(
      computeSprintDisplayRemainingSeconds(30_000, 0, 0, GRACE, BASE),
    ).toBe(0);
    expect(computeSprintRemainingSeconds(30_000, 0, 0)).toBe(30);
  });

  it('服务端剩余 0 → 显示 0', () => {
    expect(
      computeSprintDisplayRemainingSeconds(0, 0, 0, GRACE, BASE),
    ).toBe(0);
  });

  it('非法输入（NaN / Infinity / 负数）→ 0', () => {
    expect(
      computeSprintDisplayRemainingSeconds(Number.NaN, 0, 0, GRACE, BASE),
    ).toBe(0);
    expect(
      computeSprintDisplayRemainingSeconds(330_000, Number.NaN, 0, GRACE, BASE),
    ).toBe(0);
    expect(
      computeSprintDisplayRemainingSeconds(330_000, 0, 0, Number.NaN, BASE),
    ).toBe(0);
    expect(
      computeSprintDisplayRemainingSeconds(330_000, 0, 0, GRACE, Number.NEGATIVE_INFINITY),
    ).toBe(0);
    expect(
      computeSprintDisplayRemainingSeconds(330_000, 0, 0, GRACE, -1),
    ).toBe(0);
  });

  it('非有限 elapsed（缺单调时钟的兜底语义）→ 按 0 流逝处理', () => {
    // elapsed=Infinity 回落为 0 流逝：服务端剩余 330 → 展示 300（不因时钟缺失而清零）。
    expect(
      computeSprintDisplayRemainingSeconds(330_000, 0, Number.POSITIVE_INFINITY, GRACE, BASE),
    ).toBe(300);
  });

  it('本机流逝时间也会扣掉宽限（elapsed 10s：330→290）', () => {
    expect(
      computeSprintDisplayRemainingSeconds(330_000, 0, 10_000, GRACE, BASE),
    ).toBe(290);
  });
});

// ---------------------------------------------------------------------------
// 3) 草稿序列化 / 反序列化 / 恢复过滤（纯函数）
// ---------------------------------------------------------------------------

function makeDraft(overrides: Partial<SprintQuizDraft> = {}): SprintQuizDraft {
  return {
    sprintId: 'sprint-1',
    answers: [
      { questionId: 'q1', selectedOptionIndex: 2 },
      { questionId: 'q2', selectedBoolean: true },
    ],
    index: 1,
    updatedAtMs: 1_700_000_000_000,
    ...overrides,
  };
}

describe('草稿序列化与反序列化', () => {
  it('roundtrip：serialize → deserialize 保留全部字段', () => {
    const draft = makeDraft();
    const raw = serializeSprintQuizDraft(draft);
    expect(raw.length).toBeGreaterThan(0);
    expect(deserializeSprintQuizDraft(raw)).toEqual(draft);
  });

  it('空草稿（无答案）序列化为空串，读取侧当无草稿', () => {
    expect(serializeSprintQuizDraft(makeDraft({ answers: [] }))).toBe('');
    expect(deserializeSprintQuizDraft('')).toBeNull();
    expect(deserializeSprintQuizDraft(null)).toBeNull();
    expect(deserializeSprintQuizDraft(undefined)).toBeNull();
    expect(deserializeSprintQuizDraft('   ')).toBeNull();
  });

  it('坏 JSON / 非对象 / 缺字段 / 非法条目 → null', () => {
    expect(deserializeSprintQuizDraft('{not-json')).toBeNull();
    expect(deserializeSprintQuizDraft('42')).toBeNull();
    expect(deserializeSprintQuizDraft('{"sprintId":"s1"}')).toBeNull();
    expect(deserializeSprintQuizDraft('{"sprintId":"s1","answers":"nope"}')).toBeNull();
    expect(
      deserializeSprintQuizDraft(
        JSON.stringify({ sprintId: 's1', answers: [{ questionId: 'q1' }], index: 0, updatedAtMs: 1 }),
      ),
    ).toBeNull();
    expect(
      deserializeSprintQuizDraft(
        JSON.stringify({
          sprintId: 's1',
          answers: [{ questionId: 'q1', selectedOptionIndex: -1 }],
          index: 0,
          updatedAtMs: 1,
        }),
      ),
    ).toBeNull();
  });

  it('非法 updatedAtMs / index 序列化后回落安全值', () => {
    const raw = serializeSprintQuizDraft(makeDraft({ updatedAtMs: Number.NaN }));
    const restored = deserializeSprintQuizDraft(raw);
    expect(restored).not.toBeNull();
    expect(restored?.updatedAtMs).toBe(0);
  });
});

describe('restoreSprintQuizDraft 恢复过滤', () => {
  const questions = [{ id: 'q1' }, { id: 'q2' }, { id: 'q3' }];

  it('sprintId 一致且 questionId 都在当前题目里 → 全量恢复并钳 index', () => {
    const restored = restoreSprintQuizDraft(makeDraft({ index: 7 }), {
      sprintId: 'sprint-1',
      questions,
    });
    expect(restored).not.toBeNull();
    expect(restored?.answers).toHaveLength(2);
    expect(restored?.index).toBe(2);
  });

  it('sprintId 不符 → 不恢复（绝不串场）', () => {
    expect(
      restoreSprintQuizDraft(makeDraft(), { sprintId: 'sprint-2', questions }),
    ).toBeNull();
  });

  it('未知 questionId 被过滤；全被过滤后返回 null', () => {
    const alien = makeDraft({
      answers: [
        { questionId: 'qX', selectedOptionIndex: 0 },
        { questionId: 'q2', selectedBoolean: false },
      ],
    });
    const restored = restoreSprintQuizDraft(alien, { sprintId: 'sprint-1', questions });
    expect(restored?.answers).toEqual([{ questionId: 'q2', selectedBoolean: false }]);
    expect(
      restoreSprintQuizDraft(makeDraft({ answers: [{ questionId: 'qX', selectedBoolean: true }] }), {
        sprintId: 'sprint-1',
        questions,
      }),
    ).toBeNull();
  });

  it('null 草稿 / 空题目列表 → null', () => {
    expect(restoreSprintQuizDraft(null, { sprintId: 'sprint-1', questions })).toBeNull();
    expect(restoreSprintQuizDraft(makeDraft(), { sprintId: 'sprint-1', questions: [] })).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// 4) 草稿落盘生命周期（Node node:sqlite 真库）
// ---------------------------------------------------------------------------

describe('sprint-progress-store 落盘生命周期', () => {
  it('save → load roundtrip；clear 后 load 返回 null（空串落地）', async () => {
    const driver = await openNodeSqliteTestDriver();
    try {
      await runLocalMigrations(driver);
      expect(await loadSprintQuizDraft(driver)).toBeNull();

      await saveSprintQuizDraft(driver, makeDraft());
      expect(await loadSprintQuizDraft(driver)).toEqual(makeDraft());

      await clearSprintQuizDraft(driver);
      expect(await readAppMeta(driver, APP_META_KEY_SPRINT_QUIZ_DRAFT)).toBe('');
      expect(await loadSprintQuizDraft(driver)).toBeNull();
    } finally {
      await driver.close();
    }
  });

  it('save 覆盖旧值（每次作答 upsert 最新快照）', async () => {
    const driver = await openNodeSqliteTestDriver();
    try {
      await runLocalMigrations(driver);
      await saveSprintQuizDraft(driver, makeDraft({ index: 0 }));
      await saveSprintQuizDraft(driver, makeDraft({ index: 3 }));
      const loaded = await loadSprintQuizDraft(driver);
      expect(loaded?.index).toBe(3);
    } finally {
      await driver.close();
    }
  });

  it('key 为 sprint_quiz_draft 常量（新 key，绝不复用其他 meta）', () => {
    expect(APP_META_KEY_SPRINT_QUIZ_DRAFT).toBe('sprint_quiz_draft');
  });
});

// ---------------------------------------------------------------------------
// 5) 结果页文案常量
// ---------------------------------------------------------------------------

describe('SPRINT_INELIGIBLE_RESULT_COPY', () => {
  it('固定文案：中途离开，时间到了，这次不计入排行，只算练习', () => {
    expect(SPRINT_INELIGIBLE_RESULT_COPY).toBe(
      '中途离开，时间到了，这次不计入排行，只算练习',
    );
  });
});
