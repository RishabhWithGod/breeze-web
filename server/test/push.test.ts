import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { alertTitle, fcmMessage, serviceAccount, storedToken } from '../src/services/push';

describe('phone notification tokens', () => {
  it('keeps Expo tokens as they are and marks Firebase tokens', () => {
    expect(storedToken('ExponentPushToken[abc123]', 'ios')).toBe('ExponentPushToken[abc123]');
    expect(storedToken('dXy3:APA91bH-abcdefghijklmnop_qrstu', 'fcm-android')).toBe('fcm:dXy3:APA91bH-abcdefghijklmnop_qrstu');
    expect(storedToken('dXy3:APA91bH-abcdefghijklmnop_qrstu', 'android')).toBeNull();
    expect(storedToken('short', 'fcm-ios')).toBeNull();
    expect(storedToken('has spaces in it and is long enough', 'fcm-ios')).toBeNull();
  });

  it('builds a Firebase message that opens Crew on Site', () => {
    const m = fcmMessage('tok', { id: 'a1', kind: 'Left site', text: 'Jake left Tower View', jobId: 'j1', memberId: 'm1' });
    expect(m.message.notification).toEqual({ title: alertTitle('Left site'), body: 'Jake left Tower View' });
    expect(m.message.data).toEqual({ url: '/crew', alertId: 'a1', jobId: 'j1' });
    expect(m.message.android.notification.channel_id).toBe('crew');
  });

  it('reads the service account as JSON or base64, and refuses anything else', () => {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const sa = { project_id: 'breeze', client_email: 'push@breeze.iam.gserviceaccount.com', private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString() };
    expect(serviceAccount(JSON.stringify(sa))?.project_id).toBe('breeze');
    expect(serviceAccount(Buffer.from(JSON.stringify(sa)).toString('base64'))?.client_email).toBe(sa.client_email);
    expect(serviceAccount('')).toBeNull();
    expect(serviceAccount('{"project_id":"x"}')).toBeNull();
    expect(serviceAccount('not json')).toBeNull();
  });
});
