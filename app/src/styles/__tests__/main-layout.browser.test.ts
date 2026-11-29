import { afterEach, describe, expect, it } from 'vitest';
import '../main.css';

describe('main.css のルートレイアウト検証', () => {
    const appended: HTMLElement[] = [];

    afterEach(() => {
        for (const element of appended.splice(0)) {
            element.remove();
        }
    });

    it('body_兄弟要素が存在しても_nuxtルートが50パーセントへ縮小せず全幅を維持すること', () => {
        const nuxtRoot = document.createElement('div');
        nuxtRoot.id = '__nuxt';
        const appRoot = document.createElement('div');
        appRoot.style.width = '100%';
        appRoot.style.height = '100%';
        nuxtRoot.appendChild(appRoot);

        // 拡張機能やオーバーレイ等が body 直下へ全幅の兄弟要素を挿入した場合を模擬する
        const siblingOverlay = document.createElement('div');
        siblingOverlay.style.width = '100%';
        siblingOverlay.style.height = '1px';

        document.body.append(nuxtRoot, siblingOverlay);
        appended.push(nuxtRoot, siblingOverlay);

        const bodyStyle = getComputedStyle(document.body);
        expect(bodyStyle.display).toBe('block');
        expect(nuxtRoot.getBoundingClientRect().width).toBeCloseTo(window.innerWidth, 1);
        expect(appRoot.getBoundingClientRect().width).toBeCloseTo(window.innerWidth, 1);
    });
});
