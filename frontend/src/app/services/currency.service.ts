import { inject, Injectable } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { Observable } from 'rxjs';
import { map, shareReplay } from 'rxjs/operators';

import { API_CONFIG } from '../core/config/api.config';
import { CurrencyConversionDTO } from '../core/models';
import { AuthService } from './auth.service';

export interface FavouriteMoney {
  amount: number;
  currency: string;
  symbol: string;
}

@Injectable({ providedIn: 'root' })
export class CurrencyService {
  private http = inject(HttpClient);
  private authService = inject(AuthService);
  private readonly conversionRates = new Map<string, Observable<CurrencyConversionDTO>>();
  private readonly favouriteAmounts = new Map<string, Observable<FavouriteMoney>>();

  getFavouriteCurrency(): string {
    return this.authService.currentUser()?.favouriteCurrency?.trim().toUpperCase() || 'EUR';
  }

  getCurrencySymbol(currency: string): string {
    switch (currency) {
      case 'EUR': return '€';
      case 'USD': return '$';
      case 'GBP': return '£';
      case 'CHF': return 'CHF';
      case 'JPY': return '¥';
      case 'CNY': return '¥';
      case 'AUD': return 'A$';
      case 'CAD': return 'C$';
      case 'NZD': return 'NZ$';
      case 'SEK': return 'kr';
      case 'NOK': return 'kr';
      case 'DKK': return 'kr';
      case 'PLN': return 'zł';
      case 'CZK': return 'Kč';
      case 'HUF': return 'Ft';
      case 'RON': return 'lei';
      case 'BGN': return 'лв';
      case 'TRY': return '₺';
      case 'RUB': return '₽';
      case 'UAH': return '₴';
      case 'AED': return 'د.إ';
      case 'ARS': return '$';
      case 'BRL': return 'R$';
      case 'CLP': return '$';
      case 'COP': return '$';
      case 'MXN': return '$';
      case 'PEN': return 'S/.';
      case 'EGP': return 'ج.م';
      case 'MAD': return 'د.م.';
      case 'NGN': return '₦';
      case 'ZAR': return 'R';
      case 'ILS': return '₪';
      case 'INR': return '₹';
      case 'IDR': return 'Rp';
      case 'MYR': return 'RM';
      case 'PHP': return '₱';
      case 'QAR': return 'ر.ق';
      case 'SAR': return 'ر.س';
      case 'SGD': return 'S$';
      case 'THB': return '฿';
      case 'TWD': return 'NT$';
      case 'VND': return '₫';
      case 'KRW': return '₩';
      case 'HKD': return 'HK$';
      case 'ISK': return 'kr';
      case 'RSD': return 'дин.';
      case 'BYN': return 'Br';
      default: return currency;
    }
  }

  convertCurrencyToFavourite(amount: number | string, fromCurrency: string): Observable<CurrencyConversionDTO> {
    const sourceCurrency = fromCurrency.trim().toUpperCase();
    const favouriteCurrency = this.getFavouriteCurrency();
    const rateKey = `${favouriteCurrency}|${sourceCurrency}`;
    let rateConversion = this.conversionRates.get(rateKey);
    if (!rateConversion) {
      rateConversion = this.http.get<CurrencyConversionDTO>(
        API_CONFIG.endpoints.currency.convertCurrencyToFavourite,
        {
          params: {
            amount: '1',
            currency: sourceCurrency,
          },
          withCredentials: true,
        }
      ).pipe(shareReplay({ bufferSize: 1, refCount: false }));
      this.conversionRates.set(rateKey, rateConversion);
    }

    const numericAmount = Number(amount);
    return rateConversion.pipe(
      map((conversion) => ({
        ...conversion,
        originalAmount: numericAmount,
        convertedAmount: Number((numericAmount * Number(conversion.rate)).toFixed(2)),
      }))
    );
  }

  favouriteMoney(amount: number | string, fromCurrency = 'EUR'): Observable<FavouriteMoney> {
    const numericAmount = Number(amount);
    const sourceCurrency = fromCurrency.trim().toUpperCase();
    const favouriteCurrency = this.getFavouriteCurrency();
    const key = `${favouriteCurrency}|${sourceCurrency}|${numericAmount}`;
    let displayAmount = this.favouriteAmounts.get(key);
    if (!displayAmount) {
      displayAmount = this.convertCurrencyToFavourite(numericAmount, sourceCurrency).pipe(
        map((conversion) => ({
          amount: conversion.convertedAmount,
          currency: favouriteCurrency,
          symbol: this.getCurrencySymbol(favouriteCurrency),
        })),
        shareReplay({ bufferSize: 1, refCount: false })
      );
      this.favouriteAmounts.set(key, displayAmount);
    }
    return displayAmount;
  }
}