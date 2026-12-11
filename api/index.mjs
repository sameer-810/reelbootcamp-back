// Vercel entry: every /api/* request is rewritten here by vercel.json.
import { handle } from '../src/app.mjs';

export default {
  fetch(req) {
    const ip = (req.headers.get('x-forwarded-for') ?? '').split(',')[0].trim() || 'unknown';
    return handle(req, { ip });
  },
};
