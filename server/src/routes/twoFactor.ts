// Two-step sign-in routes. The second step of sign-in is public (it carries the challenge from POST auth/login);
// the settings routes need a signed-in member.
import type { FastifyInstance } from 'fastify';
import * as tf from '../services/twoFactor';
import { authed, B, setSessionCookie, ua } from './http';

export async function twoFactorRoutes(app: FastifyInstance) {
  // Per IP; each sign-in challenge also allows only a few wrong codes (services/twoFactor.ts MAX_ATTEMPTS).
  const limited = { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } };

  app.post('/auth/2fa/verify', limited, async (req, reply) => {
    const b = B(req);
    const r = await tf.verifyLogin(b.challenge, b.code, ua(req));
    setSessionCookie(reply, r.token);
    return r.account;
  });
  app.post('/auth/2fa/email', limited, async (req) => tf.resendLoginEmail(B(req).challenge, req.log));

  app.get('/account/2fa', authed((ctx) => tf.status(ctx)));
  app.post('/account/2fa/totp/start', limited, authed((ctx) => tf.startTotp(ctx)));
  app.post('/account/2fa/totp/confirm', limited, authed((ctx, req) => tf.confirmTotp(ctx, B(req).code)));
  app.post('/account/2fa/email/start', limited, authed((ctx) => tf.startEmail(ctx)));
  app.post('/account/2fa/email/confirm', limited, authed((ctx, req) => tf.confirmEmail(ctx, B(req).code)));
  app.post('/account/2fa/backup-codes', limited, authed((ctx, req) => tf.regenerateBackupCodes(ctx, B(req).password)));
  app.post('/account/2fa/disable', limited, authed((ctx, req) => tf.disable(ctx, B(req).password)));
}
