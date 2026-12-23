/**
 * 打卡可见性开关（「仅自己可见」）：首页今日页打卡与新建抽屉共用同一套组件 / 文案。
 *
 * 语义（T-M5-UX3 / VAN-316）：
 * - 默认关 = 分享给书院书友；打开 = 这条打卡只有自己看得到；
 * - 未加入书院不显示，退出书院后复位为默认关（`resolveCheckinOnlyMe` + 复位 effect）；
 * - 零阴影零渐变零描边，颜色只取 `../theme`。
 */
import { useCallback, useEffect, useState } from 'react';
import type { ReactElement } from 'react';
import { Pressable, View } from 'react-native';

import {
  CHECKIN_ONLY_ME_LABEL,
  resolveCheckinOnlyMe,
  resolveCheckinOnlyMeHint,
  shouldShowCheckinShareToggle,
  toggleCheckinOnlyMe,
} from '../library/checkin-visibility';
import { colors, SansText } from '../theme';

/** 打卡可见性开关状态（`useCheckinOnlyMe` 的返回值）。 */
export interface CheckinOnlyMeState {
  readonly onlyMe: boolean;
  readonly toggleOnlyMe: () => void;
  readonly resetOnlyMe: () => void;
  readonly showShareToggle: boolean;
}

/**
 * 「仅自己可见」状态：默认关；退出书院立即按默认关生效并复位内部状态，
 * 避免再次加入书院时沿用上次打开的值。
 */
export function useCheckinOnlyMe(joinedClub: boolean): CheckinOnlyMeState {
  const [onlyMe, setOnlyMe] = useState(false);

  useEffect(() => {
    if (!joinedClub) {
      setOnlyMe(false);
    }
  }, [joinedClub]);

  const toggleOnlyMe = useCallback(() => {
    setOnlyMe((previous) => toggleCheckinOnlyMe({ onlyMe: previous, joinedClub }));
  }, [joinedClub]);

  const resetOnlyMe = useCallback(() => {
    setOnlyMe(false);
  }, []);

  return {
    onlyMe: resolveCheckinOnlyMe({ onlyMe, joinedClub }),
    toggleOnlyMe,
    resetOnlyMe,
    showShareToggle: shouldShowCheckinShareToggle(joinedClub),
  };
}

/** CheckinVisibilityToggle 的 props。 */
export interface CheckinVisibilityToggleProps {
  readonly onlyMe: boolean;
  readonly onToggle: () => void;
  /** 提交中禁用，避免请求在途时改变可见性。 */
  readonly disabled?: boolean;
}

/** 打卡可见性开关：按压切换，无障碍角色 switch。 */
export function CheckinVisibilityToggle({
  onlyMe,
  onToggle,
  disabled = false,
}: CheckinVisibilityToggleProps): ReactElement {
  return (
    <Pressable
      onPress={disabled ? undefined : onToggle}
      disabled={disabled}
      accessibilityRole="switch"
      accessibilityLabel={CHECKIN_ONLY_ME_LABEL}
      accessibilityState={{ checked: onlyMe, disabled }}
      style={({ pressed }) => [
        {
          minHeight: 48,
          marginTop: 4,
          flexDirection: 'row',
          alignItems: 'center',
          justifyContent: 'space-between',
          columnGap: 12,
          opacity: disabled ? 0.5 : pressed ? 0.7 : 1,
        },
      ]}
    >
      <View style={{ flex: 1 }}>
        <SansText variant="caption" style={{ color: colors.ink }}>
          {CHECKIN_ONLY_ME_LABEL}
        </SansText>
        <SansText variant="caption" style={{ marginTop: 2, color: colors.ink3 }}>
          {resolveCheckinOnlyMeHint(onlyMe)}
        </SansText>
      </View>
      <View
        style={{
          width: 40,
          height: 24,
          borderRadius: 12,
          padding: 2,
          justifyContent: 'center',
          alignItems: onlyMe ? 'flex-end' : 'flex-start',
          backgroundColor: onlyMe ? colors.ink : colors.hairline,
        }}
      >
        <View
          style={{
            width: 20,
            height: 20,
            borderRadius: 10,
            backgroundColor: colors.sheet,
          }}
        />
      </View>
    </Pressable>
  );
}
