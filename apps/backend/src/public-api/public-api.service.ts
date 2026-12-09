import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { CouponSource, Prisma } from '@prisma/client';
import { parseAnnouncementLayout } from '@saverlly/shared-types';
import { generateSubId } from '../common/crypto/sub-id.util';
import { COUPON_FRESHNESS_DAYS } from '../coupons/automated-coupon.util';
import { rankCoupons } from '../coupons/coupon-ranking';
import { PrismaService } from '../prisma/prisma.service';
import { ActiveAnnouncementDto } from './dto/active-announcement.dto';
import { ActivePromotionDto } from './dto/active-promotion.dto';
import { AttributionAttemptDto } from './dto/attribution-attempt.dto';
import {
  CreateCouponTestEventDto,
  SAVINGS_RESULTS,
} from './dto/create-coupon-test-event.dto';
import { DeviceStatusDto } from './dto/device-status.dto';
import { LifetimeSavingsDto } from './dto/lifetime-savings.dto';

@Injectable()
export class PublicApiService {
  constructor(private readonly prisma: PrismaService) {}

  async getDeviceStatus(deviceId: string): Promise<DeviceStatusDto> {
    const device = await this.prisma.device.findUniqueOrThrow({
      where: { id: deviceId },
      select: {
        active: true,
        location: { select: { kiosk: { select: { status: true } } } },
      },
    });

    return {
      kioskStatus: device.location.kiosk.status,
      deviceActive: device.active,
    };
  }

  async getLifetimeSavings(deviceId: string): Promise<LifetimeSavingsDto> {
    const result = await this.prisma.couponTestEvent.aggregate({
      // Applying a code is not saving money: only an order placed with it is. Older
      // extensions report applied codes too, and those never reach this total.
      where: { deviceId, result: 'purchased' },
      _sum: { discountAmount: true },
    });

    return { lifetimeSaved: result._sum.discountAmount?.toNumber() ?? 0 };
  }

  async getActiveAnnouncements(
    deviceId: string,
  ): Promise<ActiveAnnouncementDto[]> {
    const device = await this.prisma.device.findUniqueOrThrow({
      where: { id: deviceId },
      select: { locationId: true, location: { select: { kioskId: true } } },
    });

    const now = new Date();
    const announcements = await this.prisma.announcement.findMany({
      where: {
        // Platform-wide broadcasts (kioskId: null) show on every device regardless of kiosk.
        OR: [{ kioskId: device.location.kioskId }, { kioskId: null }],
        startAt: { lte: now },
        endAt: { gte: now },
        AND: [
          {
            OR: [
              { locationIds: { isEmpty: true } },
              { locationIds: { has: device.locationId } },
            ],
          },
        ],
      },
      orderBy: { startAt: 'asc' },
    });

    return announcements.map((a) => ({
      id: a.id,
      title: a.title,
      body: a.body,
      mediaUrl: a.mediaUrl,
      repeatPolicy: a.repeatPolicy,
      maxDisplayCount: a.maxDisplayCount,
      // Re-parsed on the way out as well as on the way in: rows written before the sanitizer
      // existed, or edited directly in the database, would otherwise reach the kiosk renderer
      // unchecked. A layout that no longer parses degrades to null, which the agent handles by
      // falling back to the default title/body/image design.
      layout: parseAnnouncementLayout(a.layout),
    }));
  }

  async getActivePromotions(deviceId: string): Promise<ActivePromotionDto[]> {
    const device = await this.prisma.device.findUniqueOrThrow({
      where: { id: deviceId },
      select: { locationId: true, location: { select: { tags: true } } },
    });

    const now = new Date();
    const promotions = await this.prisma.promotion.findMany({
      where: { active: true, startAt: { lte: now }, endAt: { gte: now } },
      orderBy: { startAt: 'asc' },
    });

    // Tag matching is done here rather than as a Prisma `hasSome` filter because Postgres array
    // comparison is case-sensitive: Location.tags is stored verbatim as the dashboard's TagInput
    // wrote it, while Promotion.targetTags is normalized to lowercase on write. Comparing the two
    // in SQL would silently match nothing whenever a location was tagged "Mall" instead of "mall".
    const locationTags = new Set(
      device.location.tags.map((tag) => tag.trim().toLowerCase()),
    );

    return promotions
      .filter((p) => {
        // Untargeted (both lists empty) = platform-wide, shows on every device.
        if (p.targetTags.length === 0 && p.locationIds.length === 0) {
          return true;
        }
        // Union, not intersection. Either targeting dimension matching is enough.
        return (
          p.locationIds.includes(device.locationId) ||
          p.targetTags.some((tag) => locationTags.has(tag))
        );
      })
      .map((p) => ({
        id: p.id,
        imageSmallUrl: p.imageSmallUrl,
        imageLargeUrl: p.imageLargeUrl,
        clickUrl: p.clickUrl,
      }));
  }

  async getUntargetedPromotions(): Promise<ActivePromotionDto[]> {
    const now = new Date();
    return this.prisma.promotion.findMany({where:{active:true,startAt:{lte:now},endAt:{gte:now},targetTags:{isEmpty:true},locationIds:{isEmpty:true}},orderBy:{startAt:'asc'},select:{id:true,imageSmallUrl:true,imageLargeUrl:true,clickUrl:true}});
  }

  async getMerchantByDomain(domain: string) {
    const sitesSince = new Date(Date.now() - COUPON_FRESHNESS_DAYS * 86400_000);
    const merchant = await this.prisma.merchant.findUnique({
      where: { domain: domain.toLowerCase() },
      include: {
        coupons: {
          where: {
            active: true,
            OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
            AND: [
              {
                OR: [{ freshUntil: null }, { freshUntil: { gt: new Date() } }],
              },
            ],
          },
        },
      },
    });

    if (!merchant || !merchant.active) {
      throw new NotFoundException('Merchant not found or inactive');
    }

    // How many coupon sites saw each code within the freshness window.
    const sightings = await this.prisma.couponSighting.groupBy({
      by: ['couponId'],
      where: {
        couponId: { in: merchant.coupons.map((coupon) => coupon.id) },
        lastSeenAt: { gte: sitesSince },
      },
      _count: { _all: true },
    });
    const sitesByCoupon = new Map(
      sightings.map((row) => [row.couponId, row._count._all]),
    );

    return {
      ...merchant,
      // discountType is CouponDiscountType (an uppercase enum) internally, but the extension
      // (packages/shared-types' PublicCoupon contract) expects the original lowercase
      // "percent"|"fixed"|"unknown" strings -- lowercase at this external boundary rather
      // than changing that contract, so an already-installed extension build isn't broken by
      // a backend-only schema change.
      // Ranked here rather than in SQL: the order mixes a smoothed success rate with how many
      // coupon sites saw the code (see coupon-ranking.ts). The response keeps its shape.
      coupons: rankCoupons(
        merchant.coupons,
        (coupon) => sitesByCoupon.get(coupon.id) ?? 0,
      ).map((coupon) => ({
        ...coupon,
        discountType: coupon.discountType?.toLowerCase() ?? null,
      })),
    };
  }

  async recordCouponTestEvent(deviceId: string, dto: CreateCouponTestEventDto) {
    const carriesSavings = SAVINGS_RESULTS.includes(dto.result);
    if (carriesSavings && typeof dto.discountAmount !== 'number') {
      throw new BadRequestException(
        `discountAmount is required when result is "${dto.result}"`,
      );
    }

    if (dto.couponId) {
      const coupon = await this.prisma.coupon.findUnique({
        where: { id: dto.couponId },
        select: { merchantId: true },
      });
      if (!coupon || coupon.merchantId !== dto.merchantId) {
        throw new BadRequestException('couponId does not belong to merchantId');
      }
    }

    let event;
    try {
      event = await this.prisma.$transaction(async (tx) => {
        const created = await tx.couponTestEvent.create({
          data: {
            id: dto.eventId,
            deviceId,
            merchantId: dto.merchantId,
            couponId: dto.couponId,
            result: dto.result,
            discountAmount: carriesSavings ? dto.discountAmount : undefined,
          },
        });
        if (
          dto.couponId &&
          (dto.result === 'valid' ||
            dto.result === 'failed' ||
            (dto.result === 'applied' && dto.isFinal !== true))
        ) {
          await tx.coupon.update({
            where: { id: dto.couponId },
            data: {
              successCount:
                dto.result === 'valid' || dto.result === 'applied'
                  ? { increment: 1 }
                  : undefined,
              failCount: dto.result === 'failed' ? { increment: 1 } : undefined,
              lastTestedAt: new Date(),
            },
          });
        }
        // A store accepting a scraped/API code at a real checkout is as good as a sync seeing it
        // again: keep it offered for another full window, so working codes don't go stale just
        // because the scrapers can't reach their source. Only ever extends; manual codes
        // (freshUntil NULL), the active switch and expiry dates are untouched.
        if (
          dto.couponId &&
          (dto.result === 'valid' || dto.result === 'applied')
        ) {
          const freshUntil = new Date(
            Date.now() + COUPON_FRESHNESS_DAYS * 86400_000,
          );
          await tx.coupon.updateMany({
            where: {
              id: dto.couponId,
              source: { in: [CouponSource.SCRAPE, CouponSource.API] },
              freshUntil: { not: null, lt: freshUntil },
            },
            data: { freshUntil },
          });
        }
        return created;
      });
    } catch (err) {
      if (
        dto.eventId &&
        err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === 'P2002'
      ) {
        const previous = await this.prisma.couponTestEvent.findUnique({
          where: { id: dto.eventId },
        });
        if (
          !previous ||
          previous.deviceId !== deviceId ||
          previous.merchantId !== dto.merchantId ||
          previous.couponId !== (dto.couponId ?? null) ||
          previous.result !== dto.result ||
          (previous.discountAmount?.toNumber() ?? null) !==
            (carriesSavings ? dto.discountAmount : null)
        )
          throw new BadRequestException(
            'eventId already belongs to a different event',
          );
        return {
          ...previous,
          discountAmount: previous.discountAmount?.toNumber() ?? null,
        };
      }
      if (
        err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === 'P2003'
      ) {
        throw new BadRequestException('merchantId or couponId does not exist');
      }
      throw err;
    }

    return {
      ...event,
      discountAmount: event.discountAmount?.toNumber() ?? null,
    };
  }

  async mintAttributionAttempt(
    deviceId: string,
    merchantId: string,
  ): Promise<AttributionAttemptDto> {
    const merchant = await this.prisma.merchant.findUnique({
      where: { id: merchantId },
      select: { id: true },
    });
    if (!merchant) {
      throw new BadRequestException('merchantId does not exist');
    }

    const attempt = await this.prisma.attributionAttempt.create({
      data: { deviceId, merchantId, subId: generateSubId() },
    });

    return { subId: attempt.subId };
  }
}
