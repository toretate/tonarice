<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';

const props = defineProps<{
    outfits: Array<{ id: string; name: string; hasSlotRig: boolean }>;
    activeOutfitId: string;
    actions: Array<{ id: string; label: string }>;
    activeActionId: string;
    isSlotRigActive: boolean;
    disabled?: boolean;
}>();

const emit = defineEmits<{
    'select-outfit': [outfitId: string];
    'select-action': [actionId: string];
}>();

const root = ref<HTMLElement | null>(null);
const openPanel = ref<'outfit' | 'action' | null>(null);
let trigger: HTMLButtonElement | null = null;

const panels = computed(() => [
    {
        id: 'outfit' as const,
        label: '衣装',
        visible: props.outfits.length >= 2,
        activeId: props.activeOutfitId,
        options: props.outfits.map(outfit => ({ id: outfit.id, label: outfit.name, hasSlotRig: outfit.hasSlotRig })),
    },
    {
        id: 'action' as const,
        label: 'アクション',
        visible: props.actions.length >= 1,
        activeId: props.activeActionId,
        options: props.actions.map(action => ({ ...action, hasSlotRig: false })),
    },
]);
const isVisible = computed(() => props.outfits.length >= 2 || props.actions.length >= 2 ||
    (props.isSlotRigActive && props.actions.length >= 1));

function togglePanel(panel: 'outfit' | 'action', event: MouseEvent) {
    if (props.disabled) return;
    openPanel.value = openPanel.value === panel ? null : panel;
    trigger = event.currentTarget as HTMLButtonElement;
}

function closePanel(restoreFocus = false) {
    if (restoreFocus) trigger?.focus();
    openPanel.value = null;
    trigger = null;
}

function select(panel: 'outfit' | 'action', id: string) {
    if (props.disabled) return;
    closePanel(true);
    if (panel === 'outfit') emit('select-outfit', id);
    else emit('select-action', id);
}

function onOutsidePointerDown(event: PointerEvent) {
    if (event.target instanceof Node && !root.value?.contains(event.target)) closePanel();
}

function onKeyDown(event: KeyboardEvent) {
    if (event.key === 'Escape' && openPanel.value) closePanel(true);
}

watch([isVisible, panels, () => props.disabled], ([visible, options, disabled]) => {
    if (!visible || disabled || !options.some(panel => panel.id === openPanel.value && panel.visible)) {
        closePanel();
    }
});

onMounted(() => {
    document.addEventListener('pointerdown', onOutsidePointerDown);
    document.addEventListener('keydown', onKeyDown);
});

onUnmounted(() => {
    document.removeEventListener('pointerdown', onOutsidePointerDown);
    document.removeEventListener('keydown', onKeyDown);
});
</script>

<template>
    <div v-if="isVisible" ref="root" class="mascot-quick-control-bar" @mousedown.stop @click.stop @wheel.stop>
        <template v-for="panel in panels" :key="panel.id">
            <button
                v-if="panel.visible"
                class="quick-trigger"
                type="button"
                :disabled="disabled"
                :aria-expanded="openPanel === panel.id"
                :aria-label="panel.label + ': ' + (panel.options.find(option => option.id === panel.activeId)?.label ?? panel.options[0]?.label ?? '待機')"
                @click="togglePanel(panel.id, $event)"
            >
                <span>{{ panel.options.find(option => option.id === panel.activeId)?.label ?? panel.options[0]?.label ?? '待機' }}</span>
                <i class="pi pi-chevron-up" aria-hidden="true"></i>
            </button>
            <ul v-if="panel.visible && openPanel === panel.id" class="quick-options" :aria-label="panel.label">
                <li v-for="option in panel.options" :key="option.id">
                    <button type="button" :disabled="disabled" :aria-pressed="option.id === panel.activeId" @click="select(panel.id, option.id)">
                        <i v-if="option.id === panel.activeId" class="pi pi-check" aria-hidden="true"></i>
                        <span>{{ option.label }}</span>
                        <small v-if="option.hasSlotRig" class="rig-badge">Rig</small>
                    </button>
                </li>
            </ul>
        </template>
    </div>
</template>

<style scoped>
.mascot-quick-control-bar {
    position: absolute;
    z-index: 30;
    bottom: 14px;
    left: 50%;
    transform: translateX(-50%);
    display: flex;
    gap: 4px;
    width: max-content;
    max-width: min(300px, calc(100% - 16px));
    padding: 4px;
    border: 1px solid #ffffff29;
    border-radius: 999px;
    background: #16191edb;
    color: #f5f6f8;
    backdrop-filter: blur(10px);
    -webkit-app-region: no-drag;
}

button {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
    min-height: 30px;
    padding: 4px 10px;
    border-radius: 8px;
    color: inherit;
    font-size: 12px;
    text-align: left;
}

button:not(:disabled):is(:hover, :focus-visible),
button[aria-pressed="true"] {
    background: #ffffff1a;
}

button:disabled {
    opacity: 0.5;
}

button i {
    flex: none;
    font-size: 10px;
}

.quick-trigger {
    border-radius: 999px;
}

.quick-trigger span {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.quick-options {
    position: absolute;
    left: 50%;
    bottom: calc(100% + 6px);
    transform: translateX(-50%);
    box-sizing: border-box;
    width: max-content;
    min-width: min(160px, calc(100cqw - 16px));
    max-width: min(300px, calc(100cqw - 16px));
    max-height: 240px;
    max-height: min(240px, calc(100cqh - 68px));
    overflow-y: auto;
    overscroll-behavior: contain;
    margin: 0;
    padding: 4px;
    list-style: none;
    border: 1px solid #ffffff29;
    border-radius: 12px;
    background: #1b1e24;
}

.quick-options button {
    width: 100%;
    overflow-wrap: anywhere;
}

.rig-badge {
    flex: none;
    margin-inline-start: auto;
    padding: 1px 5px;
    border-radius: 4px;
    background: #ffffff24;
    font-size: 10px;
}
</style>
