import { Component, OnDestroy, OnInit, computed, inject, signal } from '@angular/core';
import { CommonModule, DatePipe, DecimalPipe, Location } from '@angular/common';
import { HttpClient } from '@angular/common/http';
import {
  AbstractControl,
  FormBuilder,
  FormGroup,
  ReactiveFormsModule,
  ValidationErrors,
  ValidatorFn,
  Validators,
} from '@angular/forms';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { Subscription } from 'rxjs';

import { Topbar } from '../../components/topbar/topbar';
import { AddRefundItemModal } from './components/add-refund-item-modal/add-refund-item-modal';
import { AddMultipleReceiptsModel } from './components/add-multiple-receipts-model/add-multiple-receipts-model';
import { API_CONFIG } from '../../core/config/api.config';
import { AVAILABLE_CURRENCIES, ExpenseCategory, ExpenseSubtype, MAX_EXPENSE_AMOUNT_EUR, MissionDTO, ReceiptAutocompleteDTO, RefundItemDTO, RefundItemFilterPayload, RefundItemUpdatePayload, RefundRequestDTO, RefundStatus } from '../../core/models';
import { AuthService } from '../../services/auth.service';
import { RefundService } from '../../services/refund.service';
import { ToastService } from '../../services/toast.service';
import { CurrencyConverter } from './currency-converter';
import { ReceiptViewer } from '../../components/receipt-viewer/receipt-viewer';
import { FavouriteMoneyPipe } from '../../pipes/favourite-money.pipe';
import { autofillErrorMessage, autofillNoFieldsMessage, mapReceiptAutofill } from './receipt-autofill';

@Component({
  selector: 'app-refund-request',
  standalone: true,
  imports: [CommonModule, DatePipe, DecimalPipe, FavouriteMoneyPipe, ReactiveFormsModule, RouterLink, Topbar, AddRefundItemModal, AddMultipleReceiptsModel, ReceiptViewer],
  templateUrl: './refund-request.html',
  styleUrl: './refund-request.scss',
})
export class RefundRequestComponent implements OnInit, OnDestroy {
  private route = inject(ActivatedRoute);
  private router = inject(Router);
  private location = inject(Location);
  private http = inject(HttpClient);
  private fb = inject(FormBuilder);
  private authService = inject(AuthService);
  private refundService = inject(RefundService);
  private toastService = inject(ToastService);

  readonly ExpenseCategory = ExpenseCategory;
  readonly subtypeMap: Record<ExpenseCategory, { value: ExpenseSubtype; label: string }[]> = {
    [ExpenseCategory.TRANSPORT]: [
      { value: ExpenseSubtype.TRAIN, label: 'Train' },
      { value: ExpenseSubtype.PLANE, label: 'Plane' },
      { value: ExpenseSubtype.SHIP, label: 'Ship / Ferry' },
      { value: ExpenseSubtype.PUBLIC_TRANSPORT, label: 'Public Transit' },
      { value: ExpenseSubtype.TAXI_RENTAL, label: 'Taxi / Car Rental' },
      { value: ExpenseSubtype.OWN_VEHICLE, label: 'Personal Vehicle' },
    ],
    [ExpenseCategory.ACCOMMODATION]: [
      { value: ExpenseSubtype.ACCOMMODATION_EXPENSE, label: 'Hotel / Lodging' },
      { value: ExpenseSubtype.OTHER_ACCOMMODATION_EXPENSE, label: 'Other Accommodation' },
    ],
    [ExpenseCategory.MEALS]: [
      { value: ExpenseSubtype.MEALS_EXPENSE, label: 'Restaurant / Meal' },
      { value: ExpenseSubtype.OTHER_MEALS_EXPENSE, label: 'Other Meal' },
    ],
    [ExpenseCategory.OTHER]: [],
  };

  readonly refundId = signal<string | null>(null);
  readonly refund = signal<RefundRequestDTO | null>(null);
  readonly mission = signal<MissionDTO | null>(null);
  readonly items = signal<RefundItemDTO[]>([]);
  readonly isLoading = signal(true);
  readonly loadError = signal(false);
  readonly isAddModalOpen = signal(false);
  readonly filtersExpanded = signal(false);
  readonly isBatchModalOpen = signal(false);

  private static readonly MAX_FILE_SIZE_BYTES = 10 * 1024 * 1024;
  private static readonly ALLOWED_EXTENSIONS = ['.pdf', '.jpg', '.jpeg', '.png', '.webp'];

  readonly selectedItem = signal<RefundItemDTO | null>(null);
  readonly isReceiptLoading = signal(false);
  readonly isSaving = signal(false);
  readonly receiptError = signal(false);
  readonly receiptPreview = signal<{ fileURL: string; isPdf: boolean; filename: string } | null>(null);
  readonly replacementFile = signal<File | null>(null);
  readonly isEditOcrPrefilled = signal(false);
  readonly favouriteCurrency =
    this.authService.getUser()?.favouriteCurrency?.trim().toUpperCase() || 'EUR';
  private defaultCurrency = 'EUR';
  readonly receiptRotation = signal(0);
  readonly isEditAutofilling = signal(false);
  private readonly lastEditAutofillRotation = signal<number | null>(null);
  readonly isEditAutofillOutdated = computed(() => {
    const last = this.lastEditAutofillRotation();
    return last !== null && last !== this.receiptRotation() && !this.isEditAutofilling();
  });
  private receiptBlob: Blob | null = null;
  private editAutofillSub: Subscription | null = null;
  readonly isSubmitting = signal(false);
  readonly confirmSubmitOpen = signal(false);
  readonly isDraft = computed(() => this.refund()?.status === RefundStatus.DRAFT);
  readonly isMissionEnded = computed(() => {
    const m = this.mission();
    return m ? new Date(m.endsAt) <= new Date() : false;
  });
  readonly pendingReviewCount = computed(() => this.items().filter((it) => it.needsReview).length);
  readonly hasItemsPendingReview = computed(() => this.pendingReviewCount() > 0);

  availableCurrencies = [...AVAILABLE_CURRENCIES];
  readonly maxExpenseAmountEur = MAX_EXPENSE_AMOUNT_EUR;
  readonly editConverter = new CurrencyConverter(this.refundService);
  readonly editForeignCurrency = this.editConverter.currency;
  readonly editEuroEquivalent = this.editConverter.euroEquivalent;
  readonly editConversionInfo = this.editConverter.conversionInfo;
  readonly isEditConverting = this.editConverter.isConverting;
  readonly editConversionError = this.editConverter.error;
  readonly editConversionDate = signal<string>('');
  readonly editMaxConversionDate = computed(() => {
    const today = this.toDateString(new Date());
    const missionEnd = this.mission()?.endsAt?.slice(0, 10);
    return missionEnd && missionEnd < today ? missionEnd : today;
  });

  editForm: FormGroup = this.fb.group({
    category: [ExpenseCategory.TRANSPORT, Validators.required],
    subtype: [null],
    itineraryFrom: [''],
    itineraryTo: [''],
    startsAt: ['', Validators.required],
    endsAt: [''],
    requestedAmount: [null, [Validators.required, Validators.min(0.01)]],
    isTraceable: [true],
    description: ['', [Validators.required, Validators.maxLength(255)]],
  }, { validators: [this.dateConsistencyValidator()] });

  readonly totalRequested = computed(() =>
    this.items().reduce((sum, item) => sum + Number(item.requestedAmount), 0)
  );

  readonly categoryTotals = computed(() => {
    const totals: Record<ExpenseCategory, number> = {
      [ExpenseCategory.TRANSPORT]: 0, [ExpenseCategory.ACCOMMODATION]: 0,
      [ExpenseCategory.MEALS]: 0, [ExpenseCategory.OTHER]: 0,
    };
    for (const item of this.items()) {
      totals[item.category] = (totals[item.category] ?? 0) + Number(item.requestedAmount);
    }
    return totals;
  });

  readonly exceedsEstimatedCost = computed(() => {
    const est = this.mission()?.estimatedCost;
    return est != null && this.totalRequested() > Number(est);
  });

  readonly categories: ExpenseCategory[] = [
    ExpenseCategory.TRANSPORT,
    ExpenseCategory.ACCOMMODATION,
    ExpenseCategory.MEALS,
    ExpenseCategory.OTHER,
  ];
  readonly selectedCategories = signal<Set<ExpenseCategory>>(new Set(this.categories));
  readonly priceSort = signal<'none' | 'asc' | 'desc'>('none');

  readonly categoryCounts = computed(() => {
    const counts: Record<ExpenseCategory, number> = {
      [ExpenseCategory.TRANSPORT]: 0,
      [ExpenseCategory.ACCOMMODATION]: 0,
      [ExpenseCategory.MEALS]: 0,
      [ExpenseCategory.OTHER]: 0,
    };
    for (const item of this.items()) {
      counts[item.category] = (counts[item.category] ?? 0) + 1;
    }
    return counts;
  });

  readonly isAllCategoriesSelected = computed(
    () => this.selectedCategories().size === this.categories.length
  );

  readonly missionMinDateTime = computed(() => this.toInputDateTime(this.mission()?.startsAt) || null);
  readonly missionMaxDateTime = computed(() => this.toInputDateTime(this.mission()?.endsAt) || null);
  readonly missionPeriodLabel = computed(() => {
    const m = this.mission();
    if (!m?.startsAt || !m?.endsAt) return '';
    const fmt = (val: string) => new Date(val).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' });
    return `${fmt(m.startsAt)} – ${fmt(m.endsAt)}`;
  });

  readonly filteredItems = signal<RefundItemDTO[]>([]);
  readonly isFiltering = signal(true);
  readonly pageSize = 5;
  readonly skeletonPlaceholders = [1, 2, 3, 4, 5];
  readonly currentPage = signal(0);
  readonly totalPages = signal(0);
  readonly totalFilteredCount = signal(0);
  readonly mathMin = Math.min;

  goToPage(page: number): void {
    if (page < 0 || page >= this.totalPages()) return;
    this.currentPage.set(page);
    this.loadFilteredItems(false);
  }

  selectAllCategories(): void {
    this.selectedCategories.set(new Set(this.categories));
    this.loadFilteredItems(true);
  }

  loadFilteredItems(resetPage: boolean = false): void {
    const id = this.refundId();
    if (!id) return;

    if (resetPage) {
      this.currentPage.set(0);
    }

    const active = this.selectedCategories();
    if (active.size === 0) {
      this.filteredItems.set([]);
      this.totalPages.set(0);
      this.totalFilteredCount.set(0);
      this.isFiltering.set(false);
      return;
    }

    const payload: RefundItemFilterPayload = {
      categories: active.size === this.categories.length ? null : Array.from(active),
      sortByAmount: this.priceSort() === 'asc' ? 'asc' : this.priceSort() === 'desc' ? 'desc' : null,
    };

    this.isFiltering.set(true);
    this.refundService.filterItems(id, payload, this.currentPage(), this.pageSize).subscribe({
      next: (page) => {
        if (page.content.length === 0 && page.totalPages > 0 && page.number >= page.totalPages) {
          this.currentPage.set(page.totalPages - 1);
          this.loadFilteredItems(false);
          return;
        }
        this.filteredItems.set(page.content);
        this.totalPages.set(page.totalPages);
        this.totalFilteredCount.set(page.totalElements);
        this.currentPage.set(page.number);
        this.isFiltering.set(false);
      },
      error: () => {
        this.isFiltering.set(false);
        this.toastService.showError('Could not filter receipt items.', 'Filter Error');
      },
    });
  }

  ngOnInit(): void {
    const id = this.route.snapshot.paramMap.get('id');
    this.refundId.set(id);
    if (!id) {
      this.isLoading.set(false);
      this.loadError.set(true);
      return;
    }

    this.refundService.getById(id).subscribe({
      next: (data) => {
        this.refund.set(data);
        this.items.set(data.items ?? []);
        this.isLoading.set(false);
        this.loadFilteredItems();
        this.http
          .get<MissionDTO>(`${API_CONFIG.baseUrl}/api/v1/missions/${data.missionId}`, { withCredentials: true })
          .subscribe({
            next: (m) => {
              this.mission.set(m);
              this.editForm.updateValueAndValidity();
            },
          });
      },
      error: () => {
        this.isLoading.set(false);
        this.loadError.set(true);
      },
    });
    this.refundService.getCurrencyProfile(id).subscribe({
      next: (profile) => {
        const currency = profile.defaultCurrency?.trim().toUpperCase();
        if (!currency) return;
        if (!this.availableCurrencies.includes(currency)) {
          this.availableCurrencies = [...this.availableCurrencies, currency].sort();
        }
        this.defaultCurrency = currency;
      },
      error: (err) => {
        console.error('Failed to load mission currency:', err);
      },
    });
  }

  ngOnDestroy(): void { this.cancelEditOcr(); this.editConverter.reset(); this.resetEditReceiptState(); this.revokePreviewUrl(); }

  private toDateString(d: Date): string {
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  }

  isEditEuroAmountOverLimit(): boolean { return this.editConverter.isOverLimit(); }

  isEditConversionDateValid(): boolean {
    const dateStr = this.editConversionDate();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return false;
    const parsed = new Date(`${dateStr}T00:00:00`);
    return !isNaN(parsed.getTime()) && this.toDateString(parsed) === dateStr && dateStr <= this.editMaxConversionDate();
  }

  isEditDateOkForSave(): boolean { return this.editForeignCurrency() === 'EUR' || this.isEditConversionDateValid(); }

  onEditCurrencyChange(value: string): void {
    this.editConverter.lockedNote.set(null);
    this.editForeignCurrency.set(value || 'EUR');
    this.scheduleEditConvert(0);
  }
  onEditAmountChange(): void {
    this.editConverter.lockedNote.set(null);
    this.scheduleEditConvert(350);
  }
  onEditConversionDateChange(value: string): void {
    this.editConverter.lockedNote.set(null);
    this.editConversionDate.set(value);
    this.editConverter.deferCheck(() => this.scheduleEditConvert(0));
  }

  private scheduleEditConvert(delayMs: number): void {
    this.editConverter.schedule(
      Number(this.editForm.get('requestedAmount')?.value),
      this.editConversionDate(),
      this.isEditConversionDateValid(),
      delayMs
    );
  }

  convertEditToEur(): void {
    this.editConverter.convertNow(
      Number(this.editForm.get('requestedAmount')?.value),
      this.editConversionDate(),
      this.isEditConversionDateValid()
    );
  }

  openItemModal(item: RefundItemDTO): void {
    const id = this.refundId();
    this.cancelEditOcr();
    this.isEditOcrPrefilled.set(false);
    this.selectedItem.set(item);
    this.replacementFile.set(null);
    this.resetEditReceiptState();
    this.editConverter.reset(true, true);
    const cleanDesc = this.editConverter.splitDescription(item.description);
    const parsedConv = this.editConverter.parseLockedConversion();
    const maxDate = this.editMaxConversionDate();
    const itemDate = item.startsAt?.slice(0, 10);
    const convDate = itemDate && itemDate <= maxDate ? itemDate : maxDate;
    this.editConversionDate.set(convDate);

    if (parsedConv && parsedConv.originalCurrency !== 'EUR') {
      if (!this.availableCurrencies.includes(parsedConv.originalCurrency)) {
        this.availableCurrencies = [...this.availableCurrencies, parsedConv.originalCurrency].sort();
      }
      this.editForeignCurrency.set(parsedConv.originalCurrency);
      this.editConverter.applyPrefilled(
        parsedConv.originalCurrency,
        parsedConv.originalAmount,
        Number(item.requestedAmount),
        parsedConv.rate,
        convDate
      );
    } else {
      this.editForeignCurrency.set('EUR');
      this.editEuroEquivalent.set(Number(item.requestedAmount));
    }

    this.editForm.reset({
      category: item.category,
      subtype: item.subtype ?? null,
      itineraryFrom: item.itineraryFrom ?? '',
      itineraryTo: item.itineraryTo ?? '',
      startsAt: this.toInputDateTime(item.startsAt),
      endsAt: this.toInputDateTime(item.endsAt),
      requestedAmount: parsedConv ? parsedConv.originalAmount : Number(item.requestedAmount),
      isTraceable: item.isTraceable,
      description: cleanDesc,
    });
    this.updateFormValidators(item.category);
    if (!this.isDraft()) {
      this.editForm.disable();
    } else {
      this.editForm.enable();
    }
    this.revokePreviewUrl();
    this.receiptError.set(false);
    if (!id || !item.receiptFilePath) return;

    this.isReceiptLoading.set(true);
    this.refundService.downloadReceipt(id, item.id).subscribe({
      next: (blob) => {
        this.receiptBlob = blob;
        const fileURL = URL.createObjectURL(blob);
        this.receiptPreview.set({
          fileURL,
          isPdf: blob.type === 'application/pdf',
          filename: item.receiptOriginalFilename,
        });
        this.isReceiptLoading.set(false);
      },
      error: () => {
        this.isReceiptLoading.set(false);
        this.receiptError.set(true);
        this.toastService.showError('Could not load the receipt file.', 'Preview Error');
      },
    });
  }

  get currentSubtypes(): { value: ExpenseSubtype; label: string }[] {
    const cat = this.editForm.get('category')?.value as ExpenseCategory | null;
    return cat ? this.subtypeMap[cat] ?? [] : [];
  }

  private updateFormValidators(cat: ExpenseCategory): void {
    const [sub, from, to, end] = ['subtype', 'itineraryFrom', 'itineraryTo', 'endsAt'].map((k) => this.editForm.get(k));
    [sub, from, to, end].forEach((c) => c?.clearValidators());
    if (cat === ExpenseCategory.TRANSPORT) {
      [sub, from, to, end].forEach((c) => c?.setValidators([Validators.required]));
    } else if (cat === ExpenseCategory.ACCOMMODATION) {
      [sub, end].forEach((c) => c?.setValidators([Validators.required]));
    } else if (cat === ExpenseCategory.MEALS) {
      sub?.setValidators([Validators.required]);
    }
    [sub, from, to, end].forEach((c) => c?.updateValueAndValidity());
  }

  onEditCategoryChange(): void {
    const cat = this.editForm.get('category')?.value as ExpenseCategory;
    const options = this.subtypeMap[cat] ?? [];
    this.editForm.patchValue({
      subtype: cat === ExpenseCategory.OTHER ? null : options[0]?.value ?? null,
      itineraryFrom: cat === ExpenseCategory.TRANSPORT ? this.editForm.value.itineraryFrom : '',
      itineraryTo: cat === ExpenseCategory.TRANSPORT ? this.editForm.value.itineraryTo : '',
      endsAt: cat === ExpenseCategory.TRANSPORT || cat === ExpenseCategory.ACCOMMODATION ? this.editForm.value.endsAt : '',
    });
    this.updateFormValidators(cat);
  }

  private cancelEditOcr(): void {
    this.editAutofillSub?.unsubscribe();
    this.editAutofillSub = null;
    this.isEditAutofilling.set(false);
  }

  onReplaceReceipt(event: Event): void {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;

    const lowerName = file.name.toLowerCase();
    const isAllowed = RefundRequestComponent.ALLOWED_EXTENSIONS.some((ext) => lowerName.endsWith(ext));
    if (!isAllowed) {
      this.toastService.showError(
        'Unsupported file format. Only PDF, JPG, PNG, or WEBP files are allowed.',
        'Invalid File'
      );
      return;
    }

    if (file.size === 0) {
      this.toastService.showError('The selected file is empty.', 'Empty File');
      return;
    }

    if (file.size > RefundRequestComponent.MAX_FILE_SIZE_BYTES) {
      this.toastService.showError('File size exceeds the 10MB limit.', 'File Too Large');
      return;
    }

    this.cancelEditOcr();
    this.isEditOcrPrefilled.set(false);
    this.replacementFile.set(file);
    this.resetEditReceiptState();
    this.revokePreviewUrl();
    this.receiptError.set(false);
    const fileURL = URL.createObjectURL(file);
    this.receiptPreview.set({
      fileURL,
      isPdf: lowerName.endsWith('.pdf') || file.type === 'application/pdf',
      filename: file.name,
    });

    this.triggerEditOcrExtraction(file);
  }

  private triggerEditOcrExtraction(file: File): void {
    const refundId = this.refundId();
    if (!refundId) return;

    this.isEditAutofilling.set(true);
    this.receiptRotation.set(0);
    this.lastEditAutofillRotation.set(0);
    this.editAutofillSub = this.refundService.extractReceipt(refundId, file, 0).subscribe({
      next: (dto: ReceiptAutocompleteDTO) => {
        this.editAutofillSub = null;
        this.isEditAutofilling.set(false);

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

        if (!hasExtractedFields) {
          if (dto.warnings?.length) {
            console.warn('AI receipt extraction returned warnings:', dto.warnings);
          }
          const warningDetails = dto.warnings?.length ? ` ${dto.warnings.join(' ')}` : '';
          this.toastService.showWarning(
            `Could not identify expense details on the receipt.${warningDetails} Please fill the fields manually.`,
            'AI Auto-Fill'
          );
          return;
        }

        this.applyOcrToEditForm(dto);
        this.toastService.showSuccess(
          'Receipt analyzed with AI. Fields have been pre-filled.',
          'AI Auto-Fill'
        );
      },
      error: (err) => {
        this.editAutofillSub = null;
        this.isEditAutofilling.set(false);
        console.warn('AI receipt extraction skipped/failed:', err);
        const detail = err?.error?.detail;
        const errorDetails = typeof detail === 'string'
          ? ` ${detail}`
          : typeof err?.message === 'string'
            ? ` ${err.message}`
            : '';
        this.toastService.showWarning(
          `Receipt analysis failed.${errorDetails} Please fill the fields manually.`,
          'AI Auto-Fill'
        );
      },
    });
  }

  private applyOcrToEditForm(dto: ReceiptAutocompleteDTO): void {
    this.editConverter.reset(true, true);

    if (dto.currency) {
      const currency = dto.currency.toUpperCase();
      if (!this.availableCurrencies.includes(currency)) {
        this.availableCurrencies = [...this.availableCurrencies, currency].sort();
      }
      this.editForeignCurrency.set(currency);
    } else {
      this.editForeignCurrency.set(this.defaultCurrency);
    }

    const currentCategory = this.editForm.get('category')?.value as ExpenseCategory;
    const nextCategory = dto.category ?? currentCategory;
    const subtypeOptions = this.subtypeMap[nextCategory] ?? [];
    const defaultSubtype = nextCategory === ExpenseCategory.OTHER ? null : subtypeOptions[0]?.value ?? null;
    const extractedSubtypeValid = dto.subtype && subtypeOptions.some((o) => o.value === dto.subtype)
      ? dto.subtype
      : null;
    const nextSubtype = dto.category
      ? (extractedSubtypeValid ?? defaultSubtype)
      : (extractedSubtypeValid ?? this.editForm.get('subtype')?.value ?? defaultSubtype);

    const descriptionParts = [dto.merchant, dto.description].filter(Boolean);
    const description = descriptionParts.length > 0 ? descriptionParts.join(' - ').slice(0, 255) : '';

    this.editForm.patchValue({
      category: nextCategory,
      subtype: nextSubtype,
      itineraryFrom: nextCategory === ExpenseCategory.TRANSPORT ? (dto.itineraryFrom ?? '') : '',
      itineraryTo: nextCategory === ExpenseCategory.TRANSPORT ? (dto.itineraryTo ?? '') : '',
      startsAt: this.toInputDateTime(dto.startsAt),
      endsAt:
        nextCategory === ExpenseCategory.TRANSPORT || nextCategory === ExpenseCategory.ACCOMMODATION
          ? this.toInputDateTime(dto.endsAt)
          : '',
      requestedAmount: dto.amount ?? null,
      description,
    });
    this.updateFormValidators(nextCategory);

    const maxDate = this.editMaxConversionDate();
    if (dto.issuedDate) {
      this.editConversionDate.set(dto.issuedDate);
    } else if (dto.startsAt) {
      const startDay = dto.startsAt.slice(0, 10);
      this.editConversionDate.set(startDay <= maxDate ? startDay : maxDate);
    }

    if (dto.convertedAmountEur && dto.exchangeRate) {
      this.editConverter.applyPrefilled(
        dto.currency?.toUpperCase() ?? 'EUR',
        dto.amount ?? 0,
        dto.convertedAmountEur,
        dto.exchangeRate,
        dto.issuedDate ?? this.editConversionDate()
      );
    } else {
      this.scheduleEditConvert(0);
    }

    this.isEditOcrPrefilled.set(true);
    this.editForm.markAllAsTouched();
    this.editForm.updateValueAndValidity();
  }

  private formatToIso(val?: string | null): string | null {
    if (!val) return null;
    const trimmed = val.trim();
    return trimmed.length === 16 ? `${trimmed}:00` : (trimmed || null);
  }

  private isOutsideMission(val: string | null): boolean {
    const m = this.mission();
    if (!val || !m?.startsAt || !m?.endsAt) return false;
    const date = new Date(val);
    const missionStart = new Date(m.startsAt);
    const missionEnd = new Date(m.endsAt);
    missionStart.setSeconds(0, 0);
    missionEnd.setSeconds(59, 999);
    return date < missionStart || date > missionEnd;
  }

  private dateConsistencyValidator(): ValidatorFn {
    return (group: AbstractControl): ValidationErrors | null => {
      const errors: ValidationErrors = {};
      const category = group.get('category')?.value as ExpenseCategory;
      const startsAt = group.get('startsAt')?.value as string | null;
      const endsAt = group.get('endsAt')?.value as string | null;

      if (this.isOutsideMission(startsAt)) {
        errors['startOutsideMission'] = true;
      }
      if (category === ExpenseCategory.TRANSPORT || category === ExpenseCategory.ACCOMMODATION) {
        if (this.isOutsideMission(endsAt)) {
          errors['endOutsideMission'] = true;
        }
        if (startsAt && endsAt && new Date(endsAt) <= new Date(startsAt)) {
          errors['endBeforeStart'] = true;
        }
      }
      return Object.keys(errors).length > 0 ? errors : null;
    };
  }

  saveItemChanges(): void {
    const current = this.selectedItem();
    const refundId = this.refundId();
    if (
      !current || !refundId || this.editForm.invalid || this.isSaving() || this.isEditAutofilling() || !this.isDraft() ||
      !this.isEditDateOkForSave() || this.isEditEuroAmountOverLimit() ||
      (this.editForeignCurrency() !== 'EUR' && (this.editConverter.hasPendingConversion() || this.editEuroEquivalent() == null))
    ) {
      this.editForm.markAllAsTouched();
      return;
    }

    const v = this.editForm.value;
    const cat = v.category as ExpenseCategory;
    const startsAt = this.formatToIso(v.startsAt);
    const endsAt = cat === ExpenseCategory.TRANSPORT || cat === ExpenseCategory.ACCOMMODATION ? this.formatToIso(v.endsAt) : null;
    const payload: RefundItemUpdatePayload = {
      category: cat,
      subtype: cat === ExpenseCategory.OTHER ? null : v.subtype,
      itineraryFrom: cat === ExpenseCategory.TRANSPORT ? v.itineraryFrom?.trim() || null : null,
      itineraryTo: cat === ExpenseCategory.TRANSPORT ? v.itineraryTo?.trim() || null : null,
      startsAt: startsAt ?? undefined,
      endsAt,
      requestedAmount: this.editForeignCurrency() === 'EUR' ? Number(v.requestedAmount) : Number(this.editEuroEquivalent()),
      currency: 'EUR',
      isTraceable: Boolean(v.isTraceable),
      description: this.editConverter.appendNote(String(v.description)),
      receiptRotation: this.receiptRotation() || undefined,
    };

    this.isSaving.set(true);

    const execute = () => {
      this.refundService.updateRefundItem(refundId, current.id, payload).subscribe({
        next: (updatedItem) => {
          this.items.update((list) => list.map((it) => (it.id === updatedItem.id ? updatedItem : it)));
          this.loadFilteredItems();
          this.toastService.showSuccess('Expense item updated successfully.', 'Saved');
          this.closeItemModal();
        },
        error: (err) => {
          this.isSaving.set(false);
          this.toastService.showError(err?.error?.message ?? 'Could not save expense item changes.', 'Save Error');
        },
      });
    };

    const newReceipt = this.replacementFile();
    if (newReceipt) {
      this.refundService.uploadReceipt(refundId, newReceipt).subscribe({
        next: (up) => { payload.receiptFilePath = up.receiptFilePath; payload.receiptOriginalFilename = up.receiptOriginalFilename; execute(); },
        error: () => { this.isSaving.set(false); this.toastService.showError('Could not upload the new receipt file.', 'Upload Error'); },
      });
    } else {
      execute();
    }
  }

  closeItemModal(): void {
    this.cancelEditOcr();
    this.isEditOcrPrefilled.set(false);
    this.editConverter.reset(true, true);
    this.resetEditReceiptState();
    this.selectedItem.set(null);
    this.isReceiptLoading.set(false);
    this.isSaving.set(false);
    this.receiptError.set(false);
    this.replacementFile.set(null);
    this.revokePreviewUrl();
  }

  private resetEditReceiptState(): void {
    this.editAutofillSub?.unsubscribe();
    this.editAutofillSub = null;
    this.isEditAutofilling.set(false);
    this.receiptRotation.set(0);
    this.lastEditAutofillRotation.set(null);
    this.receiptBlob = null;
  }

  rerunEditAutofill(): void {
    const refundId = this.refundId();
    const item = this.selectedItem();
    const blob = this.replacementFile() ?? this.receiptBlob;
    if (!refundId || !item || !blob || !this.isDraft() || this.isEditAutofilling()) return;

    const file = blob instanceof File
      ? blob
      : new File([blob], item.receiptOriginalFilename, { type: blob.type });
    const rotation = this.receiptRotation();
    this.isEditAutofilling.set(true);
    this.lastEditAutofillRotation.set(rotation);
    this.editAutofillSub = this.refundService.extractReceipt(refundId, file, rotation).subscribe({
      next: (dto) => {
        this.isEditAutofilling.set(false);
        const { patch, currency, hasExtractedFields } = mapReceiptAutofill(dto);
        if (!hasExtractedFields) {
          this.toastService.showWarning(autofillNoFieldsMessage(dto), 'AI Auto-Fill');
          return;
        }

        if (patch.category && patch.category !== this.editForm.value.category) {
          this.editForm.patchValue({ category: patch.category });
          this.onEditCategoryChange();
        }
        const cat = this.editForm.value.category as ExpenseCategory;
        const hasEnd = cat === ExpenseCategory.TRANSPORT || cat === ExpenseCategory.ACCOMMODATION;
        this.editForm.patchValue({
          ...(patch.subtype && cat !== ExpenseCategory.OTHER ? { subtype: patch.subtype } : {}),
          ...(cat === ExpenseCategory.TRANSPORT && patch.itineraryFrom ? { itineraryFrom: patch.itineraryFrom } : {}),
          ...(cat === ExpenseCategory.TRANSPORT && patch.itineraryTo ? { itineraryTo: patch.itineraryTo } : {}),
          ...(patch.startsAt ? { startsAt: this.toInputDateTime(patch.startsAt) } : {}),
          ...(hasEnd && patch.endsAt ? { endsAt: this.toInputDateTime(patch.endsAt) } : {}),
          ...(patch.requestedAmount != null ? { requestedAmount: patch.requestedAmount } : {}),
          ...(patch.description ? { description: patch.description } : {}),
        });
        this.editForm.markAllAsTouched();

        if (currency) {
          if (!this.availableCurrencies.includes(currency)) this.availableCurrencies.push(currency);
          this.editForeignCurrency.set(currency);
        }
        const issued = patch.issuedDate ?? patch.startsAt?.slice(0, 10);
        if (issued && issued <= this.editMaxConversionDate()) this.editConversionDate.set(issued);
        const foreign = this.editForeignCurrency();
        if (patch.requestedAmount != null || currency || issued || foreign !== 'EUR') {
          this.editConverter.lockedNote.set(null);
        }

        if (foreign !== 'EUR' && dto.convertedAmountEur && dto.exchangeRate && dto.amount != null) {
          this.editConverter.applyPrefilled(foreign, dto.amount, dto.convertedAmountEur, dto.exchangeRate, dto.issuedDate);
        } else {
          this.scheduleEditConvert(0);
        }
        this.toastService.showSuccess('Receipt analyzed with AI. Review the updated fields before saving.', 'AI Auto-Fill');
      },
      error: (err) => {
        this.isEditAutofilling.set(false);
        this.toastService.showWarning(autofillErrorMessage(err), 'AI Auto-Fill');
      },
    });
  }

  private revokePreviewUrl(): void {
    const current = this.receiptPreview();
    if (current) URL.revokeObjectURL(current.fileURL);
    this.receiptPreview.set(null);
  }

  private toInputDateTime(val?: string | null): string {
    return val ? val.slice(0, 16) : '';
  }

  isCategorySelected(cat: ExpenseCategory): boolean {
    return this.selectedCategories().has(cat);
  }

  toggleCategory(cat: ExpenseCategory): void {
    this.selectedCategories.update((prev) => {
      const next = new Set(prev);
      if (next.has(cat)) next.delete(cat);
      else next.add(cat);
      return next;
    });
    this.loadFilteredItems(true);
  }

  setPriceSort(order: string): void {
    this.priceSort.set(order === 'asc' || order === 'desc' ? order : 'none');
    this.loadFilteredItems(true);
  }

  resetFilters(): void {
    this.selectedCategories.set(new Set(this.categories));
    this.priceSort.set('none');
    this.loadFilteredItems(true);
  }

  openConfirmSubmit(): void {
    if (!this.isMissionEnded() || this.items().length === 0 || this.isSubmitting() || !this.isDraft()) {
      return;
    }
    this.confirmSubmitOpen.set(true);
  }

  submitRefund(): void {
    this.confirmSubmitOpen.set(false);
    const ref = this.refund();
    if (!ref || !this.isMissionEnded() || this.items().length === 0 || this.isSubmitting() || !this.isDraft() || this.hasItemsPendingReview()) {
      return;
    }
    this.isSubmitting.set(true);
    this.refundService.submitRefundRequest(ref.id).subscribe({
      next: (updatedRefund) => {
        this.isSubmitting.set(false);
        this.refund.set(updatedRefund);
        this.toastService.showSuccess('Refund request submitted successfully.', 'Submitted');
        this.router.navigate(['/missionreview'], { queryParams: { view: 'requester' } });
      },
      error: (err) => {
        this.isSubmitting.set(false);
        this.toastService.showError(
          err?.error?.message ?? 'Failed to submit refund request.',
          'Error'
        );
      },
    });
  }

  readonly itemToDelete = signal<RefundItemDTO | null>(null);

  deleteItem(item: RefundItemDTO, event: Event): void {
    event.stopPropagation();
    if (!this.refundId() || !this.isDraft()) return;
    this.itemToDelete.set(item);
  }

  cancelDelete(): void { this.itemToDelete.set(null); }

  confirmDelete(): void {
    const item = this.itemToDelete();
    const id = this.refundId();
    if (!item || !id || !this.isDraft()) return;
    this.itemToDelete.set(null);
    this.refundService.deleteRefundItem(id, item.id).subscribe({
      next: () => {
        this.items.update((list) => list.filter((it) => it.id !== item.id));
        if (this.selectedItem()?.id === item.id) this.closeItemModal();
        this.loadFilteredItems();
        this.toastService.showSuccess('Expense item removed.', 'Deleted');
      },
      error: () => this.toastService.showError('Could not delete expense item.', 'Delete Error'),
    });
  }

  goBack(): void {
    const missionId = this.mission()?.id ?? this.refund()?.missionId;
    if (missionId) {
      this.router.navigate(['/missionreview'], { queryParams: { view: 'requester', missionId } });
    } else if (window.history.length > 1) {
      this.location.back();
    } else {
      this.router.navigate(['/home']);
    }
  }

  readonly addModalMode = signal<'single' | 'multiple' | null>(null);
  openAddModal(mode: 'single' | 'multiple' = 'single'): void { this.addModalMode.set(mode); }
  setAddModalMode(mode: 'single' | 'multiple'): void { this.addModalMode.set(mode); }
  closeAddModal(): void { this.addModalMode.set(null); }
  onItemAdded(item: RefundItemDTO): void {
    this.items.update((current) => [...current, item]);
    this.closeAddModal();
    this.loadFilteredItems();
  }

  onBatchItemsAdded(newItems: RefundItemDTO[]): void {
    this.items.update((current) => [...current, ...newItems]);
    this.closeAddModal();
    this.loadFilteredItems(true);
  }

  formatCategory(cat: ExpenseCategory): string {
    const labels: Record<ExpenseCategory, string> = {
      [ExpenseCategory.TRANSPORT]: 'Transport', [ExpenseCategory.ACCOMMODATION]: 'Accommodation',
      [ExpenseCategory.MEALS]: 'Meals', [ExpenseCategory.OTHER]: 'Other',
    };
    return labels[cat] ?? cat;
  }
}
