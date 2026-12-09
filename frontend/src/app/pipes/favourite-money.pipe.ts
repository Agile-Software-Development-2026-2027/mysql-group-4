import { Pipe, PipeTransform, inject } from '@angular/core';
import { Observable, of } from 'rxjs';

import { CurrencyService, FavouriteMoney } from '../services/currency.service';

@Pipe({
  name: 'favouriteMoney',
  standalone: true,
  pure: false,
})
export class FavouriteMoneyPipe implements PipeTransform {
  private currencyService = inject(CurrencyService);
  private readonly emptyAmount = of(null);

  transform(
    amount: number | string | null | undefined,
    fromCurrency = 'EUR'
  ): Observable<FavouriteMoney> | Observable<null> {
    if (amount === null || amount === undefined || !Number.isFinite(Number(amount))) {
      return this.emptyAmount;
    }
    return this.currencyService.favouriteMoney(amount, fromCurrency);
  }
}
