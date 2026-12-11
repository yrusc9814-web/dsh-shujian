/**
 * 减弱动态共享覆盖层（T-236 / VAN-236）。
 *
 * 系统「移除动画」与展台「减弱动态效果」开关任一生效，都判定为需要降级；
 * 降级统一使用 `REDUCED_MOTION_DURATION_MS`（150ms）的平稳过渡，
 * 不再做弹簧位移与几何缩放。
 *
 * 覆盖来源优先级（真值为准，false 不反向覆盖系统设置）：
 * 1. Reanimated 原生 `useReducedMotion()`（系统级）；
 * 2. `ReducedMotionOverrideProvider` 的 `forceReducedMotion`（展台开关）；
 * 3. 调用处显式传入的 `explicitOverride`。
 */
import { createContext, useContext } from 'react';
import type { ReactElement, ReactNode } from 'react';
import { useReducedMotion } from 'react-native-reanimated';

/** 降级过渡统一时长（毫秒）。 */
export const REDUCED_MOTION_DURATION_MS = 150;

/** 展台覆盖值：`undefined` 表示不覆盖，`true` 表示强制降级。 */
const ReducedMotionOverrideContext = createContext<boolean | undefined>(undefined);

/** 覆盖层入参。 */
export interface ReducedMotionOverrideProviderProps {
  readonly forceReducedMotion?: boolean;
  readonly children: ReactNode;
}

/** 把展台开关注入到整棵动效组件树。 */
export function ReducedMotionOverrideProvider({
  forceReducedMotion,
  children,
}: ReducedMotionOverrideProviderProps): ReactElement {
  return (
    <ReducedMotionOverrideContext.Provider value={forceReducedMotion}>
      {children}
    </ReducedMotionOverrideContext.Provider>
  );
}

/**
 * 合并系统设置、展台开关与调用处覆盖。
 *
 * 只要任一来源为 `true` 就返回 `true`；`false` 不会关闭系统级降级。
 */
export function useEffectiveReducedMotion(explicitOverride?: boolean): boolean {
  const systemReducedMotion = useReducedMotion();
  const contextOverride = useContext(ReducedMotionOverrideContext);
  return systemReducedMotion || contextOverride === true || explicitOverride === true;
}
