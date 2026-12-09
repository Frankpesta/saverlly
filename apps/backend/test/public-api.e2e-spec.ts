import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { resetDatabase, testPrisma } from './utils/db';
import {
  seedAnnouncement,
  seedCoupon,
  seedDeviceWithToken,
  seedKiosk,
  seedLocation,
  seedMerchant,
} from './utils/fixtures';
import { createTestApp } from './utils/test-app';

describe('Public device-facing API (e2e)', () => {
  let app: INestApplication;

  beforeAll(async () => {
    app = await createTestApp();
  });

  afterAll(async () => {
    await app.close();
    await testPrisma.$disconnect();
  });

  beforeEach(async () => {
    await resetDatabase();
  });

  async function seedDeviceToken() {
    const kiosk = await seedKiosk();
    const location = await seedLocation(kiosk.id);
    return seedDeviceWithToken(location.id);
  }

  it('retries a reporting event exactly once, including concurrent requests, without doubling savings', async () => {
    const { rawToken } = await seedDeviceToken();
    const merchant = await seedMerchant();
    const coupon = await seedCoupon(merchant.id);
    const eventId = crypto.randomUUID();
    const payload = {
      eventId,
      merchantId: merchant.id,
      couponId: coupon.id,
      result: 'purchased',
      discountAmount: 12,
    };
    await Promise.all(
      [1, 2, 3].map(() =>
        request(app.getHttpServer())
          .post('/public/coupon-test-events')
          .set('Authorization', `Bearer ${rawToken}`)
          .send(payload)
          .expect(201),
      ),
    );
    expect(
      await testPrisma.couponTestEvent.count({ where: { id: eventId } }),
    ).toBe(1);
    // The trial and the final pick already counted the code's success; the order adds nothing.
    expect(
      (await testPrisma.coupon.findUniqueOrThrow({ where: { id: coupon.id } }))
        .successCount,
    ).toBe(coupon.successCount);
    const savings = await request(app.getHttpServer())
      .get('/public/devices/me/savings')
      .set('Authorization', `Bearer ${rawToken}`)
      .expect(200);
    expect(savings.body.lifetimeSaved).toBe(12);
  });

  it('requires a discount amount for a placed order', async () => {
    const { rawToken } = await seedDeviceToken();
    const merchant = await seedMerchant();
    await request(app.getHttpServer())
      .post('/public/coupon-test-events')
      .set('Authorization', `Bearer ${rawToken}`)
      .send({ merchantId: merchant.id, result: 'purchased' })
      .expect(400);
  });

  it('counts savings only once the order is placed, not when the code is applied', async () => {
    const { rawToken } = await seedDeviceToken();
    const merchant = await seedMerchant();
    const coupon = await seedCoupon(merchant.id);
    const report = (payload: object) =>
      request(app.getHttpServer())
        .post('/public/coupon-test-events')
        .set('Authorization', `Bearer ${rawToken}`)
        .send({
          ...payload,
          eventId: crypto.randomUUID(),
          merchantId: merchant.id,
          couponId: coupon.id,
        })
        .expect(201);
    const lifetime = async () =>
      (
        await request(app.getHttpServer())
          .get('/public/devices/me/savings')
          .set('Authorization', `Bearer ${rawToken}`)
          .expect(200)
      ).body.lifetimeSaved;

    await report({ result: 'valid', isFinal: false });
    await report({ result: 'applied', isFinal: true, discountAmount: 8 });
    expect(
      (await testPrisma.coupon.findUniqueOrThrow({ where: { id: coupon.id } }))
        .successCount,
    ).toBe(1);
    // Applied, but the shopper has not bought anything yet.
    expect(await lifetime()).toBe(0);

    await report({ result: 'purchased', discountAmount: 8 });
    expect(await lifetime()).toBe(8);
  });

  it('keeps a scraped code offered for another 20 days when a checkout accepts it', async () => {
    const { rawToken } = await seedDeviceToken();
    const merchant = await seedMerchant();
    const day = 86400_000;
    const make = (code: string, source: 'SCRAPE' | 'API' | 'MANUAL', freshUntil: Date | null) =>
      testPrisma.coupon.create({ data: { merchantId: merchant.id, code, source, freshUntil } });
    const scraped = await make('WORKS', 'SCRAPE', new Date(Date.now() + 2 * day));
    const rejected = await make('NOPE', 'API', new Date(Date.now() + 2 * day));
    const manual = await make('HAND', 'MANUAL', null);
    const send = (couponId: string, result: string) =>
      request(app.getHttpServer())
        .post('/public/coupon-test-events')
        .set('Authorization', `Bearer ${rawToken}`)
        .send({ eventId: crypto.randomUUID(), merchantId: merchant.id, couponId, result })
        .expect(201);
    await send(scraped.id, 'valid');
    await send(rejected.id, 'failed');
    await send(manual.id, 'valid');
    const after = async (id: string) =>
      (await testPrisma.coupon.findUniqueOrThrow({ where: { id } })).freshUntil;
    expect((await after(scraped.id))!.getTime()).toBeGreaterThan(Date.now() + 19 * day);
    expect((await after(rejected.id))!.getTime()).toBeLessThan(Date.now() + 3 * day);
    expect(await after(manual.id)).toBeNull();
  });

  it('does not replay another device’s event or change a previously stored event', async () => {
    const first = await seedDeviceToken();
    const second = await seedDeviceToken();
    const merchant = await seedMerchant();
    const payload = {
      eventId: crypto.randomUUID(),
      merchantId: merchant.id,
      result: 'suppressed_stepdown',
    };
    await request(app.getHttpServer())
      .post('/public/coupon-test-events')
      .set('Authorization', `Bearer ${first.rawToken}`)
      .send(payload)
      .expect(201);
    await request(app.getHttpServer())
      .post('/public/coupon-test-events')
      .set('Authorization', `Bearer ${second.rawToken}`)
      .send(payload)
      .expect(400);
    await request(app.getHttpServer())
      .post('/public/coupon-test-events')
      .set('Authorization', `Bearer ${first.rawToken}`)
      .send({ ...payload, result: 'failed' })
      .expect(400);
  });

  it('excludes expired coupons from a merchant lookup', async () => {
    const { rawToken } = await seedDeviceToken();
    const merchant = await seedMerchant({ domain: 'expiry.test' });
    const expired = await seedCoupon(merchant.id, { code: 'EXPIRED' });
    await testPrisma.coupon.update({
      where: { id: expired.id },
      data: { expiresAt: new Date('2020-01-01') },
    });
    await seedCoupon(merchant.id, { code: 'CURRENT' });
    const res = await request(app.getHttpServer())
      .get('/public/merchants/by-domain/expiry.test')
      .set('Authorization', `Bearer ${rawToken}`)
      .expect(200);
    expect(res.body.coupons.map((c) => c.code)).toEqual(['CURRENT']);
  });

  it('returns kioskStatus ACTIVE and deviceActive true for a valid device token', async () => {
    const { rawToken } = await seedDeviceToken();

    const res = await request(app.getHttpServer())
      .get('/public/devices/me/status')
      .set('Authorization', `Bearer ${rawToken}`)
      .expect(200);

    expect(res.body).toEqual({ kioskStatus: 'ACTIVE', deviceActive: true });
  });

  it('401s a status check with no device token', async () => {
    await request(app.getHttpServer())
      .get('/public/devices/me/status')
      .expect(401);
  });

  it('401s a merchant lookup with no device token', async () => {
    await request(app.getHttpServer())
      .get('/public/merchants/by-domain/example.test')
      .expect(401);
  });

  it('401s a merchant lookup with a bogus device token', async () => {
    await request(app.getHttpServer())
      .get('/public/merchants/by-domain/example.test')
      .set('Authorization', 'Bearer nonsense')
      .expect(401);
  });

  it('returns an active merchant with only its active coupons, given a valid device token', async () => {
    const { rawToken } = await seedDeviceToken();
    const merchant = await seedMerchant({
      domain: 'lookup.test',
      checkoutRecipe: { couponFieldSelector: '#promo' },
    });
    await seedCoupon(merchant.id, { code: 'ACTIVE1', active: true });
    await seedCoupon(merchant.id, { code: 'INACTIVE1', active: false });

    const res = await request(app.getHttpServer())
      .get('/public/merchants/by-domain/lookup.test')
      .set('Authorization', `Bearer ${rawToken}`)
      .expect(200);

    expect(res.body.domain).toBe('lookup.test');
    expect(res.body.checkoutRecipe).toEqual({ couponFieldSelector: '#promo' });
    expect(res.body.coupons).toHaveLength(1);
    expect(res.body.coupons[0].code).toBe('ACTIVE1');
  });

  it('ranks codes by smoothed success, then by how many coupon sites list them', async () => {
    const { rawToken } = await seedDeviceToken();
    const merchant = await seedMerchant({ domain: 'ranked.test' });
    const seed = async (
      code: string,
      successCount: number,
      failCount: number,
      sites: ('SIMPLYCODES' | 'COUPONFOLLOW')[] = [],
      seenDaysAgo = 1,
    ) => {
      const coupon = await testPrisma.coupon.update({
        where: { id: (await seedCoupon(merchant.id, { code })).id },
        data: { successCount, failCount },
      });
      const seen = new Date(Date.now() - seenDaysAgo * 86_400_000);
      for (const strategy of sites)
        await testPrisma.couponSighting.create({
          data: { couponId: coupon.id, strategy, lastSeenAt: seen },
        });
    };
    // Worked once, failed ten times: the old order put it first.
    await seed('MOSTLYFAILS', 1, 10);
    await seed('NEWONESITE', 0, 0, ['COUPONFOLLOW']);
    await seed('NEWTWOSITES', 0, 0, ['SIMPLYCODES', 'COUPONFOLLOW']);
    // Two sightings, but both older than the 20-day freshness window: they don't count.
    await seed('NEWSTALESITES', 0, 0, ['SIMPLYCODES', 'COUPONFOLLOW'], 30);
    await seed('PROVEN', 4, 0);

    const res = await request(app.getHttpServer())
      .get('/public/merchants/by-domain/ranked.test')
      .set('Authorization', `Bearer ${rawToken}`)
      .expect(200);

    expect(res.body.coupons.map((c: { code: string }) => c.code)).toEqual([
      'PROVEN',
      'NEWTWOSITES',
      'NEWONESITE',
      'NEWSTALESITES',
      'MOSTLYFAILS',
    ]);
    // The response shape the extension reads is unchanged.
    expect(Object.keys(res.body.coupons[0]).sort()).toEqual(
      Object.keys(res.body.coupons[4]).sort(),
    );
    expect(res.body.coupons[0]).not.toHaveProperty('sightings');
    expect(res.body.coupons[0]).not.toHaveProperty('_count');
  });

  it('404s for an inactive merchant', async () => {
    const { rawToken } = await seedDeviceToken();
    await seedMerchant({ domain: 'inactive.test', active: false });

    await request(app.getHttpServer())
      .get('/public/merchants/by-domain/inactive.test')
      .set('Authorization', `Bearer ${rawToken}`)
      .expect(404);
  });

  it('404s for a domain with no merchant at all', async () => {
    const { rawToken } = await seedDeviceToken();

    await request(app.getHttpServer())
      .get('/public/merchants/by-domain/never-registered.test')
      .set('Authorization', `Bearer ${rawToken}`)
      .expect(404);
  });

  it('records a coupon-test-event and increments successCount on "applied"', async () => {
    const { rawToken } = await seedDeviceToken();
    const merchant = await seedMerchant();
    const coupon = await seedCoupon(merchant.id);

    await request(app.getHttpServer())
      .post('/public/coupon-test-events')
      .set('Authorization', `Bearer ${rawToken}`)
      .send({
        merchantId: merchant.id,
        couponId: coupon.id,
        result: 'applied',
        discountAmount: 5,
      })
      .expect(201);

    const updated = await testPrisma.coupon.findUniqueOrThrow({
      where: { id: coupon.id },
    });
    expect(updated.successCount).toBe(1);
    expect(updated.failCount).toBe(0);
    expect(updated.lastTestedAt).not.toBeNull();
  });

  it('records a suppressed_stepdown event with no couponId, without touching any coupon counters', async () => {
    const { rawToken } = await seedDeviceToken();
    const merchant = await seedMerchant();

    const res = await request(app.getHttpServer())
      .post('/public/coupon-test-events')
      .set('Authorization', `Bearer ${rawToken}`)
      .send({ merchantId: merchant.id, result: 'suppressed_stepdown' })
      .expect(201);

    expect(res.body.couponId).toBeNull();
  });

  it('persists discountAmount on an "applied" event', async () => {
    const { rawToken } = await seedDeviceToken();
    const merchant = await seedMerchant();
    const coupon = await seedCoupon(merchant.id);

    const res = await request(app.getHttpServer())
      .post('/public/coupon-test-events')
      .set('Authorization', `Bearer ${rawToken}`)
      .send({
        merchantId: merchant.id,
        couponId: coupon.id,
        result: 'applied',
        discountAmount: 16,
      })
      .expect(201);

    expect(res.body.discountAmount).toBe(16);
  });

  it('ignores a discountAmount sent alongside a non-"applied" result', async () => {
    const { rawToken } = await seedDeviceToken();
    const merchant = await seedMerchant();
    const coupon = await seedCoupon(merchant.id);

    const res = await request(app.getHttpServer())
      .post('/public/coupon-test-events')
      .set('Authorization', `Bearer ${rawToken}`)
      .send({
        merchantId: merchant.id,
        couponId: coupon.id,
        result: 'failed',
        discountAmount: 16,
      })
      .expect(201);

    expect(res.body.discountAmount).toBeNull();
  });

  it('does not add savings for a successful retry that reports zero incremental saving', async () => {
    const { rawToken } = await seedDeviceToken();
    const merchant = await seedMerchant();
    const coupon = await seedCoupon(merchant.id);
    for (const discountAmount of [14, 0, 0]) {
      await request(app.getHttpServer())
        .post('/public/coupon-test-events')
        .set('Authorization', `Bearer ${rawToken}`)
        .send({
          merchantId: merchant.id,
          couponId: coupon.id,
          result: 'purchased',
          discountAmount,
        })
        .expect(201);
    }
    const savings = await request(app.getHttpServer())
      .get('/public/devices/me/savings')
      .set('Authorization', `Bearer ${rawToken}`)
      .expect(200);
    expect(savings.body.lifetimeSaved).toBe(14);
  });

  it('returns 0 lifetime savings for a device with no placed orders', async () => {
    const { rawToken } = await seedDeviceToken();

    const res = await request(app.getHttpServer())
      .get('/public/devices/me/savings')
      .set('Authorization', `Bearer ${rawToken}`)
      .expect(200);

    expect(res.body).toEqual({ lifetimeSaved: 0 });
  });

  it('401s a lifetime savings check with no device token', async () => {
    await request(app.getHttpServer())
      .get('/public/devices/me/savings')
      .expect(401);
  });

  it('sums discountAmount across placed orders, ignoring applied-only codes, failed events and other devices', async () => {
    const { rawToken } = await seedDeviceToken();
    const { rawToken: otherDeviceToken } = await seedDeviceToken();
    const merchant = await seedMerchant();
    const coupon = await seedCoupon(merchant.id);

    const record = (token: string, result: string, discountAmount?: number) =>
      request(app.getHttpServer())
        .post('/public/coupon-test-events')
        .set('Authorization', `Bearer ${token}`)
        .send({
          merchantId: merchant.id,
          couponId: coupon.id,
          result,
          discountAmount,
        })
        .expect(201);

    await record(rawToken, 'purchased', 10);
    await record(rawToken, 'purchased', 6.5);
    await record(rawToken, 'applied', 40); // applied but never bought
    await record(rawToken, 'failed');
    await record(otherDeviceToken, 'purchased', 100); // must not count toward the first device's total

    const res = await request(app.getHttpServer())
      .get('/public/devices/me/savings')
      .set('Authorization', `Bearer ${rawToken}`)
      .expect(200);

    expect(res.body).toEqual({ lifetimeSaved: 16.5 });
  });

  it('sums 0.10 + 0.20 to an exact 0.30, avoiding floating-point drift', async () => {
    const { rawToken } = await seedDeviceToken();
    const merchant = await seedMerchant();
    const coupon = await seedCoupon(merchant.id);

    const record = (discountAmount: number) =>
      request(app.getHttpServer())
        .post('/public/coupon-test-events')
        .set('Authorization', `Bearer ${rawToken}`)
        .send({
          merchantId: merchant.id,
          couponId: coupon.id,
          result: 'purchased',
          discountAmount,
        })
        .expect(201);

    await record(0.1);
    await record(0.2);

    const res = await request(app.getHttpServer())
      .get('/public/devices/me/savings')
      .set('Authorization', `Bearer ${rawToken}`)
      .expect(200);

    expect(res.body).toEqual({ lifetimeSaved: 0.3 });
  });

  it("returns announcements scoped to all locations or this device's own location, within the active time window", async () => {
    const kiosk = await seedKiosk();
    const location = await seedLocation(kiosk.id);
    const otherLocation = await seedLocation(kiosk.id);
    const { device, rawToken } = await seedDeviceWithToken(location.id);

    const allLocations = await seedAnnouncement(kiosk.id, { title: 'All' });
    const thisLocationOnly = await seedAnnouncement(kiosk.id, {
      title: 'Mine',
      locationIds: [device.locationId],
    });
    await seedAnnouncement(kiosk.id, {
      title: 'Other',
      locationIds: [otherLocation.id],
    });
    await seedAnnouncement(kiosk.id, {
      title: 'Not started yet',
      startAt: new Date(Date.now() + 60_000),
      endAt: new Date(Date.now() + 120_000),
    });
    await seedAnnouncement(kiosk.id, {
      title: 'Already ended',
      startAt: new Date(Date.now() - 120_000),
      endAt: new Date(Date.now() - 60_000),
    });

    const res = await request(app.getHttpServer())
      .get('/public/announcements/active')
      .set('Authorization', `Bearer ${rawToken}`)
      .expect(200);

    const titles = res.body.map((a: { title: string }) => a.title).sort();
    expect(titles).toEqual([allLocations.title, thisLocationOnly.title].sort());
  });

  it("never returns another kiosk's announcements to a device", async () => {
    const kiosk = await seedKiosk();
    const otherKiosk = await seedKiosk();
    const location = await seedLocation(kiosk.id);
    const { rawToken } = await seedDeviceWithToken(location.id);
    await seedAnnouncement(otherKiosk.id, { title: 'Not mine' });

    const res = await request(app.getHttpServer())
      .get('/public/announcements/active')
      .set('Authorization', `Bearer ${rawToken}`)
      .expect(200);

    expect(res.body).toHaveLength(0);
  });

  it('returns a platform-wide broadcast to a device regardless of its kiosk', async () => {
    const kiosk = await seedKiosk();
    const location = await seedLocation(kiosk.id);
    const { rawToken } = await seedDeviceWithToken(location.id);
    const broadcast = await seedAnnouncement(null, { title: 'Broadcast' });

    const res = await request(app.getHttpServer())
      .get('/public/announcements/active')
      .set('Authorization', `Bearer ${rawToken}`)
      .expect(200);

    const titles = res.body.map((a: { title: string }) => a.title);
    expect(titles).toEqual([broadcast.title]);
  });

  it('401s an active-announcements check with no device token', async () => {
    await request(app.getHttpServer())
      .get('/public/announcements/active')
      .expect(401);
  });

  it('400s an "applied" coupon-test-event with no discountAmount', async () => {
    const { rawToken } = await seedDeviceToken();
    const merchant = await seedMerchant();
    const coupon = await seedCoupon(merchant.id);

    await request(app.getHttpServer())
      .post('/public/coupon-test-events')
      .set('Authorization', `Bearer ${rawToken}`)
      .send({ merchantId: merchant.id, couponId: coupon.id, result: 'applied' })
      .expect(400);
  });

  it('mints a sub-ID and logs an AttributionAttempt for the calling device', async () => {
    const { device, rawToken } = await seedDeviceToken();
    const merchant = await seedMerchant();

    const res = await request(app.getHttpServer())
      .post('/public/attribution-attempts')
      .set('Authorization', `Bearer ${rawToken}`)
      .send({ merchantId: merchant.id })
      .expect(201);

    expect(typeof res.body.subId).toBe('string');
    expect(res.body.subId.length).toBeGreaterThan(0);

    const attempt = await testPrisma.attributionAttempt.findUniqueOrThrow({
      where: { subId: res.body.subId },
    });
    expect(attempt.deviceId).toBe(device.id);
    expect(attempt.merchantId).toBe(merchant.id);
  });

  it('mints a distinct sub-ID on every attempt, even for the same device+merchant', async () => {
    const { rawToken } = await seedDeviceToken();
    const merchant = await seedMerchant();

    const mint = () =>
      request(app.getHttpServer())
        .post('/public/attribution-attempts')
        .set('Authorization', `Bearer ${rawToken}`)
        .send({ merchantId: merchant.id })
        .expect(201);

    const first = await mint();
    const second = await mint();

    expect(first.body.subId).not.toBe(second.body.subId);
  });

  it('400s minting an attribution attempt for a merchantId that does not exist', async () => {
    const { rawToken } = await seedDeviceToken();

    await request(app.getHttpServer())
      .post('/public/attribution-attempts')
      .set('Authorization', `Bearer ${rawToken}`)
      .send({ merchantId: '00000000-0000-0000-0000-000000000000' })
      .expect(400);
  });

  it('401s minting an attribution attempt with no device token', async () => {
    await request(app.getHttpServer())
      .post('/public/attribution-attempts')
      .send({ merchantId: '00000000-0000-0000-0000-000000000000' })
      .expect(401);
  });
});
