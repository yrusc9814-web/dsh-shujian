/**
 * 我的打卡回看列表（T-M5-UX2 / F1）。
 *
 * 渲染在今日页打卡区下方（内联展开，不做全屏 overlay）：
 * - 按日期倒序展示：日期、书名、内容、是否对书友可见；
 * - 加载中 / 读取失败 / 真的没有记录 三态区分，空状态自然不伪装成加载；
 * - 零阴影、零渐变、零模糊；所有文案来自 `view-model` 纯函数。
 */
import { View } from 'react-native';

import { Hairline, QuietCapsule } from '../components';
import { colors, SansText, SerifText } from '../theme';
import type { CheckinHistoryStatus } from './use-today';
import type { CheckinHistoryRow } from './view-model';

/** 打卡回看面板 props。 */
export interface CheckinHistoryPanelProps {
  readonly status: CheckinHistoryStatus;
  readonly rows: readonly CheckinHistoryRow[];
  readonly onRetry: () => void;
}

/** 我的打卡回看列表。 */
export function CheckinHistoryPanel({
  status,
  rows,
  onRetry,
}: CheckinHistoryPanelProps): React.JSX.Element {
  if ((status === 'idle' || status === 'loading') && rows.length === 0) {
    return (
      <View style={{ marginTop: 10 }}>
        <SansText variant="meta" style={{ color: colors.ink2 }}>
          加载中…
        </SansText>
      </View>
    );
  }

  if (status === 'error' && rows.length === 0) {
    return (
      <View style={{ marginTop: 10, alignItems: 'flex-start' }}>
        <SansText variant="meta" style={{ color: colors.ink2 }}>
          打卡记录暂时读不出来，稍后再试一次。
        </SansText>
        <QuietCapsule
          size="small"
          label="重试"
          accessibilityLabel="重试读取我的打卡"
          onPress={onRetry}
          style={{ marginTop: 8 }}
        />
      </View>
    );
  }

  if (rows.length === 0) {
    return (
      <View style={{ marginTop: 10 }}>
        <SansText variant="meta" style={{ color: colors.ink2 }}>
          还没有打卡记录
        </SansText>
      </View>
    );
  }

  return (
    <View style={{ marginTop: 6 }}>
      {rows.map((row, index) => (
        <View key={row.id}>
          {index === 0 ? null : <Hairline style={{ marginVertical: 2 }} />}
          <View style={{ paddingVertical: 10 }}>
            <View
              style={{
                flexDirection: 'row',
                alignItems: 'center',
                justifyContent: 'space-between',
                columnGap: 10,
              }}
            >
              <SansText variant="caption" style={{ color: colors.ink2 }}>
                {row.dateLabel}
              </SansText>
              <SansText variant="caption" style={{ color: colors.ink3 }}>
                {row.shareLabel}
              </SansText>
            </View>
            <SerifText
              variant="name"
              numberOfLines={1}
              style={{ marginTop: 4, color: colors.ink }}
            >
              {row.bookLabel}
            </SerifText>
            <SansText variant="meta" style={{ marginTop: 2, color: colors.ink2 }}>
              {row.noteLabel}
            </SansText>
          </View>
        </View>
      ))}
    </View>
  );
}
