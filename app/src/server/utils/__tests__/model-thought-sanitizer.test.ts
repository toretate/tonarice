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
});
