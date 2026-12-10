/**
 * Glint ESLint v9 Flat Config —— 衬线字体封装防绕过守卫（VAN-234 / T-234）。
 *
 * 架构红线（DESIGN.md PO-1）：衬线只有 Regular 一个字重，统一经 <SerifText> 渲染；
 * 无衬线统一经 <SansText>。本配置拦三类绕过行为：
 *   a) 导入 14.8MB 全量字体包 @expo-google-fonts/noto-serif-sc，或从 theme 导入
 *      底层常量 SERIF_FONT_FAMILY / 直接导入 theme/tokens；
 *   b) 任意样式对象里手写衬线 fontFamily；
 *   c) 在 <SerifText> 上用 as any / as unknown 类型断言塞 fontWeight / fontStyle。
 *
 * 约束：
 * - 纯 AST 检查，不开 type-aware（无 project/projectService），避免 lint 变慢与
 *   tsconfig 依赖；
 * - 不加载 typescript-eslint 推荐规则集，规则集最小化，保证 `npm run lint` 在
 *   既有代码上零误报；
 * - 规则 2（no-serif-font-family）刻意不拦 CallExpression 返回值，因此
 *   `fontFamily: readerFontStyle(...)` 这类经 src/probe/reader-font.ts 的合法
 *   间接调用不受影响，`...fontStyle` 展开也不会误报。
 */
import tseslint from 'typescript-eslint';

/** 衬线字体名特征（小写匹配；'sans-serif' 等无害值已在调用点排除）。 */
const SERIF_NAME_RE = /(serif|song|glintserif|notoserif|new york|times|georgia)/i;
/** 明确无害的字体族字符串字面量（trim 后精确相等才豁免）。 */
const INNOCUOUS_FAMILY = new Set(['sans-serif', 'system-ui', '-apple-system']);

/** 被移除的全量字体包（含任意子路径，如 /400Regular）。 */
const NOTO_SERIF_PACKAGE_RE = /^@expo-google-fonts\/noto-serif-sc(\/|$)/;
/** 从 theme 目录导入（相对或 @/ alias）。 */
const THEME_IMPORT_RE = /^\.{1,2}\/.*theme(\/|$)|^@\/theme(\/|$)/;
/** theme/tokens 直连导入（允许任意扩展名后缀）。 */
const THEME_TOKENS_RE = /(^|\/)theme\/tokens(\.[cm]?[jt]sx?)?$/;

function isSerifTextElement(node) {
  return (
    node !== null &&
    typeof node === 'object' &&
    node.type === 'JSXOpeningElement' &&
    node.name !== null &&
    typeof node.name === 'object' &&
    node.name.type === 'JSXIdentifier' &&
    node.name.name === 'SerifText'
  );
}

/** 取 JSXAttribute 的值表达式；字符串字面量等非容器值原样返回。 */
function jsxAttributeExpression(attr) {
  if (!attr.value) {
    return null;
  }
  if (attr.value.type === 'JSXExpressionContainer') {
    return attr.value.expression.type === 'JSXEmptyExpression' ? null : attr.value.expression;
  }
  return attr.value;
}

/** 拼出 Identifier / MemberExpression 的可读文本（用于 SERIF 特征判断）。 */
function identifierChainText(node) {
  if (!node || typeof node !== 'object') {
    return '';
  }
  if (node.type === 'Identifier') {
    return node.name;
  }
  if (node.type === 'MemberExpression' && !node.computed) {
    const object = identifierChainText(node.object);
    const property = node.property && node.property.type === 'Identifier' ? node.property.name : '';
    return property ? `${object}.${property}` : object;
  }
  return '';
}

function propertyKeyName(key) {
  if (!key || typeof key !== 'object') {
    return '';
  }
  if (key.type === 'Identifier') {
    return key.name;
  }
  if (key.type === 'Literal' && typeof key.value === 'string') {
    return key.value;
  }
  return '';
}

/**
 * 规则 1：glint/no-serif-font-import
 * 拦截 AST 形态：
 * - ImportDeclaration / ExportNamedDeclaration / ExportAllDeclaration 的 source
 *   匹配 @expo-google-fonts/noto-serif-sc（含任意子路径）；
 * - CallExpression(require) 的字符串实参匹配上述包名；
 * - 从 theme 目录导入且指定符 imported.name === 'SERIF_FONT_FAMILY'；
 * - source 指向 theme/tokens 的任意导入。
 */
const noSerifFontImport = {
  meta: {
    type: 'problem',
    docs: {
      description: '禁止导入全量衬线字体包与 theme 底层字体常量（DESIGN.md PO-1）',
    },
    schema: [],
    messages: {
      notoSerifPackage:
        '禁止导入 @expo-google-fonts/noto-serif-sc：该包携带 14.8MB 全量 TTF 会打进 APK；衬线字体已裁剪为 ~3MB 子集，请使用 <SerifText> / SERIF_FONT_FAMILY。',
      serifConstantFromTheme:
        '禁止从 theme 导入底层常量 SERIF_FONT_FAMILY：业务代码必须使用 <SerifText>，字体族常量仅供 theme 内部与 _layout.tsx 注册使用。',
      themeTokensDirect:
        '禁止直接导入 theme/tokens：请从 theme 统一 API 导入 colors / typography / <SerifText> / <SansText>。',
    },
  },
  create(context) {
    function reportPackageSource(sourceNode) {
      if (
        sourceNode &&
        sourceNode.type === 'Literal' &&
        typeof sourceNode.value === 'string' &&
        NOTO_SERIF_PACKAGE_RE.test(sourceNode.value)
      ) {
        context.report({ node: sourceNode, messageId: 'notoSerifPackage' });
      }
    }

    function checkThemeImport(node) {
      const source = typeof node.source.value === 'string' ? node.source.value : '';
      if (THEME_TOKENS_RE.test(source)) {
        context.report({ node: node.source, messageId: 'themeTokensDirect' });
        return;
      }
      if (!THEME_IMPORT_RE.test(source)) {
        return;
      }
      for (const specifier of node.specifiers) {
        if (
          specifier.type === 'ImportSpecifier' &&
          specifier.imported.type === 'Identifier' &&
          specifier.imported.name === 'SERIF_FONT_FAMILY'
        ) {
          context.report({ node: specifier, messageId: 'serifConstantFromTheme' });
        }
      }
    }

    return {
      ImportDeclaration(node) {
        reportPackageSource(node.source);
        checkThemeImport(node);
      },
      ExportNamedDeclaration(node) {
        if (node.source) {
          reportPackageSource(node.source);
          checkThemeImport(node);
        }
      },
      ExportAllDeclaration(node) {
        reportPackageSource(node.source);
      },
      CallExpression(node) {
        if (
          node.callee.type === 'Identifier' &&
          node.callee.name === 'require' &&
          node.arguments.length > 0
        ) {
          reportPackageSource(node.arguments[0]);
        }
      },
    };
  },
};

/**
 * 规则 2：glint/no-serif-font-family
 * 拦截 AST 形态（Property key 为 fontFamily / 'fontFamily'，且满足其一）：
 * - 值为字符串 Literal 且命中衬线特征正则（精确等于 sans-serif / system-ui /
 *   -apple-system 豁免）；
 * - 值为 TemplateLiteral，quasis 拼接文本命中同一正则；
 * - 值为 Identifier / MemberExpression，文本含 SERIF（大小写不敏感，涵盖
 *   NotoSerif / GlintSerif）；CallExpression 返回值不拦（合法间接调用）；
 * - <SerifText style={...}> 的 style 表达式里出现任意 fontFamily 属性
 *   （深度遍历，运行时兜底）。
 */
const noSerifFontFamily = {
  meta: {
    type: 'problem',
    docs: {
      description: '禁止手写衬线 fontFamily，衬线文本必须经 <SerifText>（DESIGN.md PO-1）',
    },
    schema: [],
    messages: {
      handwrittenSerif:
        '禁止手写衬线 fontFamily：衬线文本必须使用 <SerifText>（字体族由 SERIF_LOCK 在运行时锁定）。',
      serifTextLocked: '<SerifText> 的 style 不得包含 fontFamily；字体族已由封装锁定。',
      assertionInStyle:
        '禁止在 <SerifText> 的 style 里使用类型断言绕过字重/字体硬锁：合法写法不需要 as any / as unknown。',
    },
  },
  create(context) {
    function insideSerifTextElement(node) {
      return context.sourceCode
        .getAncestors(node)
        .some((ancestor) => isSerifTextElement(ancestor));
    }

    function reportHandwritten(node) {
      context.report({ node, messageId: 'handwrittenSerif' });
    }

    function checkFamilyValue(valueNode) {
      if (!valueNode || typeof valueNode !== 'object') {
        return;
      }
      if (valueNode.type === 'Literal' && typeof valueNode.value === 'string') {
        const text = valueNode.value.trim();
        if (!INNOCUOUS_FAMILY.has(text) && SERIF_NAME_RE.test(text)) {
          reportHandwritten(valueNode);
        }
        return;
      }
      if (valueNode.type === 'TemplateLiteral') {
        const text = valueNode.quasis
          .map((quasi) => quasi.value.cooked ?? quasi.value.raw)
          .join('')
          .trim();
        if (!INNOCUOUS_FAMILY.has(text) && SERIF_NAME_RE.test(text)) {
          reportHandwritten(valueNode);
        }
        return;
      }
      if (valueNode.type === 'Identifier' || valueNode.type === 'MemberExpression') {
        if (/serif/i.test(identifierChainText(valueNode))) {
          reportHandwritten(valueNode);
        }
        return;
      }
      // CallExpression 与其他形态：不拦。readerFontStyle(fontMode) 等函数返回值
      // 是白名单模块（src/probe/reader-font.ts）内部持有常量的合法间接调用。
    }

    /** 深度遍历表达式子树，对 fontFamily 属性与类型断言报错。 */
    function walkStyleExpression(root) {
      // visitorKeys 由 ESLint 的 SourceCode 提供，避免额外引入 eslint-visitor-keys
      // （那只是 eslint 的传递依赖，靠 hoist 偶然可见，不是契约）。
      const visitorKeys = context.sourceCode.visitorKeys ?? {};
      const stack = [root];
      while (stack.length > 0) {
        const node = stack.pop();
        if (!node || typeof node !== 'object' || typeof node.type !== 'string') {
          continue;
        }
        if (node.type === 'Property' && propertyKeyName(node.key) === 'fontFamily') {
          context.report({ node, messageId: 'serifTextLocked' });
          continue;
        }
        // 合法写法（对象字面量 / 数组 / StyleSheet 变量）根本不需要断言；
        // 出现任何非 `as const` 的类型断言都视为「试图绕过类型锁」，
        // 覆盖 `[{ fontWeight: '700' } as any]`、`({ ... } as TextStyle)` 等形态。
        if (
          (node.type === 'TSAsExpression' || node.type === 'TSTypeAssertion') &&
          !(
            node.typeAnnotation &&
            node.typeAnnotation.type === 'TSTypeReference' &&
            node.typeAnnotation.typeName &&
            node.typeAnnotation.typeName.type === 'Identifier' &&
            node.typeAnnotation.typeName.name === 'const'
          )
        ) {
          context.report({ node, messageId: 'assertionInStyle' });
        }
        const keys = visitorKeys[node.type] ?? [];
        for (const key of keys) {
          const child = node[key];
          if (Array.isArray(child)) {
            stack.push(...child);
          } else {
            stack.push(child);
          }
        }
      }
    }

    return {
      Property(node) {
        if (propertyKeyName(node.key) !== 'fontFamily') {
          return;
        }
        // 解构模式是「读取」而非「赋值」，不属于手写字体族。
        if (node.parent && node.parent.type === 'ObjectPattern') {
          return;
        }
        // <SerifText> style 内部的 fontFamily 由 JSXOpeningElement 分支以
        // serifTextLocked 文案统一报告，避免双重报错。
        if (insideSerifTextElement(node)) {
          return;
        }
        checkFamilyValue(node.value);
      },
      JSXOpeningElement(node) {
        if (!isSerifTextElement(node)) {
          return;
        }
        for (const attr of node.attributes) {
          if (attr.type !== 'JSXAttribute' || !attr.name || attr.name.name !== 'style') {
            continue;
          }
          const expression = jsxAttributeExpression(attr);
          if (expression) {
            // 根节点就是断言时交给 glint/no-serif-text-assertion（避免同一处报两条），
            // 这里只深入遍历非根节点，覆盖 `[{ fontWeight: '700' } as any]` 之类。
            if (expression.type === 'TSAsExpression' || expression.type === 'TSTypeAssertion') {
              continue;
            }
            walkStyleExpression(expression);
          }
        }
      },
    };
  },
};

/**
 * 规则 3：glint/no-serif-text-assertion
 * 拦截 AST 形态（<SerifText ...> 的 JSXAttribute）：
 * - style / fontWeight / fontStyle 的值表达式为 TSAsExpression 或
 *   TSTypeAssertion（as any / as unknown / as TextStyle / <any>）；
 * - fontWeight / fontStyle 属性出现任意值（类型层根本不存在这两个 prop）。
 * 同一属性命中断言形态时只报 typeAssertion 一条。
 */
const noSerifTextAssertion = {
  meta: {
    type: 'problem',
    docs: {
      description: '禁止用类型断言绕过 <SerifText> 的字重/字体硬锁（DESIGN.md PO-1）',
    },
    schema: [],
    messages: {
      typeAssertion:
        '禁止用类型断言绕过 <SerifText> 的字重/字体硬锁：不得在 style/fontWeight/fontStyle 上使用 as any / as unknown。请用 variant 或合法的颜色/尺寸样式。',
      weightProp: '<SerifText> 不接受 fontWeight / fontStyle：衬线只有 Regular 一个字重。',
    },
  },
  create(context) {
    return {
      JSXOpeningElement(node) {
        if (!isSerifTextElement(node)) {
          return;
        }
        for (const attr of node.attributes) {
          if (attr.type !== 'JSXAttribute' || !attr.name || attr.name.type !== 'JSXIdentifier') {
            continue;
          }
          const name = attr.name.name;
          if (name !== 'style' && name !== 'fontWeight' && name !== 'fontStyle') {
            continue;
          }
          const expression = jsxAttributeExpression(attr);
          if (expression && (expression.type === 'TSAsExpression' || expression.type === 'TSTypeAssertion')) {
            context.report({ node: attr, messageId: 'typeAssertion' });
            continue;
          }
          if (name === 'fontWeight' || name === 'fontStyle') {
            context.report({ node: attr, messageId: 'weightProp' });
          }
        }
      },
    };
  },
};

const glintPlugin = {
  meta: { name: 'glint' },
  rules: {
    'no-serif-font-import': noSerifFontImport,
    'no-serif-font-family': noSerifFontFamily,
    'no-serif-text-assertion': noSerifTextAssertion,
  },
};

export default tseslint.config(
  {
    ignores: [
      '**/node_modules/**',
      '**/.expo/**',
      'apps/mobile/android/**',
      'apps/mobile/ios/**',
      '**/dist/**',
      '**/coverage/**',
    ],
  },
  {
    files: ['apps/mobile/**/*.{ts,tsx}'],
    languageOptions: {
      parser: tseslint.parser,
      parserOptions: {
        ecmaVersion: 'latest',
        sourceType: 'module',
        ecmaFeatures: { jsx: true },
      },
    },
    plugins: { glint: glintPlugin },
    rules: {
      'glint/no-serif-font-import': 'error',
      'glint/no-serif-font-family': 'error',
      'glint/no-serif-text-assertion': 'error',
    },
  },
  // 白名单：合法持有字体族常量与字体包导入的文件。只关 no-serif-font-family 与
  // no-serif-font-import；no-serif-text-assertion 保持开启。
  {
    files: [
      'apps/mobile/src/theme/tokens.ts',
      'apps/mobile/src/theme/Typography.tsx',
      'apps/mobile/app/_layout.tsx',
      'apps/mobile/src/probe/reader-font.ts',
    ],
    rules: {
      'glint/no-serif-font-import': 'off',
      'glint/no-serif-font-family': 'off',
    },
  },
  // typetest 目录会故意写 as any 来证明类型锁存在，三条规则全部关闭。
  {
    files: ['apps/mobile/src/theme/__typetests__/**/*.{ts,tsx}'],
    rules: {
      'glint/no-serif-font-import': 'off',
      'glint/no-serif-font-family': 'off',
      'glint/no-serif-text-assertion': 'off',
    },
  },
);
