import { Component, computed, inject, signal } from '@angular/core';
import { DatePipe, DecimalPipe, Location, NgTemplateOutlet, formatDate } from '@angular/common';
import { ActivatedRoute, Router } from '@angular/router';
import { Topbar } from '../../components/topbar/topbar';
import { ExpenseCategory, RefundApprovePayload, RefundItemDTO, RefundReviewDTO, RefundStatus } from '../../core/models';
import { RefundService } from '../../services/refund.service';
import { DomSanitizer, SafeResourceUrl } from '@angular/platform-browser';
import { ToastService } from '../../services/toast.service';
import { ReceiptViewer } from '../../components/receipt-viewer/receipt-viewer';

@Component({
  selector: 'app-refund-review',
  imports: [Topbar, DatePipe, DecimalPipe, NgTemplateOutlet, ReceiptViewer],
  templateUrl: './refund-review.html',
  styleUrl: './refund-review.scss',
})
export class RefundReview {
  private route = inject(ActivatedRoute);
  private refundService = inject(RefundService);
  private toastService = inject(ToastService);
  private sanitizer = inject(DomSanitizer);
  private location = inject(Location);
  private router = inject(Router);

  readonly ExpenseCategory = ExpenseCategory;
  readonly skeletonRows = [1, 2, 3];

    // Etichette dei campi che l'utente può aver corretto rispetto all'OCR.
  readonly fieldLabels: Record<string, string> = {
    category: 'Category', subtype: 'Type', description: 'Description', starts_at: 'Date',
    ends_at: 'End date', requested_amount: 'Amount', itinerary_from: 'From', itinerary_to: 'To',
  };
  // Nome del campo nel backend -> nome nel DTO del frontend.
  private readonly fieldKeys: Record<string, keyof RefundItemDTO> = {
    category: 'category', subtype: 'subtype', description: 'description', starts_at: 'startsAt',
    ends_at: 'endsAt', requested_amount: 'requestedAmount', itinerary_from: 'itineraryFrom', itinerary_to: 'itineraryTo',
  };

  readonly refund = signal<RefundReviewDTO | null>(null);
  readonly loadError = signal(false);
  readonly expandedId = signal<string | null>(null);
  readonly refundableInputs = signal<Record<string, string>>({});
  readonly refundableAmounts = signal<Record<string, number>>({});
  readonly fullRefundIds = signal<Set<string>>(new Set());
  readonly notes = signal<Record<string, string>>({});
  readonly receipt = signal<{ itemId: string; url: SafeResourceUrl; fileURL: string; isPdf: boolean; filename: string } | null>(null);
  readonly confirmOpen = signal(false);
  readonly zoomed = signal(false);

  readonly isEditable = computed(() => this.refund()?.status === RefundStatus.SUBMITTED);

  readonly allFullRefundSelected = computed(() => {
    const items = this.refund()?.items ?? [];
    return items.length > 0 && items.every((item) => this.fullRefundIds().has(item.id));
  });

  readonly someFullRefundSelected = computed(() => {
    const items = this.refund()?.items ?? [];
    if (items.length === 0 || this.allFullRefundSelected()) return false;
    return items.some((item) => this.fullRefundIds().has(item.id) || this.isItemPartialRefund(item));
  });

  readonly totalRequested = computed(() =>
    (this.refund()?.items ?? []).reduce((sum, item) => sum + Number(item.requestedAmount), 0)
  );

  readonly totalRefund = computed(() =>
    Object.values(this.refundableAmounts()).reduce((sum, value) => sum + value, 0)
  );

  readonly exceedsEstimatedCost = computed(() => {
    const refund = this.refund();
    return !!refund && this.totalRequested() > Number(refund.mission.estimatedCost);
  });

  readonly editedCount = computed(() =>
    (this.refund()?.items ?? []).filter((item) => this.editedList(item).length > 0).length
  );

  isNegative(item: RefundItemDTO): boolean {
    return (this.refundableAmounts()[item.id] ?? 0) < 0;
  }

  exceedsRequested(item: RefundItemDTO): boolean {
    return (this.refundableAmounts()[item.id] ?? 0) > Number(item.requestedAmount);
  }

  readonly canApprove = computed(() =>
    (this.refund()?.items ?? []).every((item) => {
      return !this.isNegative(item) && !this.exceedsRequested(item);
    })
  );

  constructor() {
    const id = this.route.snapshot.paramMap.get('id')!;
    this.refundService.getReview(id).subscribe({
      next: (refund) => {
        this.refund.set(refund);
        const initialInputs = Object.fromEntries(
          refund.items
            .filter((item) => item.reimbursedAmount != null)
            .map((item) => [item.id, String(item.reimbursedAmount)])
        );
        this.refundableInputs.set(initialInputs);
        this.refundableAmounts.set(
          Object.fromEntries(
            Object.entries(initialInputs).map(([id, val]) => [id, Number(val) || 0])
          )
        );
      },
      error: () => this.loadError.set(true),
    });
  }

  toggle(id: string): void {
    this.expandedId.update((current) => (current === id ? null : id));
  }

  allowDigitsAndDot(event: KeyboardEvent): void {
    if (event.ctrlKey || event.metaKey || event.altKey || event.key.length > 1) {
      return;
    }
    const input = event.target as HTMLInputElement;
    if (!/^[0-9.]$/.test(event.key) || (event.key === '.' && input.value.includes('.'))) {
      event.preventDefault();
    }
  }

  setRefundable(id: string, input: HTMLInputElement): void {
    const cleaned = input.value.replace(/[^0-9.]/g, '');
    const dotIndex = cleaned.indexOf('.');

    let intPart = dotIndex === -1 ? cleaned : cleaned.slice(0, dotIndex);
    let decPart = dotIndex === -1 ? '' : cleaned.slice(dotIndex + 1).replace(/\./g, '');

    // Match backend Numeric(12, 2): max 10 integer digits and 2 decimal digits
    if (intPart.length > 10) {
      intPart = intPart.slice(0, 10);
    }
    if (decPart.length > 2) {
      decPart = decPart.slice(0, 2);
    }

    const sanitized = dotIndex === -1 ? intPart : `${intPart}.${decPart}`;
    if (sanitized !== input.value) {
      input.value = sanitized;
    }

    this.refundableInputs.update((inputs) => ({ ...inputs, [id]: sanitized }));
    this.refundableAmounts.update((amounts) => ({ ...amounts, [id]: Number(sanitized) || 0 }));

    const item = this.refund()?.items.find((i) => i.id === id);
    const parsed = Number(sanitized);
    const isFull = !!item && sanitized !== '' && !Number.isNaN(parsed) && parsed === Number(item.requestedAmount);
    if (isFull !== this.fullRefundIds().has(id)) {
      this.fullRefundIds.update((prev) => {
        const next = new Set(prev);
        if (isFull) next.add(id);
        else next.delete(id);
        return next;
      });
    }
  }

  isItemFullRefund(id: string): boolean {
    return this.fullRefundIds().has(id);
  }

  isItemPartialRefund(item: RefundItemDTO): boolean {
    const amount = this.refundableAmounts()[item.id] ?? 0;
    return amount > 0 && amount < Number(item.requestedAmount);
  }

  toggleItemFullRefund(item: RefundItemDTO, checked: boolean): void {
    this.applyFullRefund([item], checked);
  }

  toggleAllFullRefund(checked: boolean): void {
    this.applyFullRefund(this.refund()?.items ?? [], checked);
  }

  private applyFullRefund(items: RefundItemDTO[], checked: boolean): void {
    const nextSelected = new Set(this.fullRefundIds());
    const nextInputs = { ...this.refundableInputs() };
    const nextAmounts = { ...this.refundableAmounts() };

    for (const item of items) {
      const amount = checked ? Number(item.requestedAmount) : 0;
      nextInputs[item.id] = checked ? amount.toFixed(2) : '';
      nextAmounts[item.id] = amount;
      if (checked) nextSelected.add(item.id);
      else nextSelected.delete(item.id);
    }

    this.fullRefundIds.set(nextSelected);
    this.refundableInputs.set(nextInputs);
    this.refundableAmounts.set(nextAmounts);
  }

  setNote(id: string, value: string): void {
    this.notes.update((notes) => ({ ...notes, [id]: value }));
  }

  approve(): void {
    const refund = this.refund();
    if (!refund) return;
    this.confirmOpen.set(false);

    const payload: RefundApprovePayload = {
      items: refund.items.map((item) => ({
        itemId: item.id,
        reimbursedAmount: (this.refundableAmounts()[item.id] ?? 0).toFixed(2),
        adminNotes: this.notes()[item.id]?.trim() || null,
      })),
    };

    this.refundService.approve(refund.id, payload).subscribe({
      next: (updated) => {
        this.refund.set(updated);
        this.fullRefundIds.set(new Set());
        this.expandedId.set(null);
      },
      error: (err) => {
        this.toastService.showError(err?.error?.message ?? 'Could not approve the refund.', 'Approval Error');
      },
    });
  }

  viewReceipt(item: RefundItemDTO): void {
    const refund = this.refund();
    if (!refund) return;
    this.refundService.downloadReceipt(refund.id, item.id).subscribe({
      next: (blob) => {
        const fileURL = URL.createObjectURL(blob);
        this.closeReceipt();
        this.receipt.set({
          itemId: item.id,
          url: this.sanitizer.bypassSecurityTrustResourceUrl(fileURL),
          fileURL,
          isPdf: blob.type === 'application/pdf',
          filename: item.receiptOriginalFilename,
        });
      },
      error: () => {
        this.toastService.showError('Could not open the receipt.', 'View Error');
      },
    });
  }

  closeReceipt(): void {
    const receipt = this.receipt();
    if (receipt) URL.revokeObjectURL(receipt.fileURL);
    this.zoomed.set(false);
    this.receipt.set(null);
  }

    goBack(): void {
    if (window.history.length > 1) {
      this.location.back();
    } else {
      this.router.navigate(['/']);
    }
  }

  humanize(value: string | null | undefined): string {
    if (!value) return '—';
    const text = value.replace(/_/g, ' ').toLowerCase();
    return text.charAt(0).toUpperCase() + text.slice(1);
  }
    // True se l'utente ha modificato almeno uno dei campi indicati rispetto a quanto letto dall'OCR.
  isEdited(item: RefundItemDTO, ...fields: string[]): boolean {
    return fields.some((field) => field in (item.editedFields ?? {}));
  }

  // Campi modificati: [campo, valore letto dall'AI].
  editedList(item: RefundItemDTO): [string, string | null][] {
    return Object.entries(item.editedFields ?? {});
  }

  // Valore attuale di un campo tracciato.
  currentValue(item: RefundItemDTO, field: string): string | null {
    const value = item[this.fieldKeys[field]];
    return value == null ? null : String(value);
  }

  // Formatta un valore (originale o attuale) in base al tipo di campo.
  formatValue(field: string, value: string | null): string {
    if (value === null || value === '') return '—';
    if (field === 'requested_amount') return `${Number(value).toFixed(2)} EUR`;
    if (field === 'starts_at' || field === 'ends_at') return formatDate(value, 'dd/MM/yyyy HH:mm', 'en-US');
    if (field === 'category' || field === 'subtype') return this.humanize(value);
    return value;
  }
}
