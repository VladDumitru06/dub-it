// Every /api/* request of the site lands here (Cloudflare Pages Function). The game logic is in lib/.
import { handle } from '../../lib/api.js';

export const onRequest = (context) => handle(context.request, context.env, context);
