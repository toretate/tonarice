import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = fileURLToPath(new URL('.', import.meta.url));
const pkgRoot = path.resolve(__dirname, '../packages/expression-alignment');

// https://nuxt.com/docs/api/configuration/nuxt-config
export default defineNuxtConfig({
    compatibilityDate: '2024-11-01',
    app: {
        head: {
            htmlAttrs: {
                lang: 'ja',
                translate: 'no',
            },
            title: 'tonarice',
            meta: [
                { name: 'viewport', content: 'width=device-width, initial-scale=1, viewport-fit=cover' },
                { name: 'google', content: 'notranslate' },
                { name: 'theme-color', content: '#171923' },
                { name: 'apple-mobile-web-app-capable', content: 'yes' },
                { name: 'apple-mobile-web-app-status-bar-style', content: 'black-translucent' },
                { name: 'apple-mobile-web-app-title', content: 'tonarice' },
            ],
            link: [
                { rel: 'manifest', href: '/manifest.webmanifest' },
                { rel: 'icon', href: '/icons/tonarice.svg', type: 'image/svg+xml' },
            ],
        },
    },
    devtools: { enabled: true },
    experimental: {
        appManifest: false,
    },
    ssr: false, // Electron クライアントで動かすために SSR はオフにする
    dir: { public: 'src/public' },
    serverDir: 'src/server',
    srcDir: 'src/', // 既存の src/ ディレクトリを Nuxt のルートにする
    devServer: {
        port: 3000,
        host: 'localhost'
    },
    css: [
        '@/styles/main.css'
    ],

    modules: [
        '@nuxtjs/tailwindcss',
        '@pinia/nuxt'
    ],

    // TailwindCSS の設定
    tailwindcss: {
        exposeConfig: true,
        viewer: true
    },

    postcss: {
        plugins: {
            // Nuxt 4 の ESM 解決では Tailwind 3 のディレクトリ指定にファイル名が必要。
            'tailwindcss/nesting': false,
            'tailwindcss/nesting/index.js': {},
        },
    },

    // ビルド設定とエイリアス
    alias: {
        '@': fileURLToPath(new URL('./src', import.meta.url)),
        '@prompt': fileURLToPath(new URL('./src/skills/tool-use/prompts', import.meta.url)),
        '@tonarice/expression-alignment/adapters/opencv-browser':
            path.resolve(pkgRoot, 'adapters/opencv-browser.ts'),
        '@tonarice/expression-alignment': path.resolve(pkgRoot, 'src/index.ts'),
        '@techstark/opencv-js': path.resolve(pkgRoot, 'node_modules/@techstark/opencv-js'),
    },

    // Nitro サーバー（バックエンド）の設定
    nitro: {
        publicAssets: [{
            dir: path.resolve(__dirname, '../mascot-editor/public'),
            baseURL: '/mascot-editor',
            maxAge: 0,
            fallthrough: false
        }],
        // バックエンド API や WebSocket サーバーを Nitro 上で動作させる
        experimental: {
            websocket: true
        }
    },

    vite: {
        server: {
            ws: {
                protocol: 'ws',
            },
            fs: {
                // ワークスペース全体を dev server から参照できるように許可
                allow: [
                    path.resolve(__dirname, '..'),
                ]
            }
        }
    }
});
