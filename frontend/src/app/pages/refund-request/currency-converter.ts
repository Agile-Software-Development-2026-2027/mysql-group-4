import { computed, signal } from '@angular/core';
import { CurrencyConversionDTO, MAX_EXPENSE_AMOUNT_EUR } from '../../core/models';
import { RefundService } from '../../services/refund.service';

const NOTE_RE = /\s*\[Converted(?:\s+from|:)[^\]]+\]/g;

export function formatConversionNote(conv: CurrencyConversionDTO): string {
  const orig = Number(conv.originalAmount).toFixed(2);
  const eur = Number(conv.convertedAmount).toFixed(2);
  return `[Converted: ${orig} ${conv.originalCurrency} → €${eur} (1 ${conv.originalCurrency} = ${conv.rate} EUR)]`;
}

export class CurrencyConverter {
  readonly currency = signal<string>('EUR');
  readonly euroEquivalent = signal<number | null>(null);
  readonly conversionInfo = signal<CurrencyConversionDTO | null>(null);
  readonly lockedNote = signal<string | null>(null);
  readonly isConverting = signal(false);
  readonly error = signal<string | null>(null);
  readonly formattedNote = computed(() => {
    const conv = this.conversionInfo();
    if (conv && conv.originalCurrency !== 'EUR') {
      return formatConversionNote(conv);
    }
    return this.currency() === 'EUR' ? this.lockedNote() : null;
  });

  private rateCache = new Map<string, number>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private version = 0;

  constructor(private refundService: RefundService) {}

  isOverLimit(): boolean {
    const eur = this.euroEquivalent();
    return eur != null && eur > MAX_EXPENSE_AMOUNT_EUR;
  }

  reset(clearResult = true, clearLocked = false): void {
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    this.version++;
    this.isConverting.set(false);
    this.error.set(null);
    if (clearResult) { this.conversionInfo.set(null); this.euroEquivalent.set(null); }
    if (clearLocked) this.lockedNote.set(null);
  }

  hasPendingConversion(): boolean {
    return this.isConverting() || this.timer !== null;
  }

  splitDescription(raw: string | null | undefined): string {
    const text = raw ?? '';
    const match = text.match(NOTE_RE);
    this.lockedNote.set(match ? match[match.length - 1].trim() : null);
    return text.replace(NOTE_RE, '').trim();
  }

  parseLockedConversion(): { originalAmount: number; originalCurrency: string; rate: number } | null {
    const note = this.lockedNote();
    if (!note) return null;
    const mNew = note.match(/\[Converted:\s*([\d.]+)\s+([A-Z]{3})\s*→\s*€[\d.]+\s*\(1\s+[A-Z]{3}\s*=\s*([\d.]+)\s+EUR\)\]/);
    if (mNew) {
      return { originalAmount: Number(mNew[1]), originalCurrency: mNew[2], rate: Number(mNew[3]) };
    }
    const mOld = note.match(/\[Converted\s+from\s+([\d.]+)\s+([A-Z]{3})\s*@\s*([\d.]+)\]/);
    if (mOld) {
      return { originalAmount: Number(mOld[1]), originalCurrency: mOld[2], rate: Number(mOld[3]) };
    }
    return null;
  }

  applyPrefilled(currency: string, originalAmount: number, convertedAmount: number, rate: number, issuedDate?: string | null): void {
    this.reset(false);
    if (!currency || currency === 'EUR') {
      this.conversionInfo.set(null);
      this.euroEquivalent.set(convertedAmount);
      return;
    }
    if (issuedDate) this.rateCache.set(`${currency}|${issuedDate}`, Number(rate));
    this.conversionInfo.set({ originalCurrency: currency, originalAmount, convertedAmount, rate });
    this.euroEquivalent.set(convertedAmount);
  }

  deferCheck(fn: () => void, delayMs = 150): void {
    this.reset(this.currency() !== 'EUR');
    this.timer = setTimeout(() => { this.timer = null; fn(); }, delayMs);
  }

  schedule(rawAmount: number, issuedDate: string, isDateValid: boolean, delayMs: number): void {
    this.reset(false);
    const curr = this.currency();
    if (!rawAmount || rawAmount <= 0) { this.conversionInfo.set(null); this.euroEquivalent.set(null); return; }
    if (curr === 'EUR') { this.conversionInfo.set(null); this.euroEquivalent.set(Number(rawAmount.toFixed(2))); return; }
    if (!isDateValid) { this.conversionInfo.set(null); this.euroEquivalent.set(null); return; }

    const cachedRate = this.rateCache.get(`${curr}|${issuedDate}`);
    if (cachedRate != null) {
      const convertedAmount = Math.round((rawAmount * cachedRate + Number.EPSILON) * 100) / 100;
      this.conversionInfo.set({ originalCurrency: curr, originalAmount: rawAmount, convertedAmount, rate: cachedRate });
      this.euroEquivalent.set(convertedAmount);
      return;
    }

    this.conversionInfo.set(null);
    this.euroEquivalent.set(null);
    if (delayMs > 0) this.timer = setTimeout(() => { this.timer = null; this.convertNow(rawAmount, issuedDate, isDateValid); }, delayMs);
    else this.convertNow(rawAmount, issuedDate, isDateValid);
  }

  convertNow(rawAmount: number, issuedDate: string, isDateValid: boolean, onSuccess?: () => void): void {
    this.reset(false);
    const curr = this.currency();
    if (!rawAmount || rawAmount <= 0 || !isDateValid) return;
    if (curr === 'EUR') { this.conversionInfo.set(null); this.euroEquivalent.set(Number(rawAmount.toFixed(2))); return; }

    this.isConverting.set(true);
    const reqVersion = this.version;
    this.refundService.convertCurrencyToEur(rawAmount, curr, issuedDate).subscribe({
      next: (res) => {
        if (reqVersion !== this.version) return;
        this.isConverting.set(false);
        this.rateCache.set(`${curr}|${issuedDate}`, Number(res.rate));
        this.conversionInfo.set(res);
        this.euroEquivalent.set(res.convertedAmount);
        onSuccess?.();
      },
      error: (err) => {
        if (reqVersion !== this.version) return;
        this.isConverting.set(false);
        const body = err?.error;
        this.error.set(
          typeof body?.detail === 'string' ? body.detail : typeof body?.message === 'string' ? body.message : 'Unable to convert currency right now.'
        );
      },
    });
  }

  appendNote(description: string | null | undefined): string {
    const base = (description ?? '').replace(NOTE_RE, '').trim();
    const note = this.formattedNote();
    if (!note) return base.slice(0, 255);
    const maxBase = Math.max(0, 255 - note.length - 1);
    return base ? `${base.slice(0, maxBase).trimEnd()} ${note}` : note.slice(0, 255);
  }
}
