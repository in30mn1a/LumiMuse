/**
 * 纯文本相似度工具（无 DB 依赖）。
 * 从 memory-engine 抽出，供提取 supersede、AI 整理聚类等复用。
 */

export type PreparedTextBigrams = {
  normalizedLength: number;
  bigrams: Set<string>;
};

/** 归一化文本（去空白、小写）并预计算 bigram 集合，供多轮相似度比较复用。 */
export function prepareTextBigrams(text: string): PreparedTextBigrams {
  const normalized = text.replace(/\s+/g, '').toLowerCase();
  const bigrams = new Set<string>();
  for (let i = 0; i < normalized.length - 1; i += 1) {
    bigrams.add(normalized[i] + normalized[i + 1]);
  }
  return {
    normalizedLength: normalized.length,
    bigrams,
  };
}

function countBigramIntersection(a: Set<string>, b: Set<string>): number {
  const [smaller, larger] = a.size <= b.size ? [a, b] : [b, a];
  let count = 0;
  for (const item of smaller) {
    if (larger.has(item)) count += 1;
  }
  return count;
}

/** 基于预计算 bigram 的 Bigram Jaccard 相似度（无并集 Set 分配）。 */
export function contentSimilarityFromPrepared(
  a: PreparedTextBigrams,
  b: PreparedTextBigrams,
): number {
  if (a.normalizedLength === 0 || b.normalizedLength === 0) return 0;
  if (a.bigrams.size === 0 || b.bigrams.size === 0) return 0;

  const intersectionSize = countBigramIntersection(a.bigrams, b.bigrams);
  const unionSize = a.bigrams.size + b.bigrams.size - intersectionSize;
  return unionSize === 0 ? 0 : intersectionSize / unionSize;
}

/**
 * 基于预计算 bigram 的 supersede / 聚类文本相似度：单遍同时计算 Jaccard 与「较短方包含度」并取 max。
 * 短文本（较短方 < 20 字）不做包含度加成，避免误并。
 */
export function supersedeTextSimilarityFromPrepared(
  a: PreparedTextBigrams,
  b: PreparedTextBigrams,
): number {
  if (a.normalizedLength < 2 || b.normalizedLength < 2) {
    return contentSimilarityFromPrepared(a, b);
  }
  if (a.bigrams.size === 0 || b.bigrams.size === 0) return 0;

  const intersectionSize = countBigramIntersection(a.bigrams, b.bigrams);
  const unionSize = a.bigrams.size + b.bigrams.size - intersectionSize;
  const jaccard = unionSize === 0 ? 0 : intersectionSize / unionSize;
  const shorterLength = Math.min(a.normalizedLength, b.normalizedLength);
  const smallerSize = Math.min(a.bigrams.size, b.bigrams.size);
  const containmentSimilarity = smallerSize === 0 || shorterLength < 20 ? 0 : intersectionSize / smallerSize;
  return Math.max(jaccard, containmentSimilarity);
}

/** Bigram Jaccard 相似度（去空白、小写）。 */
export function contentSimilarity(a: string, b: string): number {
  return contentSimilarityFromPrepared(prepareTextBigrams(a), prepareTextBigrams(b));
}

/**
 * supersede / 聚类用的文本相似度：Jaccard 与「较短方包含度」取 max。
 * 短文本（较短方 < 20 字）不做包含度加成，避免误并。
 */
export function supersedeTextSimilarity(a: string, b: string): number {
  return supersedeTextSimilarityFromPrepared(prepareTextBigrams(a), prepareTextBigrams(b));
}
