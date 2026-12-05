import { HttpErrorResponse } from '@angular/common/http';
import { ReceiptAutocompleteDTO, RefundItemCreatePayload } from '../../core/models';

export interface ReceiptAutofillResult {
  patch: Partial<RefundItemCreatePayload>;
  currency: string | null;
  hasExtractedFields: boolean;
}

export function mapReceiptAutofill(dto: ReceiptAutocompleteDTO): ReceiptAutofillResult {
  const patch: Partial<RefundItemCreatePayload> = {};
  if (dto.category) patch.category = dto.category;
  if (dto.subtype) patch.subtype = dto.subtype;
  if (dto.issuedDate) patch.issuedDate = dto.issuedDate;
  if (dto.amount != null) patch.requestedAmount = dto.amount;
  if (dto.startsAt) patch.startsAt = dto.startsAt;
  if (dto.endsAt) patch.endsAt = dto.endsAt;
  if (dto.itineraryFrom) patch.itineraryFrom = dto.itineraryFrom;
  if (dto.itineraryTo) patch.itineraryTo = dto.itineraryTo;
  if (dto.description || dto.merchant) {
    patch.description = [dto.merchant, dto.description].filter(Boolean).join(' - ').slice(0, 255);
  }

  const hasExtractedFields = Boolean(
    dto.category ||
    dto.subtype ||
    dto.amount != null ||
    dto.currency ||
    dto.startsAt ||
    dto.endsAt ||
    dto.issuedDate ||
    dto.merchant ||
    dto.description ||
    dto.itineraryFrom ||
    dto.itineraryTo
  );

  return { patch, currency: dto.currency?.toUpperCase() ?? null, hasExtractedFields };
}

export function autofillNoFieldsMessage(dto: ReceiptAutocompleteDTO): string {
  const warningDetails = dto.warnings?.length ? ` ${dto.warnings.join(' ')}` : '';
  return `Could not identify expense details on the receipt.${warningDetails} Please fill the fields manually.`;
}

export function autofillErrorMessage(err: HttpErrorResponse | { error?: { detail?: unknown }; message?: unknown }): string {
  const detail = err?.error?.detail;
  const errorDetails = typeof detail === 'string'
    ? ` ${detail}`
    : typeof err?.message === 'string'
      ? ` ${err.message}`
      : '';
  return `Receipt analysis failed.${errorDetails} Please fill the fields manually.`;
}
