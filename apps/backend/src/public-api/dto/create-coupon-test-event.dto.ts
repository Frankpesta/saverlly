import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsBoolean,
  IsIn,
  IsNumber,
  IsOptional,
  IsUUID,
  Min,
} from 'class-validator';

export const COUPON_TEST_RESULTS = [
  'valid',
  'applied',
  'failed',
  'suppressed_stepdown',
  'no_coupons_available',
  'purchased',
] as const;

/** Results that carry a confirmed discount amount. */
export const SAVINGS_RESULTS: readonly string[] = ['applied', 'purchased'];

export class CreateCouponTestEventDto {
  @ApiPropertyOptional({
    description: 'Idempotency UUID, retained across reporting retries',
  })
  @IsOptional()
  @IsUUID()
  eventId?: string;

  @ApiPropertyOptional({
    description: 'Final selection; trial success was already reported as valid',
  })
  @IsOptional()
  @IsBoolean()
  isFinal?: boolean;

  @ApiProperty()
  @IsUUID()
  merchantId: string;

  @ApiPropertyOptional({
    description:
      'Nullable, a step-down suppression or a manual trigger with no matching coupon has no couponId',
  })
  @IsOptional()
  @IsUUID()
  couponId?: string;

  @ApiProperty({ enum: COUPON_TEST_RESULTS })
  @IsIn(COUPON_TEST_RESULTS)
  result: (typeof COUPON_TEST_RESULTS)[number];

  @ApiPropertyOptional({
    description:
      'Confirmed cart-total delta for an "applied" or "purchased" result. Ignored for any other result',
  })
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  discountAmount?: number;
}
