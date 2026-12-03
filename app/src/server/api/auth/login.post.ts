import { defineEventHandler, getHeader, readBody } from 'h3';
import { beginGoogleLogin, parseLoginState } from '../../utils/better-auth-login';

export default defineEventHandler(async event => {
    const body = await readBody(event);
    return beginGoogleLogin({
        state: parseLoginState(body?.state),
        requestOrigin: getHeader(event, 'origin'),
        confirmationCode: body?.confirmationCode
    });
});
