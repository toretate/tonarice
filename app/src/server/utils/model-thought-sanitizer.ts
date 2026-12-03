/**
 * 思考ブロック除去時の判定オプション。
 */
export interface ThoughtSanitizeOptions {
    engine?: string;
    allowOrphanClose?: boolean;
    hasStructuredReasoning?: boolean;
}

const CODE_FENCE_PREFIX = '\uE000TONARICE_FENCE_';
const INLINE_CODE_PREFIX = '\uE000TONARICE_CODE_';
const CODE_SUFFIX = '\uE001';

/** フェンスコードブロックとインラインコードを一時プレースホルダへ退避する。 */
function maskCodeSegments(text: string): { masked: string; restore: (value: string) => string } {
    const replacements = new Map<string, string>();
    let index = 0;

    const withFences = text.replace(/```[\s\S]*?```/g, match => {
        const key = `${CODE_FENCE_PREFIX}${index++}${CODE_SUFFIX}`;
        replacements.set(key, match);
        return key;
    });
    const masked = withFences.replace(/`[^`\r\n]+`/g, match => {
        const key = `${INLINE_CODE_PREFIX}${index++}${CODE_SUFFIX}`;
        replacements.set(key, match);
        return key;
    });

    return {
        masked,
        restore(value: string) {
            return value.replace(/\uE000TONARICE_(?:FENCE|CODE)_\d+\uE001/g, token => replacements.get(token) ?? token);
        }
    };
}

/** 文字列先頭にある思考ブロック（対タグ・先頭未閉鎖タグ）を非貪欲で除去する。 */
function stripLeadingTaggedThoughts(raw: string): { cleaned: string; hadLeadingTag: boolean } {
    let cleaned = raw;
    let hadLeadingTag = false;

    const leadingClosedPattern = /^\s*(?:<\|channel>\s*thought[\s\S]*?<channel\|>|<think(?:\s[^>]*|)>[\s\S]*?<\/think>|<thought(?:\s[^>]*|)>[\s\S]*?<\/thought>)/i;
    while (true) {
        const match = cleaned.match(leadingClosedPattern);
        if (!match) break;
        hadLeadingTag = true;
        cleaned = cleaned.slice(match[0].length);
    }

    const leadingUnclosedPattern = /^\s*(?:<\|channel>\s*thought[\s\S]*$|<think(?:\s[^>]*|)>[\s\S]*$|<thought(?:\s[^>]*|)>[\s\S]*$)/i;
    if (leadingUnclosedPattern.test(cleaned)) {
        hadLeadingTag = true;
        cleaned = '';
    }

    return { cleaned, hadLeadingTag };
}

/** 文中のコード例や引用内の閉じタグを誤って本文削除とみなさないか判定する。 */
function isInlineExampleCloseTag(text: string, index: number, tagLength: number): boolean {
    const before = index > 0 ? text[index - 1]! : '';
    const after = text[index + tagLength] ?? '';
    const prefix = text.slice(0, index);

    if (prefix.includes(CODE_FENCE_PREFIX)) {
        return true;
    }
    if (/[ \t]/.test(before) && (after === '' || /[ \t.,、。!?:;」』"')\]）】]/.test(after))) {
        return true;
    }
    const enclosedPairs: ReadonlyArray<[string, string]> = [
        ['「', '」'],
        ['『', '』'],
        ['"', '"'],
        ["'", "'"],
        ['(', ')'],
        ['（', '）'],
        ['[', ']'],
        ['【', '】']
    ];
    return enclosedPairs.some(([open, close]) => before === open && after === close);
}

/** 先頭にタグがない孤立閉じタグ（チャットテンプレートの事前付与）を安全に除去する。 */
function stripSafeOrphanCloseTag(masked: string): string {
    const channelClose = masked.search(/<channel\|>/i);
    if (channelClose >= 0 && !masked.slice(0, channelClose).includes(CODE_FENCE_PREFIX)) {
        return masked.replace(/^[\s\S]*?<channel\|>/i, '');
    }

    const closeMatch = masked.match(/<\/(?:think|thought)>/i);
    if (closeMatch && closeMatch.index !== undefined) {
        if (!isInlineExampleCloseTag(masked, closeMatch.index, closeMatch[0].length)) {
            return masked.slice(closeMatch.index + closeMatch[0].length);
        }
    }
    return masked;
}

/** プレーンテキストの複数段落思考見出し（Thinking Process:）の後続段落かどうか判定する。 */
function isThinkingProcessParagraph(paragraph: string): boolean {
    const trimmed = paragraph.trim();
    if (!trimmed) return true;
    if (/^\s*(?:\d+[.)]|[-*+•])\s/.test(paragraph)) return true;
    if (/^(?:[ \t]{2,}|\s*>)/.test(paragraph)) return true;
    if (/^\s*(?:\*\*[^*\r\n]+?\*\*|\*[^*\r\n]+?\*:?|#{1,6}\s|[A-Z][A-Za-z0-9 _-]{1,40}:)/.test(trimmed)) return true;
    return /^(?:Let's|First,|Second,|Third,|Next,|Finally,|Wait,|Hmm,|The user|I need to|I should|We need to|Check |Verify |Draft\b)/i.test(trimmed);
}

/** 構造化見出しの直後に続く日本語の内部検討段落かどうか判定する。 */
function isJapaneseMetaThinkingParagraph(paragraph: string): boolean {
    const trimmed = paragraph.trim();
    if (!trimmed) return true;
    return /(?:[をもはが](?:確認する|比較する|検討する|整理する|考える|まとめる)|にしよう|すべきだ|必要がある|と判断する)[。．.]?$/.test(trimmed);
}

/** 先頭の Thinking Process: セクションを複数段落を含めて安全に除去する。 */
function stripLeadingThinkingProcess(text: string): string {
    const headerMatch = text.match(/^\s*Thinking Process:[ \t]*/i);
    if (!headerMatch) return text;

    const rest = text.slice(headerMatch[0].length);
    const { masked, restore } = maskCodeSegments(rest);
    const explicitBoundary = masked.match(/(?:\r?\n---\r?\n|\r?\n(?:Final Answer|Final Response|Answer|Response|Output|最終回答|回答|返答)\s*:\s*)/i);
    if (explicitBoundary && explicitBoundary.index !== undefined) {
        return restore(masked.slice(explicitBoundary.index + explicitBoundary[0].length)).trim();
    }

    const body = rest.replace(/^(?:[ \t]*\r?\n)+/, '');
    if (!body.trim()) return '';

    const paragraphs = body.split(/\r?\n[ \t]*\r?\n/);
    let lastOutlineIndex = -1;
    for (let index = 0; index < paragraphs.length; index++) {
        if (isThinkingProcessParagraph(paragraphs[index]!)) {
            lastOutlineIndex = index;
        }
    }
    // 構造化された思考アウトラインも明示的な区切りも無い場合は、自由文思考の境界を確定できないため露出させない。
    if (lastOutlineIndex < 0) return '';

    let nextIndex = lastOutlineIndex + 1;
    while (nextIndex < paragraphs.length && (
        isThinkingProcessParagraph(paragraphs[nextIndex]!) || isJapaneseMetaThinkingParagraph(paragraphs[nextIndex]!)
    )) {
        nextIndex++;
    }
    return paragraphs.slice(nextIndex).join('\n\n').trim();
}

/**
 * モデルが出力する思考ブロック（<|channel>thought...<channel|>、<think>...</think> 等）を除去する。
 */
export function stripModelThoughtBlocks(raw: string, options?: ThoughtSanitizeOptions): string {
    if (typeof raw !== 'string' || !raw) return '';

    if (options?.hasStructuredReasoning) {
        const { masked, restore } = maskCodeSegments(raw);
        const withoutChannel = masked.replace(/<\|channel>\s*thought[\s\S]*?(?:<channel\|>|$)/gi, '');
        return restore(withoutChannel).trim();
    }

    // 1. 先頭にある対タグおよび先頭開始の未閉鎖思考ブロックを優先して除去する
    const leading = stripLeadingTaggedThoughts(raw);

    // 2. コードブロック・インラインコードを保護しつつ制御トークンおよび文中の対タグを除去する
    const { masked, restore } = maskCodeSegments(leading.cleaned);
    let cleanedMasked = masked
        .replace(/<\|channel>\s*thought[\s\S]*?(?:<channel\|>|$)/gi, '')
        .replace(/<think(?:\s[^>]*|)>[\s\S]*?<\/think>/gi, '')
        .replace(/<thought(?:\s[^>]*|)>[\s\S]*?<\/thought>/gi, '');
    const hadTaggedThought = leading.hadLeadingTag || cleanedMasked !== masked;

    // 3. チャットテンプレートが開始タグを事前付与したローカルモデルのみ、安全な境界で孤立閉じタグを除去する
    const allowOrphanClose = options?.allowOrphanClose !== false
        && options?.engine !== 'gemini'
        && options?.engine !== 'openai';
    if (!hadTaggedThought && allowOrphanClose) {
        cleanedMasked = stripSafeOrphanCloseTag(cleanedMasked);
    }

    let cleaned = restore(cleanedMasked);

    // 4. プレーンテキストの思考見出し（Thinking Process:）を複数段落を含めて除去する
    if (options?.engine !== 'gemini' && options?.engine !== 'openai') {
        cleaned = stripLeadingThinkingProcess(cleaned);
    }

    return cleaned.trim();
}

interface AgentStepLike {
    text?: string;
    content?: ReadonlyArray<{ type?: string; text?: string }>;
    reasoningText?: string;
    reasoning?: ReadonlyArray<unknown>;
}

/** 1ステップ分の構造化コンテンツから推論パートを除外したテキストを取り出す。 */
function extractStepVisibleText(step: AgentStepLike): { text: string; hasStructuredReasoning: boolean } {
    const hasReasoningProp = Boolean(step.reasoningText) || (Array.isArray(step.reasoning) && step.reasoning.length > 0);
    if (Array.isArray(step.content) && step.content.length > 0) {
        const hasReasoningPart = step.content.some(part => part?.type === 'reasoning');
        const textParts = step.content
            .filter(part => part?.type === 'text' && typeof part.text === 'string')
            .map(part => part.text ?? '');
        if (textParts.length > 0 || hasReasoningPart) {
            return {
                text: textParts.join(''),
                hasStructuredReasoning: hasReasoningPart || hasReasoningProp
            };
        }
    }
    return {
        text: step.text ?? '',
        hasStructuredReasoning: hasReasoningProp
    };
}

/**
 * Mastra Agent の応答（単一ステップまたは複数ステップ）から思考ブロックを取り除いた最終テキストを返す。
 */
export function cleanAgentStepsText(
    response: AgentStepLike & { steps?: ReadonlyArray<AgentStepLike> },
    options?: { engine?: string }
): string {
    const steps = response.steps;
    const hasStepOutput = Array.isArray(steps) && steps.some(step =>
        (typeof step.text === 'string' && step.text.length > 0)
        || (Array.isArray(step.content) && step.content.some((part: { type?: string; text?: string }) => part?.type === 'text' && typeof part.text === 'string' && part.text.length > 0))
    );
    if (hasStepOutput && steps) {
        return steps
            .map(step => {
                const { text, hasStructuredReasoning } = extractStepVisibleText(step);
                return stripModelThoughtBlocks(text, { engine: options?.engine, hasStructuredReasoning });
            })
            .filter(Boolean)
            .join('\n');
    }
    const { text, hasStructuredReasoning } = extractStepVisibleText(response);
    return stripModelThoughtBlocks(text, { engine: options?.engine, hasStructuredReasoning });
}
