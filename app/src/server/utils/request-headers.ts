import { getRequestHeaders, type H3Event } from 'h3';

/**
 * ボディストリームへ触れずに H3Event から Web Fetch API の Headers オブジェクトを生成する。
 * toWebRequest(event) は内部で getRequestWebStream(event) を呼び出して POST ボディをロック・消費するため、
 * 後続の readBody(event) を壊さないようヘッダー読み取り専用としてこのヘルパーを使用する。
 */
export function createRequestHeaders(event: H3Event): Headers {
    const headers = new Headers();
    const rawHeaders = getRequestHeaders(event);

    for (const [key, value] of Object.entries(rawHeaders)) {
        if (value === undefined) continue;
        if (Array.isArray(value)) {
            const joined = value.filter(Boolean).join(', ');
            if (joined) {
                headers.set(key, joined);
            }
            continue;
        }
        headers.set(key, String(value));
    }

    return headers;
}
