/**
 * Question Quality Filter
 *
 * 过滤低质量题目
 */

export interface QuestionOutput {
  type: string;
  scenario: string;
  question: string;
  options: string[];
  correctAnswerIndex: number;
  explanation: string;
  commonMistake?: string;
  sourceQuote?: string;
}

/**
 * 低质量题过滤器
 */
export function isLowQualityQuestion(question: QuestionOutput): { isLowQuality: boolean; reason?: string } {
  const { scenario, question: questionText, options, correctAnswerIndex } = question;

  // 1. 检查是否是章节回忆题
  if (
    /第[0-9一二三四五六七八九十]+章/.test(questionText) ||
    /根据第[0-9一二三四五六七八九十]+章/.test(questionText) ||
    /章节|原文|书中/.test(questionText)
  ) {
    return { isLowQuality: true, reason: '章节回忆题' };
  }

  // 2. 检查是否是定义背诵题
  if (
    /定义是|什么是.*的定义|下列.*定义/.test(questionText) ||
    /概念是|什么是.*的概念/.test(questionText)
  ) {
    // 除非是专业术语
    if (!/关键对话|安全感|对话氛围/.test(questionText)) {
      return { isLowQuality: true, reason: '定义背诵题' };
    }
  }

  // 3. 检查是否缺少现实场景
  if (scenario.length < 30) {
    return { isLowQuality: true, reason: '场景描述太短' };
  }

  // 4. 检查是否没有行动/判断
  if (
    !/(应该|最好|建议|首先|接下来|如何|怎么|处理|做法|回应|判断)/.test(questionText)
  ) {
    return { isLowQuality: true, reason: '缺少行动或判断' };
  }

  // 5. 检查答案是否可从题干直接抄
  const correctAnswer = options[correctAnswerIndex];
  if (correctAnswer && (scenario.includes(correctAnswer) || questionText.includes(correctAnswer))) {
    return { isLowQuality: true, reason: '答案可从题干直接抄' };
  }

  // 6. 检查选项是否过于相似
  const uniqueOptions = new Set(options.map(o => o.toLowerCase().trim()));
  if (uniqueOptions.size < options.length) {
    return { isLowQuality: true, reason: '选项重复' };
  }

  return { isLowQuality: false };
}
