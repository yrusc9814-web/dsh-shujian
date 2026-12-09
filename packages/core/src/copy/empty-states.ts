/**
 * 全链路空状态文案总表（VAN-225）。
 *
 * 与错误文案同一套口吻：克制、温润、说人话，
 * 每条 message 都给出下一步动作，或说明空着也很正常。
 */

export const EMPTY_STATE_CODES = [
  'library.empty',
  'mistakes.empty',
  'academy_feed.empty',
  'quotes.empty',
  'chapter_annotations.empty',
  'book_question_pack.empty',
] as const;

export type EmptyStateCode = (typeof EMPTY_STATE_CODES)[number];

export interface EmptyStateCopyEntry {
  readonly code: EmptyStateCode;
  readonly title: string;
  readonly message: string;
  readonly actionLabel: string;
}

export const EMPTY_STATE_COPY_MAP: Record<EmptyStateCode, EmptyStateCopyEntry> = {
  'library.empty': {
    code: 'library.empty',
    title: '书房还是空的',
    message: '还没有书收进来。导入一本你喜欢的书，书房就从这里开始长起来。',
    actionLabel: '导入书籍',
  },
  'mistakes.empty': {
    code: 'mistakes.empty',
    title: '错题本是干净的',
    message: '目前还没有错题记录。这不是坏事，继续保持；有了错题，会自动帮你收在这里。',
    actionLabel: '去刷题',
  },
  'academy_feed.empty': {
    code: 'academy_feed.empty',
    title: '动态墙静悄悄',
    message: '书院里暂时还没有新动态。等大家的近况冒出来，这里就会热闹起来。',
    actionLabel: '刷新看看',
  },
  'quotes.empty': {
    code: 'quotes.empty',
    title: '金句本空着',
    message: '还没有收藏任何金句。读到打动你的句子时，随手一收，就都留在这本子里。',
    actionLabel: '去读书',
  },
  'chapter_annotations.empty': {
    code: 'chapter_annotations.empty',
    title: '本章还没有批注',
    message: '亲友还没有在这一章留下批注。邀请他们进来，读到哪儿都能聊到哪儿。',
    actionLabel: '邀请亲友',
  },
  'book_question_pack.empty': {
    code: 'book_question_pack.empty',
    title: '这本书还没绑题包',
    message: '这本书暂时没有配套的题包，刷不了题。先去挑一个合适的题包绑定。',
    actionLabel: '去选题包',
  },
};

export function getEmptyStateCopy(code: EmptyStateCode): EmptyStateCopyEntry {
  return EMPTY_STATE_COPY_MAP[code];
}
