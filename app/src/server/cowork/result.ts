import { stripModelThoughtBlocks } from '../utils/model-thought-sanitizer';

function removeRepetitiveLoops(text: string) {
    if (!text) return text;
    const sentences = text.split(/([。！？\n]+)/);
    const cleaned: string[] = [];

    for (const sentence of sentences) {
        const current = sentence.trim();
        if (!current) {
            cleaned.push(sentence);
            continue;
        }
        const previous = [...cleaned].reverse().find(value => value.trim());
        if (previous?.trim() === current) {
            if (current.length > 10) break;
        } else {
            cleaned.push(sentence);
        }
    }

    return cleaned.join('').replace(/(.{12,300}?)\1+/g, '$1').trim();
}

/** Mastra Agent の出力から推論用タグと連続リピートを取り除く。 */
export function cleanCoWorkResult(raw: string) {
    const content = stripModelThoughtBlocks(raw || '');
    const cleaned = removeRepetitiveLoops(content);
    return cleaned || '応答本文を取得できませんでした。';
}
