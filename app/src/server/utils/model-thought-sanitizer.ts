/**
 * モデルが出力する思考ブロック（<|channel>thought...<channel|>、<think>...</think> 等）を除去する。
 */
export function stripModelThoughtBlocks(raw: string): string {
    if (typeof raw !== 'string' || !raw) return '';

    // 1. 対になった思考ブロックを除去（複数ブロックがある場合も通常発話を失わないよう非貪欲で除去する）
    let cleaned = raw
        .replace(/<\|channel>\s*thought[\s\S]*?<channel\|>/gi, '')
        .replace(/<think(?:\s[^>]*|)>[\s\S]*?<\/think>/gi, '')
        .replace(/<thought(?:\s[^>]*|)>[\s\S]*?<\/thought>/gi, '');

    // 2. チャットテンプレートが開始タグを事前付与したため閉じタグだけが出力に含まれた場合を除去する
    if (/<channel\|>/i.test(cleaned)) {
        cleaned = cleaned.replace(/^[\s\S]*<channel\|>/i, '');
    }
    if (/<\/think>/i.test(cleaned)) {
        cleaned = cleaned.replace(/^[\s\S]*<\/think>/i, '');
    }
    if (/<\/thought>/i.test(cleaned)) {
        cleaned = cleaned.replace(/^[\s\S]*<\/thought>/i, '');
    }

    // 3. 出力長上限（finishReason: 'length'）等で未閉鎖のまま打ち切られた開始タグ以降を除去する
    cleaned = cleaned
        .replace(/<\|channel>\s*thought[\s\S]*/gi, '')
        .replace(/<think(?:\s[^>]*|)>[\s\S]*/gi, '')
        .replace(/<thought(?:\s[^>]*|)>[\s\S]*/gi, '');

    // 4. プレーンテキストの思考見出し（Thinking Process:）を除去する
    cleaned = cleaned
        .replace(/^Thinking Process:[\s\S]*?(?=\n\n\S|$)/i, '')
        .replace(/\nThinking Process:[\s\S]*?(?=\n\n\S|$)/g, '');

    return cleaned.trim();
}

/**
 * Mastra Agent の応答（単一ステップまたは複数ステップ）から思考ブロックを取り除いた最終テキストを返す。
 */
export function cleanAgentStepsText(response: {
    text?: string;
    steps?: ReadonlyArray<{ text?: string }>;
}): string {
    const steps = response.steps;
    const hasStepText = Array.isArray(steps) && steps.some(step => typeof step.text === 'string' && step.text.length > 0);
    if (hasStepText && steps) {
        return steps
            .map(step => stripModelThoughtBlocks(step.text ?? ''))
            .filter(Boolean)
            .join('\n');
    }
    return stripModelThoughtBlocks(response.text ?? '');
}
