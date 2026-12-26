import { Text, type TextProps } from 'react-native';

import type { ReaderFontFamily } from '../db/app-meta';
import { readerBodyFontStyle } from './reader-fonts';

export interface ReaderBodyTextProps extends TextProps {
  readonly family: ReaderFontFamily;
}

/** 字体只应用于正文，最后的样式固定字形与字重。 */
export function ReaderBodyText({ family, style, maxFontSizeMultiplier, ...props }: ReaderBodyTextProps) {
  return (
    <Text
      {...props}
      maxFontSizeMultiplier={maxFontSizeMultiplier ?? 1.1}
      style={[style, readerBodyFontStyle(family)]}
    />
  );
}
