import {
  Component,
  EventEmitter,
  Input,
  OnChanges,
  OnDestroy,
  OnInit,
  Output,
  SimpleChanges,
  computed,
  inject,
  signal,
} from '@angular/core';
import { CommonModule } from '@angular/common';
import {
  AbstractControl,
  FormBuilder,
  FormGroup,
  ReactiveFormsModule,
  ValidationErrors,
  ValidatorFn,
  Validators,
} from '@angular/forms';
import { Subscription, distinctUntilChanged, map, of, switchMap } from 'rxjs';

import {
  AVAILABLE_CURRENCIES,
  ExpenseCategory,
  ExpenseSubtype,
  MAX_EXPENSE_AMOUNT_EUR,
  MissionDTO,
  OcrOriginalPayload,
  ReceiptAutocompleteDTO,
  RefundItemCreatePayload,
  RefundItemDTO,
  RefundReceiptUploadDTO,
} from '../../../../core/models';
import { MissionService } from '../../../../services/mission.service';
import { RefundService } from '../../../../services/refund.service';
import { ToastService } from '../../../../services/toast.service';
import { AuthService } from '../../../../services/auth.service';
import { CurrencyConverter } from '../../currency-converter';
import { ReceiptViewer } from '../../../../components/receipt-viewer/receipt-viewer';
import { FavouriteMoneyPipe } from '../../../../pipes/favourite-money.pipe';
import { autofillErrorMessage, autofillNoFieldsMessage, mapReceiptAutofill } from '../../receipt-autofill';

interface SubtypeOption {
  value: ExpenseSubtype;
  label: string;
}

function noWhitespaceValidator(): ValidatorFn {
  return (control: AbstractControl): ValidationErrors | null => {
    const value = control.value;
    if (typeof value === 'string' && value.length > 0 && value.trim().length === 0) {
      return { whitespace: true };
    }
    return null;
  };
}

@Component({
  selector: 'app-add-refund-item-modal',
  standalone: true,
  imports: [CommonModule, FavouriteMoneyPipe, ReactiveFormsModule, ReceiptViewer],
  templateUrl: './add-refund-item-modal.html',
  styleUrl: './add-refund-item-modal.scss',
})
export class AddRefundItemModal implements OnInit, OnChanges, OnDestroy {
  @Input({ required: true }) refundId!: string;
  @Input() missionStartsAt: string | null = null;
  @Input() missionEndsAt: string | null = null;
  @Input() embedded = false;
  @Output() itemCreated = new EventEmitter<RefundItemDTO>();
  @Output() closed = new EventEmitter<void>();

  private fb = inject(FormBuilder);
  private refundService = inject(RefundService);
  private missionService = inject(MissionService);
  private toastService = inject(ToastService);
  private authService = inject(AuthService);

  ExpenseCategory = ExpenseCategory;
  ExpenseSubtype = ExpenseSubtype;

  // Stato upload e preview
  selectedFile = signal<File | null>(null);
  isUploading = signal(false);
  uploadError = signal<string | null>(null);
  uploadedReceipt = signal<RefundReceiptUploadDTO | null>(null);
  previewUrl = signal<string | null>(null);
  pdfFileUrl = signal<string | null>(null);
  private rawPdfUrl: string | null = null;
  isPdf = signal(false);
  isDragging = signal(false);
  isSubmitting = signal(false);

  readonly converter = new CurrencyConverter(this.refundService);
  readonly isConvertingCurrency = this.converter.isConverting;
  readonly conversionError = this.converter.error;
  readonly conversionInfo = this.converter.conversionInfo;
  readonly foreignCurrency = this.converter.currency;
  readonly euroEquivalent = this.converter.euroEquivalent;
  readonly favouriteCurrency =
    this.authService.getUser()?.favouriteCurrency?.trim().toUpperCase() || 'EUR';
  private defaultCurrency = this.favouriteCurrency;
  private hasExplicitCurrencySelection = false;
  availableCurrencies = [...AVAILABLE_CURRENCIES];
  isOcrPrefilled = signal(false);
  isExtractingOcr = signal(false);
  ocrRawText = signal<string | null>(null);
  private uploadSub: Subscription | null = null;
  private ocrSnapshot: { value: any; amountEur: number | null } | null = null;
  receiptRotation = signal(0);
  private lastAutofillRotation = signal<number | null>(null);
  readonly isAutofillOutdated = computed(() => {
    const last = this.lastAutofillRotation();
    return last !== null && last !== this.receiptRotation() && !this.isExtractingOcr();
  });
  private ocrSubscription: Subscription | null = null;
  minDateTime = signal<string | null>(null);
  maxDateTime = signal<string | null>(null);
  maxIssuedDate = signal<string | null>(null);
  missionPeriodLabel = signal<string>('');
  form!: FormGroup;

  readonly transportSubtypes: SubtypeOption[] = [
    { value: ExpenseSubtype.TRAIN, label: 'Train' },
    { value: ExpenseSubtype.PLANE, label: 'Plane' },
    { value: ExpenseSubtype.SHIP, label: 'Ship / Ferry' },
    { value: ExpenseSubtype.PUBLIC_TRANSPORT, label: 'Public Transit' },
    { value: ExpenseSubtype.TAXI_RENTAL, label: 'Taxi / Car Rental' },
    { value: ExpenseSubtype.OWN_VEHICLE, label: 'Personal Vehicle' },
  ];

  readonly accommodationSubtypes: SubtypeOption[] = [
    { value: ExpenseSubtype.ACCOMMODATION_EXPENSE, label: 'Accommodation Expense' },
    { value: ExpenseSubtype.OTHER_ACCOMMODATION_EXPENSE, label: 'Other Accommodation Expense' },
  ];

  readonly mealsSubtypes: SubtypeOption[] = [
    { value: ExpenseSubtype.MEALS_EXPENSE, label: 'Meal' },
    { value: ExpenseSubtype.OTHER_MEALS_EXPENSE, label: 'Other Meals' },
  ];

  currentSubtypes = signal<SubtypeOption[]>(this.transportSubtypes);

  ngOnInit(): void {
    this.updateMissionBounds();
    this.foreignCurrency.set(this.defaultCurrency);
    this.initForm();
    this.setupCategoryChangeListener();
    this.setupIssuedDateChangeListener();
    this.loadMissionBounds();
    this.loadCurrencyProfile();
  }

  ngOnDestroy(): void {
    this.cancelPendingRequests();
    this.converter.reset();
    this.cancelOcr();
    this.cleanPreviews();
  }

  ngOnChanges(changes: SimpleChanges): void {
    if (changes['missionStartsAt'] || changes['missionEndsAt']) {
      this.updateMissionBounds();
      this.form?.updateValueAndValidity();
    }
  }

  private loadMissionBounds(): void {
    if (this.missionStartsAt && this.missionEndsAt) {
      this.updateMissionBounds();
      return;
    }
    if (!this.refundId) {
      return;
    }
    this.refundService
      .getById(this.refundId)
      .pipe(
        switchMap((refund) => {
          if (!refund?.missionId) {
            return of(null);
          }
          return this.missionService.getMySentMissions({}, 100).pipe(
            map((page) => {
              const missions: MissionDTO[] =
                (page as { items?: MissionDTO[]; content?: MissionDTO[] })?.items ??
                (page as { items?: MissionDTO[]; content?: MissionDTO[] })?.content ??
                [];
              return missions.find((m) => m.id === refund.missionId) ?? null;
            })
          );
        })
      )
      .subscribe({
        next: (mission) => {
          if (mission?.startsAt && mission?.endsAt) {
            this.missionStartsAt = mission.startsAt;
            this.missionEndsAt = mission.endsAt;
            this.updateMissionBounds();
            this.form?.updateValueAndValidity();
          }
        },
        error: (err) => {
          console.error('Failed to load mission dates:', err);
        },
      });
  }

  private loadCurrencyProfile(): void {
    if (!this.refundId) {
      return;
    }
    this.refundService.getCurrencyProfile(this.refundId).subscribe({
      next: (profile) => {
        const currency = profile.defaultCurrency?.trim().toUpperCase();
        if (!currency) {
          return;
        }
        this.defaultCurrency = currency;
        if (!this.availableCurrencies.includes(currency)) {
          this.availableCurrencies = [...this.availableCurrencies, currency].sort();
        }
        if (this.hasExplicitCurrencySelection) {
          return;
        }
        this.foreignCurrency.set(currency);
        this.scheduleAutoConvert(0);
      },
      error: (err) => {
        console.error('Failed to load mission currency:', err);
      },
    });
  }

  private updateMissionBounds(): void {
    if (!this.missionStartsAt || !this.missionEndsAt) {
      this.minDateTime.set(null);
      this.maxDateTime.set(null);
      this.maxIssuedDate.set(null);
      this.missionPeriodLabel.set('');
      return;
    }
    const start = new Date(this.missionStartsAt);
    const end = new Date(this.missionEndsAt);
    if (isNaN(start.getTime()) || isNaN(end.getTime())) {
      this.minDateTime.set(null);
      this.maxDateTime.set(null);
      this.maxIssuedDate.set(null);
      this.missionPeriodLabel.set('');
      return;
    }
    this.minDateTime.set(this.toDateTimeLocalString(start));
    this.maxDateTime.set(this.toDateTimeLocalString(end));
    this.maxIssuedDate.set(this.toDateTimeLocalString(end).slice(0, 10));
    const startStr = start.toLocaleString([], { dateStyle: 'short', timeStyle: 'short' });
    const endStr = end.toLocaleString([], { dateStyle: 'short', timeStyle: 'short' });
    this.missionPeriodLabel.set(`${startStr} – ${endStr}`);
  }

  private toDateTimeLocalString(date: Date): string {
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
  }

  private toDateInputString(date: Date): string {
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  }

  readonly maxExpenseAmountEur = MAX_EXPENSE_AMOUNT_EUR;

  isEuroAmountOverLimit(): boolean { return this.converter.isOverLimit(); }

  isReceiptIssuedDateValid(): boolean {
    const control = this.form?.get('issuedDate');
    const issuedDate = control?.value;
    if (
      !control ||
      control.invalid ||
      typeof issuedDate !== 'string' ||
      !/^\d{4}-\d{2}-\d{2}$/.test(issuedDate)
    ) {
      return false;
    }

    const parsedDate = new Date(`${issuedDate}T00:00:00`);
    if (isNaN(parsedDate.getTime()) || this.toDateInputString(parsedDate) !== issuedDate) {
      return false;
    }

    const maxIssuedDate = this.maxIssuedDate();
    return (
      issuedDate <= this.toDateInputString(new Date()) &&
      (!maxIssuedDate || issuedDate <= maxIssuedDate) &&
      !this.form.hasError('issuedInFuture') &&
      !this.form.hasError('issuedOutsideMission')
    );
  }

  private initForm(): void {
    this.form = this.fb.group(
      {
        category: [ExpenseCategory.TRANSPORT, Validators.required],
        subtype: [ExpenseSubtype.TRAIN, Validators.required],
        issuedDate: ['', Validators.required],
        itineraryFrom: ['', [Validators.required, noWhitespaceValidator(), Validators.maxLength(255)]],
        itineraryTo: ['', [Validators.required, noWhitespaceValidator(), Validators.maxLength(255)]],
        startsAt: ['', Validators.required],
        endsAt: ['', Validators.required],
        requestedAmount: [
          null,
          [Validators.required, Validators.min(0.01)],
        ],
        currency: ['EUR', [Validators.required, Validators.minLength(3), Validators.maxLength(3)]],
        isTraceable: [true],
        description: ['', [Validators.required, noWhitespaceValidator(), Validators.maxLength(255)]],
      },
      { validators: [this.crossFieldConsistencyValidator()] }
    );
  }

  private crossFieldConsistencyValidator(): ValidatorFn {
    return (group: AbstractControl): ValidationErrors | null => {
      const errors: ValidationErrors = {};
      const now = new Date();
      const category = group.get('category')?.value as ExpenseCategory;
      const startsAt = group.get('startsAt')?.value as string;
      const endsAt = group.get('endsAt')?.value as string;
      const issuedDate = group.get('issuedDate')?.value as string;
      const from = (group.get('itineraryFrom')?.value as string | null)?.trim().toLowerCase();
      const to = (group.get('itineraryTo')?.value as string | null)?.trim().toLowerCase();
      const startDate = startsAt ? new Date(startsAt) : null;
      const endDate = endsAt ? new Date(endsAt) : null;
      let missionStart: Date | null = null;
      let missionEnd: Date | null = null;
      if (this.missionStartsAt && this.missionEndsAt) {
        const parsedStart = new Date(this.missionStartsAt);
        const parsedEnd = new Date(this.missionEndsAt);
        if (!isNaN(parsedStart.getTime()) && !isNaN(parsedEnd.getTime())) {
          parsedStart.setSeconds(0, 0);
          parsedEnd.setSeconds(59, 999);
          missionStart = parsedStart;
          missionEnd = parsedEnd;
        }
      }
      if (startDate && !isNaN(startDate.getTime())) {
        if (startDate > now) {
          errors['startInFuture'] = true;
        }
        if (missionStart && missionEnd && (startDate < missionStart || startDate > missionEnd)) {
          errors['startOutsideMission'] = true;
        }
      }
      if (issuedDate) {
        if (issuedDate > this.toDateInputString(now)) {
          errors['issuedInFuture'] = true;
        }
        const maxIssuedDate = this.maxIssuedDate();
        if (
          (maxIssuedDate && issuedDate > maxIssuedDate)
        ) {
          errors['issuedOutsideMission'] = true;
        }
      }
      if (
        (category === ExpenseCategory.TRANSPORT || category === ExpenseCategory.ACCOMMODATION) &&
        endDate &&
        !isNaN(endDate.getTime())
      ) {
        if (endDate > now) {
          errors['endInFuture'] = true;
        }
        if (missionStart && missionEnd && (endDate < missionStart || endDate > missionEnd)) {
          errors['endOutsideMission'] = true;
        }
        if (startDate && !isNaN(startDate.getTime()) && endDate <= startDate) {
          errors['endBeforeStart'] = true;
        }
      }
      if (category === ExpenseCategory.TRANSPORT && from && to && from === to) {
        errors['sameLocation'] = true;
      }
      return Object.keys(errors).length > 0 ? errors : null;
    };
  }

  populateFromOcr(data: Partial<RefundItemCreatePayload>): void {
    if (data.currency) {
      const currency = data.currency.toUpperCase();
      if (!this.availableCurrencies.includes(currency)) {
        this.availableCurrencies = [...this.availableCurrencies, currency].sort();
      }
      this.hasExplicitCurrencySelection = true;
      this.foreignCurrency.set(currency);
    } else if (!this.hasExplicitCurrencySelection) {
      this.foreignCurrency.set(this.defaultCurrency);
    }
    if (data.category) {
      this.form.get('category')?.setValue(data.category);
    }
    this.form.patchValue({
      subtype: data.subtype ?? this.form.get('subtype')?.value,
      itineraryFrom: data.itineraryFrom ?? '',
      itineraryTo: data.itineraryTo ?? '',
      startsAt: data.startsAt ?? '',
      endsAt: data.endsAt ?? '',
      issuedDate: data.issuedDate ?? '',
      requestedAmount: data.requestedAmount ?? null,
      currency: 'EUR',
      isTraceable: data.isTraceable ?? true,
      description: data.description ?? '',
    });
    this.isOcrPrefilled.set(true);
    this.form.markAllAsTouched();
    this.form.updateValueAndValidity();
  }

  private setupCategoryChangeListener(): void {
    this.form.get('category')?.valueChanges.subscribe((category: ExpenseCategory) => {
      this.updateCategoryValidators(category);
    });
  }

  private setupIssuedDateChangeListener(): void {
    this.form
      .get('issuedDate')
      ?.valueChanges.pipe(distinctUntilChanged())
      .subscribe(() => this.converter.deferCheck(() => this.scheduleAutoConvert(0)));
  }

  private updateCategoryValidators(category: ExpenseCategory): void {
    const subtypeCtrl = this.form.get('subtype')!;
    const fromCtrl = this.form.get('itineraryFrom')!;
    const toCtrl = this.form.get('itineraryTo')!;
    const endsAtCtrl = this.form.get('endsAt')!;

    if (category === ExpenseCategory.TRANSPORT) {
      this.currentSubtypes.set(this.transportSubtypes);
      subtypeCtrl.setValidators([Validators.required]);
      subtypeCtrl.setValue(ExpenseSubtype.TRAIN);

      fromCtrl.setValidators([Validators.required, noWhitespaceValidator(), Validators.maxLength(255)]);
      toCtrl.setValidators([Validators.required, noWhitespaceValidator(), Validators.maxLength(255)]);

      endsAtCtrl.setValidators([Validators.required]);
    } else if (category === ExpenseCategory.ACCOMMODATION) {
      this.currentSubtypes.set(this.accommodationSubtypes);
      subtypeCtrl.setValidators([Validators.required]);
      subtypeCtrl.setValue(ExpenseSubtype.ACCOMMODATION_EXPENSE);

      fromCtrl.clearValidators();
      fromCtrl.setValue('');
      toCtrl.clearValidators();
      toCtrl.setValue('');

      endsAtCtrl.setValidators([Validators.required]);
    } else if (category === ExpenseCategory.MEALS) {
      this.currentSubtypes.set(this.mealsSubtypes);
      subtypeCtrl.setValidators([Validators.required]);
      subtypeCtrl.setValue(ExpenseSubtype.MEALS_EXPENSE);

      fromCtrl.clearValidators();
      fromCtrl.setValue('');
      toCtrl.clearValidators();
      toCtrl.setValue('');

      endsAtCtrl.clearValidators();
      endsAtCtrl.setValue('');
    } else if (category === ExpenseCategory.OTHER) {
      this.currentSubtypes.set([]);
      subtypeCtrl.clearValidators();
      subtypeCtrl.setValue(null);

      fromCtrl.clearValidators();
      fromCtrl.setValue('');
      toCtrl.clearValidators();
      toCtrl.setValue('');

      endsAtCtrl.clearValidators();
      endsAtCtrl.setValue('');
    }

    subtypeCtrl.updateValueAndValidity();
    fromCtrl.updateValueAndValidity();
    toCtrl.updateValueAndValidity();
    endsAtCtrl.updateValueAndValidity();
    this.form.updateValueAndValidity();
  }

  //Gestione Drag & Drop e Upload File

  onDragOver(event: DragEvent): void {
    event.preventDefault();
    event.stopPropagation();
    this.isDragging.set(true);
  }

  onDragLeave(event: DragEvent): void {
    event.preventDefault();
    event.stopPropagation();
    this.isDragging.set(false);
  }

  onDrop(event: DragEvent): void {
    event.preventDefault();
    event.stopPropagation();
    this.isDragging.set(false);

    const files = event.dataTransfer?.files;
    if (files && files.length > 0) {
      this.handleFileSelected(files[0]);
    }
  }

  private static readonly MAX_FILE_SIZE_BYTES = 10 * 1024 * 1024; // 10 MB

  onFileInputChange(event: Event): void {
    const input = event.target as HTMLInputElement;
    if (input.files && input.files.length > 0) {
      this.handleFileSelected(input.files[0]);
      input.value = '';
    }
  }

  private handleFileSelected(file: File): void {
    const allowedExtensions = ['.pdf', '.jpg', '.jpeg', '.png', '.webp'];
    const fileName = file.name.toLowerCase();
    const isAllowed = allowedExtensions.some((ext) => fileName.endsWith(ext));

    if (!isAllowed) {
      this.uploadError.set('Unsupported file format. Only PDF, JPG, PNG, or WEBP files are allowed.');
      this.toastService.showError(this.uploadError()!, 'Invalid File');
      return;
    }

    if (file.size === 0) {
      this.uploadError.set('The selected file is empty.');
      this.toastService.showError(this.uploadError()!, 'Empty File');
      return;
    }

    if (file.size > AddRefundItemModal.MAX_FILE_SIZE_BYTES) {
      this.uploadError.set('File size exceeds the 10MB limit.');
      this.toastService.showError(this.uploadError()!, 'File Too Large');
      return;
    }

    this.cancelPendingRequests();
    this.uploadedReceipt.set(null);
    this.resetFormForNewReceipt();
    this.cleanPreviews();
    this.selectedFile.set(file);
    this.uploadError.set(null);
    this.receiptRotation.set(0);
    this.lastAutofillRotation.set(null);

    const isPdfFile = fileName.endsWith('.pdf') || file.type === 'application/pdf';
    this.isPdf.set(isPdfFile);

    const localUrl = URL.createObjectURL(file);
    if (isPdfFile) {
      this.rawPdfUrl = localUrl;
      this.pdfFileUrl.set(localUrl);
    } else {
      this.previewUrl.set(localUrl);
    }

    this.uploadToMinio(file);
    this.triggerOcrExtraction(file);
  }

  onForeignCurrencyChange(event: Event): void {
    const select = event.target as HTMLSelectElement;
    this.hasExplicitCurrencySelection = true;
    this.foreignCurrency.set(select.value || 'EUR');
    this.scheduleAutoConvert(0);
  }

  onReceiptAmountChange(): void { this.scheduleAutoConvert(350); }

  private scheduleAutoConvert(delayMs: number): void {
    this.converter.schedule(
      Number(this.form?.get('requestedAmount')?.value),
      String(this.form?.get('issuedDate')?.value ?? ''),
      this.isReceiptIssuedDateValid(),
      delayMs
    );
  }

  convertToEur(): void {
    this.converter.convertNow(
      Number(this.form.get('requestedAmount')?.value),
      String(this.form.get('issuedDate')?.value ?? ''),
      this.isReceiptIssuedDateValid(),
      () => this.form.patchValue({ currency: 'EUR' })
    );
  }

  rerunAutofill(): void {
    const file = this.selectedFile();
    if (!file || this.isExtractingOcr()) {
      return;
    }
    this.triggerOcrExtraction(file);
  }

  private cancelOcr(): void {
    this.ocrSubscription?.unsubscribe();
    this.ocrSubscription = null;
  }

  private triggerOcrExtraction(file: File): void {
    if (!this.refundId) {
      return;
    }
    this.cancelOcr();
    const rotation = this.receiptRotation();
    this.isExtractingOcr.set(true);
    this.lastAutofillRotation.set(rotation);
    this.ocrSubscription = this.refundService.extractReceipt(this.refundId, file, rotation).subscribe({
      next: (dto: ReceiptAutocompleteDTO) => {
        this.ocrSubscription = null;
        this.isExtractingOcr.set(false);
        this.ocrSnapshot = null;
        if (dto.rawText) {
          this.ocrRawText.set(dto.rawText);
        }

        const { patch, currency, hasExtractedFields } = mapReceiptAutofill(dto);

        if (currency) {
          if (!this.availableCurrencies.includes(currency)) {
            this.availableCurrencies = [...this.availableCurrencies, currency].sort();
          }
          this.hasExplicitCurrencySelection = true;
          this.foreignCurrency.set(currency);
        } else {
          this.hasExplicitCurrencySelection = false;
          this.foreignCurrency.set(this.defaultCurrency);
        }
        this.form.patchValue({ currency: 'EUR' });

        if (!hasExtractedFields) {
          if (dto.warnings?.length) {
            console.warn('AI receipt extraction returned warnings:', dto.warnings);
          }
          this.toastService.showWarning(autofillNoFieldsMessage(dto), 'AI Auto-Fill');
          return;
        }

        this.populateFromOcr(patch);
        this.ocrSnapshot = {
          value: this.form.getRawValue(),
          amountEur: dto.convertedAmountEur ?? dto.amount ?? null,
        };
        const effectiveCurrency = currency ?? this.foreignCurrency();
        if (effectiveCurrency !== 'EUR' && dto.convertedAmountEur && dto.exchangeRate) {
          this.converter.applyPrefilled(
            effectiveCurrency,
            dto.amount ?? 0,
            dto.convertedAmountEur,
            dto.exchangeRate,
            dto.issuedDate
          );
        } else {
          this.scheduleAutoConvert(0);
        }
        this.toastService.showSuccess(
          'Receipt analyzed with AI. Fields have been pre-filled.',
          'AI Auto-Fill'
        );
      },
      error: (err) => {
        this.ocrSubscription = null;
        this.isExtractingOcr.set(false);
        console.warn('AI receipt extraction skipped/failed:', err);
        this.toastService.showWarning(autofillErrorMessage(err), 'AI Auto-Fill');
      },
    });
  }

  private uploadToMinio(file: File): void {
    this.uploadSub?.unsubscribe();
    this.isUploading.set(true);
    this.uploadSub = this.refundService.uploadReceipt(this.refundId, file).subscribe({
      next: (uploadDto) => {
        this.uploadSub = null;
        this.uploadedReceipt.set(uploadDto);
        this.isUploading.set(false);
        this.toastService.showSuccess('Receipt uploaded successfully.', 'Upload Completed');
      },
      error: (err) => {
        this.uploadSub = null;
        this.isUploading.set(false);
        const errMsg = err?.error?.message ?? 'Failed to upload receipt to MinIO.';
        this.uploadError.set(errMsg);
        this.toastService.showError(errMsg, 'Upload Failed');
      },
    });
  }

  private cancelPendingRequests(): void {
    this.uploadSub?.unsubscribe();
    this.uploadSub = null;
    this.cancelOcr();
    this.isUploading.set(false);
  }

  private resetFormForNewReceipt(): void {
    this.isOcrPrefilled.set(false);
    this.ocrRawText.set(null);
    this.ocrSnapshot = null;
    this.receiptRotation.set(0);
    this.lastAutofillRotation.set(null);
    this.converter.reset(true, true);
    this.hasExplicitCurrencySelection = false;
    this.foreignCurrency.set(this.defaultCurrency);
    this.form.reset(
      {
        category: ExpenseCategory.TRANSPORT,
        subtype: ExpenseSubtype.TRAIN,
        issuedDate: '',
        itineraryFrom: '',
        itineraryTo: '',
        startsAt: '',
        endsAt: '',
        requestedAmount: null,
        currency: 'EUR',
        isTraceable: true,
        description: '',
      },
      { emitEvent: false }
    );
    this.updateCategoryValidators(ExpenseCategory.TRANSPORT);
    this.form.markAsPristine();
    this.form.markAsUntouched();
  }

  removeReceipt(): void {
    this.cancelPendingRequests();
    this.cleanPreviews();
    this.selectedFile.set(null);
    this.uploadedReceipt.set(null);
    this.uploadError.set(null);
    this.resetFormForNewReceipt();
  }


  private cleanPreviews(): void {
    if (this.previewUrl()) {
      URL.revokeObjectURL(this.previewUrl()!);
    }
    if (this.rawPdfUrl) {
      URL.revokeObjectURL(this.rawPdfUrl);
      this.rawPdfUrl = null;
    }
    this.previewUrl.set(null);
    this.pdfFileUrl.set(null);
    this.isPdf.set(false);
  }

  // --- Form Submission ---

  submit(): void {
    if (this.isUploading() || this.isExtractingOcr()) {
      return;
    }

    if (this.form.invalid) {
      this.form.markAllAsTouched();
      this.toastService.showError('Please fix the highlighted errors before saving.', 'Invalid Form');
      return;
    }

    if (!this.uploadedReceipt()) {
      this.toastService.showError('Please upload a valid receipt before saving.', 'Missing Receipt');
      return;
    }

    if (this.foreignCurrency() !== 'EUR' && (this.converter.hasPendingConversion() || this.euroEquivalent() == null)) {
      this.toastService.showError(
        'Convert the receipt amount to EUR before saving.',
        'Currency Conversion Required'
      );
      return;
    }

    if (this.isEuroAmountOverLimit()) {
      this.toastService.showError(
        `The final amount in EUR cannot exceed € ${MAX_EXPENSE_AMOUNT_EUR.toLocaleString('en-US')}.`,
        'Amount Too High'
      );
      return;
    }

    const val = this.form.value;

    const payload: RefundItemCreatePayload = {
      category: val.category,
      subtype: val.category === ExpenseCategory.OTHER ? null : val.subtype,
      itineraryFrom: val.category === ExpenseCategory.TRANSPORT ? val.itineraryFrom.trim() : null,
      itineraryTo: val.category === ExpenseCategory.TRANSPORT ? val.itineraryTo.trim() : null,
      startsAt: val.startsAt,
      endsAt:
        val.category === ExpenseCategory.TRANSPORT || val.category === ExpenseCategory.ACCOMMODATION
          ? val.endsAt
          : null,
      requestedAmount: Number(this.euroEquivalent() ?? val.requestedAmount),
      currency: val.currency || 'EUR',
      isTraceable: !!val.isTraceable,
      receiptFilePath: this.uploadedReceipt()!.receiptFilePath,
      receiptOriginalFilename: this.uploadedReceipt()!.receiptOriginalFilename,
      description: this.converter.appendNote(val.description),
      ocrOriginal: this.buildOcrOriginal(),
      receiptRotation: this.receiptRotation() || undefined,
    };

    this.isSubmitting.set(true);
    this.refundService.createRefundItem(this.refundId, payload).subscribe({
      next: (createdItem) => {
        this.isSubmitting.set(false);
        this.toastService.showSuccess('Expense item added successfully.', 'Item Added');
        this.itemCreated.emit(createdItem);
        this.close();
      },
      error: (err) => {
        this.isSubmitting.set(false);
        const errMsg = err?.error?.message ?? 'Failed to create expense item.';
        this.toastService.showError(errMsg, 'Error');
      },
    });
  }

    // Valori letti dall'OCR, preparati con le stesse regole del payload (così, se l'utente non tocca niente, risultano identici).
  private buildOcrOriginal(): OcrOriginalPayload | null {
    if (!this.ocrSnapshot) return null;
    const val = this.ocrSnapshot.value;
    const isTransport = val.category === ExpenseCategory.TRANSPORT;
    const hasEnd = isTransport || val.category === ExpenseCategory.ACCOMMODATION;
    return {
      category: val.category,
      subtype: val.category === ExpenseCategory.OTHER ? null : val.subtype,
      itineraryFrom: isTransport ? val.itineraryFrom?.trim() || null : null,
      itineraryTo: isTransport ? val.itineraryTo?.trim() || null : null,
      startsAt: val.startsAt || null,
      endsAt: hasEnd ? val.endsAt || null : null,
      requestedAmount: this.ocrSnapshot.amountEur,
      description: this.converter.appendNote(val.description),
    };
  }

  close(): void {
    this.cleanPreviews();
    this.closed.emit();
  }
}
