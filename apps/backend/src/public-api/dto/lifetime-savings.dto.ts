import { ApiProperty } from '@nestjs/swagger';

export class LifetimeSavingsDto {
  @ApiProperty({ description: 'Sum of confirmed discount amounts across every "purchased" coupon-test-event (an order placed with a code Saverlly applied) for this device' })
  lifetimeSaved: number;
}
