import { CallHandler, ExecutionContext, Injectable, NestInterceptor } from '@nestjs/common';
import { map, Observable } from 'rxjs';
import { Decimal } from '../common/money';

/** Serialises Decimals as strings with at least 2 decimals ("7.00", "4.000000"), never as numbers. */
export function serialiseDecimals(value: unknown): unknown {
  if (Decimal.isDecimal(value)) return value.toFixed(Math.max(2, value.decimalPlaces()));
  if (value instanceof Date || value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(serialiseDecimals);
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, serialiseDecimals(v)]));
}

@Injectable()
export class DecimalJsonInterceptor implements NestInterceptor {
  intercept(_context: ExecutionContext, next: CallHandler): Observable<unknown> {
    return next.handle().pipe(map(serialiseDecimals));
  }
}
