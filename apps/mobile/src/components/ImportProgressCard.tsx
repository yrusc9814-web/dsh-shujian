/**
 * 非阻塞导入进度卡（VAN-240）。
 *
 * 位置：书房顶部与 `+` 抽屉内共用同一张紧凑卡。
 * 语义：
 * - 显示文件名、阶段文案、百分比进度条（`ProgressLine`）与「取消」按钮；
 * - 取消按钮热区 ≥ 48×48dp（`QuietCapsule` 小键 + 外置 hitSlop）；
 * - 导入 25MB 大文件期间，抽屉可以随时收起，这张卡在书房顶部继续显示，
 *   用户能自由滚动，也能一键取消；
 * - 结束态（done / cancelled / failed）短暂驻留后由 controller 收起。
 *
 * 工艺红线：零 Skia / 模糊 / 渐变；颜色只取 `theme`；中文只用规范简体字。
 */
import type { ReactElement } from 'react';
import { StyleSheet, View } from 'react-native';
import { ArrowDownToLine, X } from 'lucide-react-native';

import type { ImportJob } from '../library/types';
import { colors, radii, SansText, SerifText } from '../theme';
import { ProgressLine, QuietCapsule, WashWell } from './primitives';

/** ImportProgressCard 的 props。 */
export interface ImportProgressCardProps {
  readonly job: ImportJob;
  readonly onCancel: () => void;
  /** 台呢上的卡片（书房顶部）传 `felt`；抽屉纸面传 `paper`（默认）。 */
  readonly surface?: 'paper' | 'felt';
}

/** 阶段 → 是否仍在进行中（决定是否显示「取消」）。 */
function isRunning(job: ImportJob): boolean {
  return job.stage !== 'done' && job.stage !== 'cancelled' && job.stage !== 'failed';
}

/** 阶段 → 右侧百分比文案。 */
function percentLabel(job: ImportJob): string {
  if (job.stage === 'reading') {
    return '读取中';
  }
  if (job.stage === 'align') {
    return '对齐中';
  }
  if (job.stage === 'write') {
    return '写入中';
  }
  if (job.stage === 'cancelled') {
    return '已取消';
  }
  if (job.stage === 'failed') {
    return '未完成';
  }
  return `${Math.round(job.ratio * 100)}%`;
}

/** 非阻塞导入进度卡。 */
export function ImportProgressCard({
  job,
  onCancel,
  surface = 'paper',
}: ImportProgressCardProps): ReactElement {
  const felt = surface === 'felt';
  const running = isRunning(job);
  const inkColor = felt ? colors.onBaize : colors.ink;
  const metaColor = felt ? colors.onBaize2 : colors.ink2;

  return (
    <WashWell style={[styles.card, felt ? styles.feltCard : null]}>
      <View style={styles.headRow}>
        <View style={styles.iconWrap}>
          <ArrowDownToLine size={16} strokeWidth={1.8} color={inkColor} />
        </View>
        <View style={styles.titleBlock}>
          <SerifText variant="name" numberOfLines={1} style={[styles.fileName, { color: inkColor }]}>
            {job.fileName}
          </SerifText>
          <SansText variant="caption" numberOfLines={1} style={[styles.stageText, { color: metaColor }]}>
            {job.label}
          </SansText>
        </View>
        <SansText variant="meta" style={[styles.percent, { color: metaColor }]}>
          {percentLabel(job)}
        </SansText>
      </View>
      <ProgressLine progress={job.stage === 'done' ? 1 : job.ratio} style={styles.progress} />
      {running ? (
        <View style={styles.actionRow}>
          <SansText variant="caption" numberOfLines={1} style={[styles.caption, { color: metaColor }]}>
            后台导入中，可关闭抽屉继续逛书房
          </SansText>
          <View style={styles.cancelSlot}>
            <QuietCapsule
              size="small"
              label="取消"
              accessibilityLabel="取消这次导入"
              onPress={onCancel}
              style={[styles.cancelButton, !felt ? styles.cancelButtonPaper : null]}
            />
          </View>
        </View>
      ) : (
        <View style={styles.actionRow}>
          <SansText variant="caption" numberOfLines={1} style={[styles.caption, { color: metaColor }]}>
            {job.stage === 'done'
              ? '书已经放上书架，可以去书房看看'
              : job.stage === 'cancelled'
                ? '这次导入没有留下任何记录'
                : '可以重新选择文件再试一次'}
          </SansText>
          <X size={14} strokeWidth={1.8} color={metaColor} />
        </View>
      )}
    </WashWell>
  );
}

const styles = StyleSheet.create({
  card: {
    paddingHorizontal: 14,
    paddingVertical: 12,
    borderRadius: radii.well,
  },
  feltCard: {
    backgroundColor: colors.baizeChip,
  },
  headRow: {
    flexDirection: 'row',
    alignItems: 'center',
    columnGap: 10,
  },
  iconWrap: {
    width: 24,
    height: 24,
    alignItems: 'center',
    justifyContent: 'center',
  },
  titleBlock: {
    flex: 1,
  },
  fileName: {
    fontSize: 14,
    lineHeight: 18,
  },
  stageText: {
    marginTop: 2,
  },
  percent: {
    minWidth: 40,
    textAlign: 'right',
  },
  progress: {
    marginTop: 10,
  },
  actionRow: {
    marginTop: 8,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    columnGap: 12,
  },
  caption: {
    flex: 1,
  },
  cancelSlot: {
    position: 'relative',
  },
  cancelButton: {
    // 视觉 32dp + `QuietCapsule` 内置 hitSlop 8 → 有效热区 48dp。
    minHeight: 32,
  },
  cancelButtonPaper: {
    backgroundColor: colors.sheet,
    borderWidth: 1,
    borderColor: colors.hairline,
  },
});
