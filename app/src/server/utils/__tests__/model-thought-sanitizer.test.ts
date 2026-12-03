import { describe, expect, it } from 'vitest';
import { cleanAgentStepsText, stripModelThoughtBlocks } from '../model-thought-sanitizer';

describe('model-thought-sanitizerのテスト', () => {
    it('stripModelThoughtBlocks_単一および複数のchannel思考ブロックを除去すること', () => {
        const single = '<|channel>thought\nまずはユーザーの意図を考えよう。\n<channel|>こんにちは！ [happy]';
        expect(stripModelThoughtBlocks(single)).toBe('こんにちは！ [happy]');

        const multi = '<|channel>thought\n1つ目の思考\n<channel|>前半の発話です。\n<|channel>thought\n2つ目の思考\n<channel|>後半の発話です。';
        expect(stripModelThoughtBlocks(multi)).toBe('前半の発話です。\n後半の発話です。');
    });

    it('stripModelThoughtBlocks_孤立した閉じタグをテンプレート事前付与として除去すること', () => {
        const channelOrphan = 'テンプレートで開始タグが付いた思考本文。\n<channel|>お待たせしました！';
        expect(stripModelThoughtBlocks(channelOrphan)).toBe('お待たせしました！');

        const thinkOrphan = '内部の思考</think>返答本文';
        expect(stripModelThoughtBlocks(thinkOrphan)).toBe('返答本文');

        const thoughtOrphan = '内部の思考</thought>返答本文';
        expect(stripModelThoughtBlocks(thoughtOrphan)).toBe('返答本文');
    });

    it('stripModelThoughtBlocks_未閉鎖の思考タグや空チャネルや他形式の思考を除去すること', () => {
        expect(stripModelThoughtBlocks('<|channel>thought\n途中で長さ制限に達した思考')).toBe('');
        expect(stripModelThoughtBlocks('<|channel>thought\n<channel|>[{"kind":"user"}]')).toBe('[{"kind":"user"}]');
        expect(stripModelThoughtBlocks('<think>\n深い推論\n</think>\n結論です。')).toBe('結論です。');
        expect(stripModelThoughtBlocks('<thought>考え中</thought>了解です。')).toBe('了解です。');
        expect(stripModelThoughtBlocks('Thinking Process: 1. まず確認する\n\n最終回答です。')).toBe('最終回答です。');
    });

    it('cleanAgentStepsText_複数ステップの思考ブロックをステップごとに除去して結合すること', () => {
        const cleaned = cleanAgentStepsText({
            text: '未使用の連結テキスト',
            steps: [
                { text: '事前付与の思考\n<channel|>途中の案内です。' },
                { text: '<|channel>thought\n<channel|>' },
                { text: '<|channel>thought\n結果をまとめる\n<channel|>完了しました！ [happy]' }
            ]
        });
        expect(cleaned).toBe('途中の案内です。\n完了しました！ [happy]');

        expect(cleanAgentStepsText({
            text: '<|channel>thought\n思考のみ\n<channel|>本文のみ',
            steps: [{ text: undefined }]
        })).toBe('本文のみ');
    });

    it('stripModelThoughtBlocks_コード例や説明文中のタグで直前本文を消さず構造化推論を優先すること', () => {
        const inlineExample = 'XMLの終了タグには </think> を使います。';
        expect(stripModelThoughtBlocks(inlineExample)).toBe(inlineExample);

        const backtickExample = '開始タグと対になる `<\/think>` を書いてください。';
        expect(stripModelThoughtBlocks(backtickExample)).toBe(backtickExample);

        const fencedExample = '次の手順で書きます:\n```xml\n<think>例</think>\n```\n以上です。';
        expect(stripModelThoughtBlocks(fencedExample)).toBe(fencedExample);

        expect(stripModelThoughtBlocks('この説明</think>は残るべき', { engine: 'openai' })).toBe('この説明</think>は残るべき');
        expect(stripModelThoughtBlocks('この説明</think>は残るべき', { engine: 'gemini' })).toBe('この説明</think>は残るべき');

        expect(cleanAgentStepsText({
            steps: [{
                content: [
                    { type: 'reasoning', text: '非表示にすべき推論' },
                    { type: 'text', text: 'テンプレート例では </think> を使います。' }
                ]
            }]
        })).toBe('テンプレート例では </think> を使います。');
    });

    it('stripModelThoughtBlocks_空行を挟む複数段落のThinkingProcessを除去し応答段落だけ残すこと', () => {
        const multiParagraph = [
            'Thinking Process:',
            '',
            '1. まず質問の意図を整理する。',
            '',
            '2. 挨拶を含めて自然に答える。',
            '',
            '**Draft:** こんにちは！',
            '',
            'こんにちは！今日はいい天気だね。',
            '',
            '何かお手伝いできることはある？'
        ].join('\n');

        expect(stripModelThoughtBlocks(multiParagraph)).toBe(
            'こんにちは！今日はいい天気だね。\n\n何かお手伝いできることはある？'
        );

        const truncatedThinking = [
            'Thinking Process:',
            '',
            '1. まず意図を確認する。',
            '',
            '2. 条件を順番に確認する。'
        ].join('\n');

        expect(stripModelThoughtBlocks(truncatedThinking)).toBe('');
    });

    it('stripModelThoughtBlocks_文中の対タグと自由文のみのThinkingProcessを適切に処理すること', () => {
        expect(stripModelThoughtBlocks('前置き<think>内部思考</think>回答', { engine: 'openai' })).toBe('前置き回答');
        expect(stripModelThoughtBlocks('前置き<think>内部思考</think>回答', { engine: 'gemini' })).toBe('前置き回答');
        expect(stripModelThoughtBlocks('前置き<think>内部思考</think>回答', { engine: 'lmstudio' })).toBe('前置き回答');

        const freeformOnly = [
            'Thinking Process:',
            '',
            '前提を確認する。',
            '',
            'この条件も比較する。'
        ].join('\n');
        expect(stripModelThoughtBlocks(freeformOnly, { engine: 'lmstudio' })).toBe('');

        const outlineWithTrailingThought = [
            'Thinking Process:',
            '',
            '1. 質問の条件を整理する。',
            '',
            'この条件も比較する。',
            '',
            'こんにちは！順番に見ていくね。'
        ].join('\n');
        expect(stripModelThoughtBlocks(outlineWithTrailingThought, { engine: 'lmstudio' }))
            .toBe('こんにちは！順番に見ていくね。');

        const explicitDelimiter = [
            'Thinking Process:',
            '',
            '条件を比較して方針を決める。',
            '',
            '---',
            '',
            '結論はこちらです。'
        ].join('\n');
        expect(stripModelThoughtBlocks(explicitDelimiter, { engine: 'lmstudio' })).toBe('結論はこちらです。');
    });
});
