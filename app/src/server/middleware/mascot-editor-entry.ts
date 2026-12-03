import { defineEventHandler, sendRedirect } from 'h3';

export default defineEventHandler(event => {
    if (
        process.env.TONARICE_MASCOT_EDITOR === '1' &&
        (event.method === 'GET' || event.method === 'HEAD') &&
        event.path.split('?')[0] === '/'
    ) {
        return sendRedirect(event, '/mascot-editor/', 302);
    }
});