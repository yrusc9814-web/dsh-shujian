/**
 * `text-encoding@0.7.0` 的极简类型声明。
 *
 * 该包没有自带 `.d.ts`，且是 CommonJS 实现（运行时只有 default 导出）。
 * 这里只声明解析层实际用到的成员，避免引入完整的 DOM 类型。
 */
declare module 'text-encoding' {
  export interface TextDecoderOptions {
    readonly fatal?: boolean;
    readonly ignoreBOM?: boolean;
  }

  export interface TextDecodeOptions {
    readonly stream?: boolean;
  }

  export class TextDecoder {
    constructor(label?: string, options?: TextDecoderOptions);
    readonly encoding: string;
    readonly fatal: boolean;
    readonly ignoreBOM: boolean;
    decode(input?: Uint8Array | ArrayBuffer, options?: TextDecodeOptions): string;
  }

  export class TextEncoder {
    constructor(label?: string);
    readonly encoding: string;
    encode(input?: string): Uint8Array;
  }

  const textEncoding: {
    readonly TextDecoder: typeof TextDecoder;
    readonly TextEncoder: typeof TextEncoder;
  };

  export default textEncoding;
}
