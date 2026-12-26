/**
 * 扇形知识卡抽卡器（Arc Card Deck Fan Picker，Tier 1 动效组件）。
 *
 * 行为约定：
 * - 知识卡以扇形排布，横向拖拽连续驱动 `continuousIndex`（浮点 SharedValue），
 *   拖拽经过磁吸阻尼（小数部分向整点拉近）与边界橡皮筋，松手按棘轮限档
 *   （轻拨最多 ±1 档，长拖按实时位置落位，绝不远抛）弹簧吸附；跨槽位触发
 *   `expo-haptics` selection 刻度震动；左右 `RoundKey` 与侧卡轻点也可切卡；
 * - 轻点居中主卡触发双面 3D 翻转（rotateY + perspective，Android 防反字：
 *   perspective 必须是 transform 第 0 项，背面角度必须 `deg - 180`，
 *   完全不使用 `backfaceVisibility`）；
 * - 系统「移除动画」或展台「减弱动态」时：扇面 rotateZ 归零、吸附与翻面
 *   改用 `REDUCED_MOTION_DURATION_MS` 的 `withTiming`，翻面退化为纯透明度交叉淡入；
 * - 卡组下方提供无障碍切卡控件（计数 + 左右张）；「翻面看解析」Chip 行可选
 *   （`showFlipChip`，默认隐藏）：宿主已有底部主按钮时不再重复放一枚；
 * - 实体叠卡质感：整卡恒 100% 不透明（绝不透出台呢底色），侧卡的字面按
 *   `distance` 淡出到 0（杜绝下层透字），并以暖米 `colors.wash` 色阶遮罩
 *   形成叠纸层次；居中主卡纯白、字面清晰；
 * - 卡面高度 260dp，宽度 360dp 屏约 256（下限 244 / 上限 256）。
 *
 * 工艺红线：零 Skia、零模糊、零渐变、零图片、零 emoji 图标；纸卡零阴影
 * （全文件不出现 elevation / shadow* 属性）；颜色只取 `../../theme`；
 * 中文文案只用常见规范汉字（GB2312），装饰符号只用「·」。
 */
import { forwardRef, useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react';
import type { ReactElement } from 'react';
import { Pressable, StyleSheet, View, useWindowDimensions } from 'react-native';
import type { StyleProp, ViewStyle } from 'react-native';
import { ChevronLeft, ChevronRight } from 'lucide-react-native';
import Animated, {
  Easing,
  runOnJS,
  useAnimatedReaction,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
  withTiming,
} from 'react-native-reanimated';
import type { SharedValue } from 'react-native-reanimated';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import * as Haptics from 'expo-haptics';

import { colors, SansText, SerifText } from '../../theme';
import { Chip, Hairline, RoundKey, WashWell } from '../primitives';
import { REDUCED_MOTION_DURATION_MS, useEffectiveReducedMotion } from './ReducedMotionContext';

/** 知识卡模板：文学人文摘句 / 阅读方法论。 */
export type KnowledgeCardTemplate = 'literary' | 'methodology';

/** 知识卡数据。 */
export interface KnowledgeDeckCard {
  readonly id: string;
  readonly template: KnowledgeCardTemplate;
  /** 卡面顶部小字栏目说明。 */
  readonly eyebrow: string;
  /** literary 为衬线金句，methodology 为衬线标题。 */
  readonly title: string;
  /** methodology 卡面正文；literary 可留空字符串。 */
  readonly body: string;
  /** 出处，右对齐印在 Hairline 之下。 */
  readonly source: string;
  /** literary 为主题标签，methodology 为步骤关键词。 */
  readonly tags?: readonly string[];
  /** 反面短语结论；缺省时用固定兜底文案。 */
  readonly backHeadline?: string;
  /** 反面详细解析；缺省时回退到正面 `body`。 */
  readonly backBody?: string;
}

/** ArcCardDeckFanPicker 的 props。 */
export interface ArcCardDeckFanPickerProps {
  /** 卡组数据；缺省用内置 5 张中文知识卡夹具。 */
  readonly cards?: readonly KnowledgeDeckCard[];
  /** 初始居中卡下标，越界自动夹取。 */
  readonly initialIndex?: number;
  /** 居中卡变化（含拖拽吸附与按键切卡）时回调一次。 */
  readonly onCardChange?: (index: number, card: KnowledgeDeckCard) => void;
  /** 翻面状态变化时回调。 */
  readonly onFlipChange?: (flipped: boolean) => void;
  /** 宿主底面：台呢用 felt（默认），纸面用 paper。 */
  readonly surface?: 'paper' | 'felt';
  /**
   * 是否显示「翻面看解析」Chip 行，默认 false：
   * 宿主已有底部主按钮时隐藏重复的翻面入口。
   */
  readonly showFlipChip?: boolean;
  readonly style?: StyleProp<ViewStyle>;
}

/** 命令式句柄：让宿主底部主按钮联动「翻看解析 / 下一张卡」。 */
export interface ArcCardDeckFanPickerHandle {
  /** 切到下一张卡（到末尾后钳制在最后一张），并复位回正面。 */
  nextCard: () => void;
  /**
   * 切到指定卡（越界自动夹取），并复位回正面。
   *
   * 供宿主在卡组数据刷新（作用域切换 / 进度回写）后做编程式定位；
   * 反向兼容：不调用时行为与既有版本完全一致。
   */
  goToIndex: (index: number) => void;
  /** 翻转当前居中卡；返回翻转后的状态。 */
  toggleFlip: () => boolean;
  /** 当前居中卡下标与翻面状态快照。 */
  getState: () => { readonly index: number; readonly flipped: boolean };
}

/** 内置默认卡组：3 张文学人文 + 2 张阅读方法论。 */
export const DEFAULT_KNOWLEDGE_DECK: readonly KnowledgeDeckCard[] = [
  {
    id: 'deck-literary-01',
    template: 'literary',
    eyebrow: '文学人文 · 摘句',
    title: '人不是在城市里长大的，而是在某个夏天、某条河边，忽然长大的。',
    body: '',
    source: '《呼兰河传》萧红',
    tags: ['童年', '河流', '故乡'],
    backHeadline: '回忆的笔调，让平凡事物有了光。',
    backBody:
      '萧红写后花园、写祖父，用的都是极浅的句子，情感却压在句子的缝隙里。读的时候不必急着找中心思想，先把节奏放慢，注意她反复回到的那些细节，那是记忆在替她说话。',
  },
  {
    id: 'deck-literary-02',
    template: 'literary',
    eyebrow: '文学人文 · 摘句',
    title: '满地都是六便士，他却抬头看见了月亮。',
    body: '',
    source: '《月亮与六便士》毛姆',
    tags: ['理想', '选择', '代价'],
    backHeadline: '名句其实不在原著正文。',
    backBody:
      '这句话是对主人公经历的概括，并非小说原文。它之所以流传，是因为把一个老问题说得干净：安稳与热爱之间，总要付一样代价。引用时最好注明出处，避免误传。',
  },
  {
    id: 'deck-method-01',
    template: 'methodology',
    eyebrow: '阅读方法论 · 检视',
    title: '先看骨架，再读血肉：一本书的检视阅读法。',
    body: '拿到书先别逐字读。看书名与序言，翻目录，抽读两三个与主题相关的章节，再回头读开头与结尾。十分钟到半小时之后，你就应该能回答：这本书在谈什么，值不值得我精读。',
    source: '《如何阅读一本书》',
    tags: ['检视阅读', '目录', '提问'],
    backHeadline: '检视的目的不是快，而是决定。',
    backBody:
      '检视阅读是一种筛选动作：它替你决定这本书要不要进入精读队列。判断标准很朴素：问题是否与你有关，论证是否扎实，读完后你能不能用三句话复述它的主张。',
  },
  {
    id: 'deck-method-02',
    template: 'methodology',
    eyebrow: '阅读方法论 · 笔记',
    title: '用自己的话重写一遍，才算真的读过。',
    body: '读到有共鸣的地方，合上书，凭记忆写两三句卡片笔记：一句原文出处，一句自己的转述，一句它让你想到的旧知识。卡片之间互相引用，时间久了，笔记会自己长出结构。',
    source: '《卡片笔记写作法》',
    tags: ['卡片笔记', '转述', '联结'],
    backHeadline: '转述是最便宜的深度加工。',
    backBody:
      '抄原文几乎不消耗理解力，转述却强迫大脑重新组织语言。写得卡顿没关系，卡顿恰恰说明你在调动理解，而不是在搬运文字。',
  },
  {
    id: 'deck-literary-03',
    template: 'literary',
    eyebrow: '文学人文 · 摘句',
    title: '世界以痛吻我，要我报之以歌。',
    body: '',
    source: '《飞鸟集》泰戈尔',
    tags: ['苦难', '坚韧'],
    backHeadline: '诗句的力量在于姿态，不在辩解。',
    backBody:
      '这不是教人粉饰痛苦，而是给出一种回应方式：承认它发生了，然后选择用怎样的声音活下去。朗读一遍原句，注意「要我」二字，是主动领受，不是被动挨打。',
  },
];

/** 卡面固定高度（正反面同高，固定值最稳）。 */
const CARD_HEIGHT = 260;
/** 卡面圆角：22dp（允许直接写数字，不新增主题 token）。 */
const CARD_RADIUS = 22;
/** 主卡宽度夹取下限。 */
const CARD_WIDTH_MIN = 244;
/** 主卡宽度夹取上限。 */
const CARD_WIDTH_MAX = 256;
/**
 * 物理步距：横向拖 90dp 换一张（VAN-325 棘轮阻尼）。
 *
 * 必须与 `arc-deck-detent.ts` 导出的 `CARD_STEP` 数值一致；worklet 内直接
 * 内联数字常量（number 会被闭包捕获，安全），不跨模块调用 helper 函数。
 */
const CARD_STEP = 90;
/** 扇形横向位移：每偏一张 26dp。 */
const FAN_X_STEP = 26;
/**
 * 扇形卡的下沉余量上限：最远卡（offset 2）纵向下沉 `2 * 8 + 2 * 2 * 2 = 24dp`。
 *
 * 舞台高度按 `CARD_HEIGHT + FAN_SINK_MAX + 4` 计算，24dp 下沉 + 4dp 底部呼吸
 * 恰好完整容纳最远一张侧卡，卡面不被舞台裁切。
 */
const FAN_SINK_MAX = 20;
/** 渲染窗口：只渲染与居中卡相距不超过 2 张的卡。 */
const FAN_WINDOW = 2;
/**
 * 弹簧吸附配置（切卡与翻面共用）：高刚度 + 过冲钳制，棘轮阻尼下吸附更干脆。
 * 必须与 `arc-deck-detent.ts` 的文档约定保持一致（VAN-325）。
 */
const SPRING_CONFIG = {
  stiffness: 280,
  damping: 30,
  mass: 0.9,
  overshootClamping: true,
} as const;

/**
 * 刻度震动安全封装：Selection 轻震（iOS distinguishable / Android 短促）。
 * 失败静默吞掉（老设备 / 模拟器可能不支持），绝不让震动错误打断手势链路。
 * 只在 JS 线程经 `runOnJS` 调用；worklet 内严禁直接调用。
 */
function triggerDetentHaptic(): void {
  void Haptics.selectionAsync().catch(() => {});
}

/**
 * 把值夹进闭区间。
 *
 * 标记 `'worklet'` 后仍可在 JS 侧直接调用；但 UI 线程手势回调内不再调用它，
 * 一律内联 `Math.min / Math.max`，避免 Release APK 下任何跨线程函数调用开销。
 */
function clamp(value: number, min: number, max: number): number {
  'worklet';
  return Math.min(max, Math.max(min, value));
}

/** 扇形卡槽（含扇形动画与双面翻转），由主组件按渲染窗口挂载。 */
interface FanCardProps {
  readonly index: number;
  readonly card: KnowledgeDeckCard;
  readonly cardWidth: number;
  readonly isCenter: boolean;
  readonly faceFlipped: boolean;
  readonly reduceMotion: boolean;
  readonly continuousIndex: SharedValue<number>;
  readonly flipProgress: SharedValue<number>;
  readonly onPressCard: (index: number) => void;
  readonly onToggleFlip: () => void;
}

/** 单张扇形卡。 */
function FanCard({
  index,
  card,
  cardWidth,
  isCenter,
  faceFlipped,
  reduceMotion,
  continuousIndex,
  flipProgress,
  onPressCard,
  onToggleFlip,
}: FanCardProps): ReactElement {
  // 扇形常态位姿：横向 26dp/张、弧形下沉、倾斜 6 度/张、远卡缩小减淡。
  const fanStyle = useAnimatedStyle(() => {
    const offset = index - continuousIndex.value;
    const distance = Math.abs(offset);
    return {
      transform: [
        { translateX: offset * FAN_X_STEP },
        { translateY: distance * 8 + distance * distance * 2 },
        { rotateZ: `${reduceMotion ? 0 : offset * 6}deg` },
        { scale: 1 - Math.min(0.12, distance * 0.06) },
      ],
      // 实体厚纸卡：整卡恒 100% 不透明，绝不透出台呢底色。
      opacity: 1,
      zIndex: Math.round(30 - distance * 10),
    };
  });

  // 字面透明度：居中主卡 100% 清晰，`distance >= 0.72` 的侧卡完全隐去，
  // 彻底杜绝下层卡文字透过叠卡外露；横向拖卡滑向中心时字面平滑浮现。
  const faceContentFadeStyle = useAnimatedStyle(() => {
    const distance = Math.abs(index - continuousIndex.value);
    return { opacity: Math.max(0, 1 - distance * 1.4) };
  });

  // 叠纸色阶遮罩：居中主卡 0（纯白），第 2 / 3 层侧卡逐层加深暖米纸张色差。
  // 必须显式给 zIndex 3：正反面面层分别持有 zIndex 2 / 1，无 zIndex 的遮罩会被它们
  // 整层盖住，只在圆角抗锯齿缝隙透出细边（实测侧卡内部仍是纯白 #FFFFFF）。
  const stackShadeStyle = useAnimatedStyle(() => {
    const distance = Math.abs(index - continuousIndex.value);
    return { opacity: Math.min(0.82, distance * 0.44), zIndex: 3 };
  });

  // 正面：只有居中主卡跟随翻面进度；侧卡恒为 0 度正面。
  // 正常态 rotateY 0 到 180 度，90 度后整体隐去；降级态纯透明度淡出。
  const frontStyle = useAnimatedStyle(() => {
    if (!isCenter) {
      return {
        transform: reduceMotion
          ? []
          : [{ perspective: 1000 }, { rotateY: '0deg' }],
        opacity: 1,
        zIndex: 2,
      };
    }
    const deg = flipProgress.value * 180;
    if (reduceMotion) {
      return {
        transform: [],
        opacity: 1 - flipProgress.value,
        zIndex: flipProgress.value > 0.5 ? 1 : 2,
      };
    }
    return {
      transform: [{ perspective: 1000 }, { rotateY: `${deg}deg` }],
      opacity: deg <= 90 ? 1 : 0,
      zIndex: deg <= 90 ? 2 : 1,
    };
  });

  // 背面：正常态 rotateY 从 -180 度转到 0 度（deg - 180），文字始终正向；
  // 降级态纯透明度淡入，zIndex 按过半切换，避免两面同时命中。
  const backStyle = useAnimatedStyle(() => {
    if (!isCenter) {
      return {
        transform: reduceMotion
          ? []
          : [{ perspective: 1000 }, { rotateY: '-180deg' }],
        opacity: 0,
        zIndex: 1,
      };
    }
    const deg = flipProgress.value * 180;
    if (reduceMotion) {
      return {
        transform: [],
        opacity: flipProgress.value,
        zIndex: flipProgress.value > 0.5 ? 2 : 1,
      };
    }
    return {
      transform: [{ perspective: 1000 }, { rotateY: `${deg - 180}deg` }],
      opacity: deg > 90 ? 1 : 0,
      zIndex: deg > 90 ? 2 : 1,
    };
  });

  const handlePress = useCallback(() => {
    if (isCenter) {
      onToggleFlip();
    } else {
      onPressCard(index);
    }
  }, [index, isCenter, onPressCard, onToggleFlip]);

  const backHeadline = card.backHeadline ?? '换个角度，再看一遍。';
  const backBody = card.backBody ?? card.body;

  return (
    <Animated.View
      style={[
        styles.cardSlot,
        { width: cardWidth, marginLeft: -cardWidth / 2 },
        fanStyle,
      ]}
    >
      <Pressable
        onPress={handlePress}
        accessibilityRole="button"
        accessibilityLabel={`第${index + 1}张，${card.title}`}
        accessibilityState={{ selected: isCenter }}
        style={styles.pressArea}
      >
        <View style={styles.cardShell}>
          <View
            pointerEvents={faceFlipped ? 'none' : 'auto'}
            style={StyleSheet.absoluteFill}
          >
            <Animated.View style={[StyleSheet.absoluteFill, styles.faceClip, frontStyle]}>
              {/* 字面跟随 distance 淡隐：侧卡彻底不露字，滑向中心时平滑浮现 */}
              <Animated.View style={[styles.faceInner, faceContentFadeStyle]}>
                <CardFront card={card} />
              </Animated.View>
            </Animated.View>
          </View>
          <View
            pointerEvents={faceFlipped ? 'auto' : 'none'}
            style={StyleSheet.absoluteFill}
          >
            <Animated.View style={[StyleSheet.absoluteFill, styles.faceClip, backStyle]}>
              <Animated.View style={[styles.faceInner, faceContentFadeStyle]}>
                <CardBack backHeadline={backHeadline} backBody={backBody} />
              </Animated.View>
            </Animated.View>
          </View>
          {/* 叠纸色阶遮罩：最上层、不接触摸，居中主卡为 0（纯白），侧卡呈暖米层次 */}
          <Animated.View
            pointerEvents="none"
            style={[StyleSheet.absoluteFill, styles.stackShade, stackShadeStyle]}
          />
        </View>
      </Pressable>
    </Animated.View>
  );
}

/** 卡面正面排版：literary 金句式 / methodology 正文式，共用 eyebrow 与出处。 */
function CardFront({ card }: { readonly card: KnowledgeDeckCard }): ReactElement {
  const tags = card.tags;
  const tagLine = tags === undefined ? null : tags.join(' · ');
  // 触发语：真实知识卡的 `front_trigger` 由宿主映射进 `body`。
  // 既有默认卡组 literary 的 `body` 为空串，此时完全维持旧排版（4 行金句）。
  const triggerText = card.body.trim();
  return (
    <View style={styles.faceContent}>
      <SansText variant="eyebrow" style={styles.faceEyebrow}>
        {card.eyebrow}
      </SansText>
      {card.template === 'literary' ? (
        <View>
          <SerifText
            variant="name"
            numberOfLines={triggerText.length > 0 ? 3 : 4}
            style={styles.faceQuote}
          >
            {card.title}
          </SerifText>
          {triggerText.length > 0 ? (
            <SansText variant="body" numberOfLines={3} style={styles.faceTrigger}>
              {triggerText}
            </SansText>
          ) : null}
        </View>
      ) : (
        <View>
          <SerifText variant="name" numberOfLines={2} style={styles.faceTitle}>
            {card.title}
          </SerifText>
          <SansText variant="body" numberOfLines={4} style={styles.faceBody}>
            {card.body}
          </SansText>
        </View>
      )}
      <View style={styles.faceFooter}>
        <Hairline style={styles.faceHairline} />
        <SansText variant="caption" style={styles.faceSource}>
          {card.source}
        </SansText>
        {tagLine === null ? null : (
          <WashWell style={styles.faceTagWell}>
            <SansText variant="meta" style={styles.faceTagText}>
              {tagLine}
            </SansText>
          </WashWell>
        )}
      </View>
    </View>
  );
}

/** 卡面背面排版：解析短语 + 详细说明，底部提示翻回。 */
function CardBack({
  backHeadline,
  backBody,
}: {
  readonly backHeadline: string;
  readonly backBody: string;
}): ReactElement {
  return (
    <View style={styles.faceContent}>
      <SansText variant="eyebrow" style={styles.faceEyebrow}>
        反面 · 解析
      </SansText>
      <SerifText variant="name" numberOfLines={2} style={styles.faceTitle}>
        {backHeadline}
      </SerifText>
      <Hairline style={styles.faceHairline} />
      <SansText variant="body" numberOfLines={5} style={styles.faceBody}>
        {backBody}
      </SansText>
      <View style={styles.faceFooter}>
        <SansText variant="caption" style={styles.faceHint}>
          轻点卡片翻回正面
        </SansText>
      </View>
    </View>
  );
}

/**
 * 扇形知识卡抽卡器：拖拽扇形切卡，轻点主卡双面 3D 翻转。
 *
 * 通过 `ref` 暴露 `nextCard` / `toggleFlip` / `getState`，便于宿主底部主按钮
 * 联动「翻看解析」与「下一张卡」（沿用 `MultiDetentSpringSheetHandle` 的既有模式）。
 */
export const ArcCardDeckFanPicker = forwardRef<
  ArcCardDeckFanPickerHandle,
  ArcCardDeckFanPickerProps
>(function ArcCardDeckFanPicker(
  {
    cards = DEFAULT_KNOWLEDGE_DECK,
    initialIndex,
    onCardChange,
    onFlipChange,
    surface = 'felt',
    showFlipChip = false,
    style,
  }: ArcCardDeckFanPickerProps,
  ref,
): ReactElement {
  const reduceMotion = useEffectiveReducedMotion();
  const { width: windowWidth } = useWindowDimensions();
  const felt = surface === 'felt';

  const cardCount = cards.length;
  const initial = clamp(Math.round(initialIndex ?? 0), 0, Math.max(0, cardCount - 1));
  const [activeIndex, setActiveIndex] = useState(initial);
  const [windowIndex, setWindowIndex] = useState(initial);
  const [flipped, setFlipped] = useState(false);
  // 翻面状态镜像：供换卡复位时判断「是否需要通知宿主」。
  const flippedRef = useRef(false);

  // 连续下标：拖拽期间每帧更新，松手后弹簧（或降级 timing）吸附到整数。
  const continuousIndex = useSharedValue(initial);
  // 拖拽起点下标快照。
  const panStartIndex = useSharedValue(initial);
  // 当前已震动的刻度槽位：跨过新槽位时触发一次 selection 震动（VAN-325）。
  const activeDetentSlot = useSharedValue(initial);
  // 翻面进度：0 正面，1 背面。
  const flipProgress = useSharedValue(0);

  // 渲染窗口：跨整数时才 runOnJS 一次，避免每帧通知 JS。
  useAnimatedReaction(
    () => Math.round(continuousIndex.value),
    (current, previous) => {
      if (current !== previous) {
        runOnJS(setWindowIndex)(current);
      }
    },
  );

  /** 主卡宽度：360dp 屏约 256，窄屏下限 244。 */
  const cardWidth = Math.max(
    CARD_WIDTH_MIN,
    Math.min(CARD_WIDTH_MAX, Math.min(280, windowWidth - 92)),
  );

  // 卡组缩短（作用域切换 / 题包刷新后卡数变化）时把居中下标钳回有效范围，
  // 避免出现「没有居中卡」的空舞台。卡数不变则完全不动，既有动画零影响。
  useEffect(() => {
    if (cardCount === 0 || activeIndex <= cardCount - 1) {
      return;
    }
    const target = cardCount - 1;
    setActiveIndex(target);
    setWindowIndex(target);
    continuousIndex.value = target;
    flippedRef.current = false;
    setFlipped(false);
    flipProgress.value = 0;
  }, [activeIndex, cardCount, continuousIndex, flipProgress]);

  /** 复位翻面回正面（150ms 平稳过渡），并同步通知宿主复位按钮文案。 */
  const resetFlip = useCallback(() => {
    const wasFlipped = flippedRef.current;
    flippedRef.current = false;
    setFlipped(false);
    flipProgress.value = withTiming(0, { duration: REDUCED_MOTION_DURATION_MS });
    if (wasFlipped) {
      onFlipChange?.(false);
    }
  }, [flipProgress, onFlipChange]);

  /** 吸附落定：更新 JS 下标、复位翻面并回调父级（只触发一次）。 */
  const settleOnIndex = useCallback(
    (target: number) => {
      setActiveIndex(target);
      resetFlip();
      const card = cards[target];
      if (card !== undefined) {
        onCardChange?.(target, card);
      }
    },
    [cards, onCardChange, resetFlip],
  );

  /** 切到指定下标：弹簧（或降级 timing）吸附 + 复位翻面 + 回调。 */
  const goToCard = useCallback(
    (index: number) => {
      const target = clamp(Math.round(index), 0, Math.max(0, cardCount - 1));
      continuousIndex.value = reduceMotion
        ? withTiming(target, {
            duration: REDUCED_MOTION_DURATION_MS,
            easing: Easing.out(Easing.quad),
          })
        : withSpring(target, SPRING_CONFIG);
      settleOnIndex(target);
    },
    [cardCount, continuousIndex, reduceMotion, settleOnIndex],
  );

  /** 翻面切换：正常态弹簧 0 到 1，降级态 150ms timing 纯透明度交叉。 */
  const toggleFlip = useCallback(() => {
    const next = flipped ? 0 : 1;
    flippedRef.current = next === 1;
    setFlipped(next === 1);
    flipProgress.value = reduceMotion
      ? withTiming(next, { duration: REDUCED_MOTION_DURATION_MS })
      : withSpring(next, SPRING_CONFIG);
    onFlipChange?.(next === 1);
  }, [flipped, flipProgress, onFlipChange, reduceMotion]);

  // UI worklet 只允许纯数学运算：上限在 JS 侧算好再捕获进去。
  const maxIndex = Math.max(0, cardCount - 1);
  // 横向拖拽：铁律配置 activeOffsetX([-12, 12]) 与 failOffsetY([-18, 18])。
  const panGesture = useMemo(
    () =>
      Gesture.Pan()
        .activeOffsetX([-12, 12])
        .failOffsetY([-18, 18])
        .onBegin(() => {
          'worklet';
          panStartIndex.value = continuousIndex.value;
          activeDetentSlot.value = Math.round(continuousIndex.value);
        })
        .onUpdate((event) => {
          'worklet';
          // 直接内联纯数学：绝不在 UI 线程调用任何普通 JS 函数（Release 下会闪退）。
          // 公式与 arc-deck-detent.ts 的 computeDetentPosition 完全一致（同步维护）：
          // 先磁吸阻尼（小数部分向整点拉近），再对 [0, maxIndex] 边界橡皮筋。
          const rawOffset = -event.translationX / CARD_STEP;
          const raw = panStartIndex.value + rawOffset;
          const slot = Math.floor(raw);
          const u = raw - slot;
          const damped = slot + u - 0.14 * Math.sin(2 * Math.PI * u);
          let positioned: number;
          if (damped < 0) {
            positioned = -Math.min(0.28, -damped * 0.15);
          } else if (damped > maxIndex) {
            positioned = maxIndex + Math.min(0.28, (damped - maxIndex) * 0.15);
          } else {
            positioned = damped;
          }
          continuousIndex.value = positioned;
          // 刻度震动：跨过新槽位（在有效范围内）时震动一次；越界不震动。
          const slotIndex = Math.round(positioned);
          if (
            slotIndex !== activeDetentSlot.value &&
            slotIndex >= 0 &&
            slotIndex <= maxIndex
          ) {
            activeDetentSlot.value = slotIndex;
            runOnJS(triggerDetentHaptic)();
          }
        })
        .onEnd((event) => {
          'worklet';
          // 棘轮限档：公式与 arc-deck-detent.ts 的 resolveDetentEndTarget 完全一致
          // （同步维护）。常规轻拨 / 短拖目标严格钳制在起点槽位 ±1，杜绝高速远抛；
          // 长拖按当前实时磁吸位置落位，绝不叠加 velocityX 惯性项。
          const distance = Math.abs(event.translationX);
          let target: number;
          if (distance < CARD_STEP * 1.35) {
            const startSlot = Math.round(panStartIndex.value);
            const direction =
              event.translationX < 0 ? 1 : event.translationX > 0 ? -1 : 0;
            const sameDirection = event.translationX * event.velocityX > 0;
            const shouldStep =
              distance > CARD_STEP * 0.24 ||
              (sameDirection && Math.abs(event.velocityX) > 260);
            target = Math.max(
              startSlot - 1,
              Math.min(startSlot + 1, startSlot + (shouldStep ? direction : 0)),
            );
          } else {
            target = Math.round(
              Math.min(maxIndex, Math.max(0, continuousIndex.value)),
            );
          }
          target = Math.min(maxIndex, Math.max(0, target));
          // 落位到新槽位时补一次刻度震动（快速轻拨步进相邻槽也有反馈）。
          if (target !== activeDetentSlot.value) {
            activeDetentSlot.value = target;
            runOnJS(triggerDetentHaptic)();
          }
          continuousIndex.value = reduceMotion
            ? withTiming(target, {
                duration: REDUCED_MOTION_DURATION_MS,
                easing: Easing.out(Easing.quad),
              })
            : withSpring(target, SPRING_CONFIG);
          runOnJS(settleOnIndex)(target);
        }),
    [
      activeDetentSlot,
      continuousIndex,
      maxIndex,
      panStartIndex,
      reduceMotion,
      settleOnIndex,
    ],
  );

  const goPrev = useCallback(() => {
    goToCard(activeIndex - 1);
  }, [activeIndex, goToCard]);
  const goNext = useCallback(() => {
    goToCard(activeIndex + 1);
  }, [activeIndex, goToCard]);

  // 宿主底部主按钮的联动句柄：只暴露最小动作与只读快照。
  useImperativeHandle(
    ref,
    () => ({
      nextCard: () => {
        // 与左右 RoundKey 一致：末尾钳制在最后一张，不做长距离回卷。
        goToCard(clamp(activeIndex + 1, 0, Math.max(0, cardCount - 1)));
      },
      goToIndex: (index: number) => {
        // 编程式定位：越界自动夹取，并复位回正面（与 RoundKey 切卡同一条路径）。
        goToCard(clamp(Math.round(Number.isFinite(index) ? index : 0), 0, Math.max(0, cardCount - 1)));
      },
      toggleFlip: () => {
        const next = !flipped;
        toggleFlip();
        return next;
      },
      getState: () => ({ index: activeIndex, flipped }),
    }),
    [activeIndex, cardCount, flipped, goToCard, toggleFlip],
  );

  if (cardCount === 0) {
    return <View style={style} />;
  }

  const counterColor = felt ? colors.onBaize2 : colors.ink2;
  const hintColor = felt ? colors.onBaize3 : colors.ink3;

  return (
    <View style={style}>
      <View style={[styles.stage, { height: CARD_HEIGHT + FAN_SINK_MAX + 4 }]}>
        <GestureDetector gesture={panGesture}>
          <View style={styles.stageInner}>
            {cards.map((card, index) => {
              if (Math.abs(index - windowIndex) > FAN_WINDOW) {
                return null;
              }
              return (
                <FanCard
                  key={card.id}
                  index={index}
                  card={card}
                  cardWidth={cardWidth}
                  isCenter={index === activeIndex}
                  faceFlipped={flipped && index === activeIndex}
                  reduceMotion={reduceMotion}
                  continuousIndex={continuousIndex}
                  flipProgress={flipProgress}
                  onPressCard={goToCard}
                  onToggleFlip={toggleFlip}
                />
              );
            })}
          </View>
        </GestureDetector>
      </View>

      <View style={styles.controlsRow}>
        <RoundKey
          icon={ChevronLeft}
          size={32}
          compactLayout
          onPress={goPrev}
          accessibilityLabel="上一张知识卡"
          surface={surface}
        />
        <View style={styles.controlsMeta}>
          <SansText variant="meta" style={{ color: counterColor }}>
            {`第 ${activeIndex + 1} / ${cardCount} 张`}
          </SansText>
          <SansText variant="caption" style={{ color: hintColor }}>
            轻点卡片翻面
          </SansText>
        </View>
        <RoundKey
          icon={ChevronRight}
          size={32}
          compactLayout
          onPress={goNext}
          accessibilityLabel="下一张知识卡"
          surface={surface}
        />
      </View>

      {showFlipChip ? (
        <View style={styles.flipRow}>
          {/* Chip 传 onPress 时自带 hitSlop 7，34dp 视觉高度补足 48dp 热区。 */}
          <Chip label={flipped ? '翻回正面' : '翻面看解析'} onPress={toggleFlip} surface={surface} />
        </View>
      ) : null}
    </View>
  );
});

const styles = StyleSheet.create({
  stage: {
    overflow: 'hidden',
    justifyContent: 'flex-start',
  },
  stageInner: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'flex-start',
  },
  cardSlot: {
    position: 'absolute',
    left: '50%',
    top: 0,
    height: CARD_HEIGHT,
  },
  pressArea: {
    width: '100%',
    height: '100%',
  },
  cardShell: {
    width: '100%',
    height: '100%',
    borderRadius: CARD_RADIUS,
    backgroundColor: colors.sheet,
    borderWidth: 0.5,
    borderColor: colors.hairline,
    overflow: 'hidden',
  },
  faceClip: {
    borderRadius: CARD_RADIUS,
    overflow: 'hidden',
    backgroundColor: colors.sheet,
  },
  faceInner: {
    flex: 1,
  },
  stackShade: {
    backgroundColor: colors.wash,
    borderRadius: CARD_RADIUS,
  },
  faceContent: {
    flex: 1,
    paddingTop: 18,
    paddingBottom: 16,
    paddingHorizontal: 18,
  },
  faceEyebrow: {
    color: colors.ink3,
  },
  faceQuote: {
    color: colors.ink,
    marginTop: 12,
  },
  faceTrigger: {
    color: colors.ink2,
    marginTop: 10,
    fontSize: 12.5,
    lineHeight: 18,
  },
  faceTitle: {
    color: colors.ink,
    marginTop: 10,
  },
  faceBody: {
    color: colors.ink2,
    marginTop: 8,
    fontSize: 13,
    lineHeight: 19,
  },
  faceFooter: {
    marginTop: 'auto',
  },
  faceHairline: {
    marginBottom: 8,
  },
  faceSource: {
    color: colors.ink3,
    textAlign: 'right',
  },
  faceTagWell: {
    marginTop: 8,
    paddingVertical: 5,
    paddingHorizontal: 10,
  },
  faceTagText: {
    color: colors.ink2,
  },
  faceHint: {
    color: colors.ink3,
    textAlign: 'center',
  },
  controlsRow: {
    marginTop: 10,
    paddingHorizontal: 20,
    alignItems: 'center',
    flexDirection: 'row',
    justifyContent: 'space-between',
  },
  controlsMeta: {
    alignItems: 'center',
    flex: 1,
    rowGap: 2,
  },
  flipRow: {
    marginTop: 8,
    alignItems: 'center',
  },
});
