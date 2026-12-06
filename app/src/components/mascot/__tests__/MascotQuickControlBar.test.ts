// @vitest-environment happy-dom
import { enableAutoUnmount, mount } from '@vue/test-utils';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { nextTick } from 'vue';
import MascotQuickControlBar from '../MascotQuickControlBar.vue';

enableAutoUnmount(afterEach);

const props = {
    outfits: [
        { id: 'plain', name: '普段着', hasSlotRig: false },
        { id: 'rig', name: '特別衣装', hasSlotRig: true },
    ],
    activeOutfitId: 'plain',
    actions: [{ id: 'idle', label: '待機' }, { id: 'cheer', label: '応援' }],
    activeActionId: 'idle',
    isSlotRigActive: false,
};

describe('MascotQuickControlBar', () => {
    it('MascotQuickControlBar_衣装とアクションが不足している場合は非表示となること', async () => {
        const wrapper = mount(MascotQuickControlBar, {
            props: { ...props, outfits: props.outfits.slice(0, 1), actions: props.actions.slice(0, 1) },
        });
        expect(wrapper.find('.mascot-quick-control-bar').exists()).toBe(false);
        await wrapper.setProps({ isSlotRigActive: true });
        expect(wrapper.findAll('.quick-trigger')).toHaveLength(1);
    });

    it('MascotQuickControlBar_衣装ポップオーバーから衣装を選択するとselectOutfitが発火しRigバッジが表示されること', async () => {
        const wrapper = mount(MascotQuickControlBar, { props });
        await wrapper.get('[aria-label="衣装: 普段着"]').trigger('click');
        expect(wrapper.get('.quick-options [aria-pressed="true"]').text()).toBe('普段着');
        expect(wrapper.get('.rig-badge').text()).toBe('Rig');
        await wrapper.get('.quick-options [aria-pressed="false"]').trigger('click');
        expect(wrapper.emitted('select-outfit')).toEqual([['rig']]);
        expect(wrapper.find('.quick-options').exists()).toBe(false);
    });

    it('MascotQuickControlBar_アクションポップオーバーからアクションを選択するとselectActionが発火すること', async () => {
        const wrapper = mount(MascotQuickControlBar, { props });
        await wrapper.get('[aria-label="衣装: 普段着"]').trigger('click');
        await wrapper.get('[aria-label="アクション: 待機"]').trigger('click');
        expect(wrapper.find('[aria-label="衣装"]').exists()).toBe(false);
        await wrapper.get('.quick-options [aria-pressed="false"]').trigger('click');
        expect(wrapper.emitted('select-action')).toEqual([['cheer']]);
        expect(wrapper.find('.quick-options').exists()).toBe(false);
    });

    it('MascotQuickControlBar_Escapeキーと外側クリックでポップオーバーが閉じること', async () => {
        const wrapper = mount(MascotQuickControlBar, { props });
        const button = wrapper.get('.quick-trigger');
        await button.trigger('click');
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
        await nextTick();
        expect(wrapper.find('.quick-options').exists()).toBe(false);
        await button.trigger('click');
        document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
        await nextTick();
        expect(wrapper.find('.quick-options').exists()).toBe(false);
    });

    it('MascotQuickControlBar_親要素へのmousedownやwheelやclickイベント伝播を停止すること', async () => {
        const parent = document.createElement('div');
        const listener = vi.fn();
        const events = ['mousedown', 'wheel', 'click'];
        events.forEach(event => parent.addEventListener(event, listener));
        const wrapper = mount(MascotQuickControlBar, { props, attachTo: parent });
        for (const event of events) {
            await wrapper.get('.quick-trigger').trigger(event);
        }
        expect(listener).not.toHaveBeenCalled();
        await wrapper.setProps({ disabled: true });
        expect(wrapper.find('.quick-options').exists()).toBe(false);
        expect(wrapper.get<HTMLButtonElement>('.quick-trigger').element.disabled).toBe(true);
        await wrapper.get('.quick-trigger').trigger('click');
        expect(wrapper.find('.quick-options').exists()).toBe(false);
    });
});
