import { Component, OnInit, ChangeDetectorRef, computed, inject, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import { forkJoin, of } from 'rxjs';
import { catchError } from 'rxjs/operators';
import { RouterLink, ActivatedRoute, Router } from '@angular/router';
import { MissionService } from '../../services/mission.service';
import { FundService } from '../../services/fund.service';
import { RefundService } from '../../services/refund.service';
import { AuthService } from '../../services/auth.service';
import { ToastService } from '../../services/toast.service';
import { FundDTO, MissionDTO, RefundRequestDTO, RefundStatus } from '../../core/models';
import { Topbar } from '../../components/topbar/topbar';
import { FavouriteMoneyPipe } from '../../pipes/favourite-money.pipe';

@Component({
  selector: 'app-mission-review',
  standalone: true,
  imports: [CommonModule, RouterLink, Topbar, FavouriteMoneyPipe],
  templateUrl: './mission-review.html',
  styleUrls: ['./mission-review.scss']
})
export class MissionReview implements OnInit {
  isDetailView = false;
  activeSection = 'all';
  readonly stageFiltersExpanded = signal(false);
  searchQuery = signal('');
  filterDateFrom = signal('');
  filterDateTo = signal('');
  readonly pageSize = 5;
  currentPage = signal(1);
  selectedMission: MissionDTO | null = null;

  pendingMissions: MissionDTO[] = [];
  approvedMissions: MissionDTO[] = [];
  activeMissions: MissionDTO[] = [];
  readyForRefundMissions: MissionDTO[] = [];
  refundReviewMissions: MissionDTO[] = [];
  completedMissions: MissionDTO[] = [];
  rejectedMissions: MissionDTO[] = [];

  private fundService = inject(FundService);
  private refundService = inject(RefundService);
  private authService = inject(AuthService);
  private toastService = inject(ToastService);
  private route = inject(ActivatedRoute);
  private router = inject(Router);
  associatedRefund = signal<RefundRequestDTO | null>(null);
  isCreatingRefund = signal<boolean>(false);
  isLoadingMissions = signal(true);

  documents = signal<any[]>([]);
  isLoadingDocuments = signal(false);

  myFunds = signal<FundDTO[]>([]);
  selectedFundId = signal('');

  fundQuery = signal('');
  showFundSuggestions = signal(false);
  activeSuggestion = signal(-1);
  filteredFunds = computed(() => {
    const query = this.fundQuery().trim().toLowerCase();
    return this.myFunds().filter((fund) => fund.name.toLowerCase().includes(query));
  });

  associatedFundName = signal<string | null>(null);
  // Fondo da cui si è arrivati (My Funds): "Go back" torna lì invece che all'elenco missioni.
  private returnToFundId: string | null = null;

  viewMode: 'manager' | 'requester' = 'manager';
  pageTitle: string = 'Mission Funds Management';
  get canManageDecisions(): boolean {
    return this.viewMode === 'manager';
  }

  get currentUserId(): string | undefined {
    return this.authService.getUser()?.id;
  }

  get totalMissionsCount(): number {
    return this.pendingMissions.length + this.approvedMissions.length +
      (this.viewMode === 'requester' ? this.activeMissions.length + this.readyForRefundMissions.length + this.refundReviewMissions.length : 0) +
      this.completedMissions.length + this.rejectedMissions.length;
  }

  get pendingLabel(): string {
    return this.viewMode === 'manager' ? 'To Review' : 'Awaiting Approval';
  }

  get visibleMissions(): { mission: MissionDTO; statusKey: string; statusLabel: string }[] {
    const groups: { key: string; label: string; items: MissionDTO[] }[] = [
      { key: 'pending', label: this.pendingLabel, items: this.pendingMissions },
      { key: 'approved', label: 'Approved', items: this.approvedMissions },
      ...(this.viewMode === 'requester' ? [
        { key: 'active', label: 'Active', items: this.activeMissions },
        { key: 'to-reimburse', label: 'Ready for Refund', items: this.readyForRefundMissions },
        { key: 'refund-review', label: 'Awaiting Refund', items: this.refundReviewMissions },
      ] : []),
      { key: 'completed', label: 'Reimbursed', items: this.completedMissions },
      { key: 'rejected', label: 'Rejected', items: this.rejectedMissions },
    ];
    const query = this.searchQuery().trim().toLowerCase();
    const from = this.filterDateFrom();
    const to = this.filterDateTo();
    const selected = this.selectedSections();
    return groups
      .filter((g) => selected.size === 0 || selected.has(g.key))
      .flatMap((g) => g.items.map((mission) => ({ mission, statusKey: g.key, statusLabel: g.label })))
      .filter(({ mission }) => {
        if (query && !`${mission.subject} ${mission.destination} ${mission.requesterName} ${mission.requesterSurname}`.toLowerCase().includes(query)) return false;
        const startDay = mission.startsAt.slice(0, 10);
        if (from && startDay < from) return false;
        if (to && startDay > to) return false;
        return true;
      });
  }

  get totalPages(): number { return Math.max(1, Math.ceil(this.visibleMissions.length / this.pageSize)); }

  get paginatedMissions(): { mission: MissionDTO; statusKey: string; statusLabel: string }[] {
    const start = (Math.min(this.currentPage(), this.totalPages) - 1) * this.pageSize;
    return this.visibleMissions.slice(start, start + this.pageSize);
  }

  selectedSections = signal<Set<string>>(new Set());
  isAllSelected(): boolean { return this.selectedSections().size === 0; }
  isSectionSelected(key: string): boolean { return this.selectedSections().has(key); }
  selectAllSections(): void { this.selectedSections.set(new Set()); this.activeSection = 'all'; this.currentPage.set(1); }
  toggleSection(key: string): void {
    const next = new Set(this.selectedSections());
    if (next.has(key)) next.delete(key); else next.add(key);
    this.selectedSections.set(next);
    this.currentPage.set(1);
  }
  selectTab(tab: string): void { if (tab === 'all') this.selectAllSections(); else this.toggleSection(tab); }
  get hasActiveFilters(): boolean { return !this.isAllSelected() || !!this.searchQuery().trim() || !!this.filterDateFrom() || !!this.filterDateTo(); }
  resetFilters(): void { this.selectedSections.set(new Set()); this.activeSection = 'all'; this.searchQuery.set(''); this.clearDateFilter(); }
  onSearchInput(value: string): void { this.searchQuery.set(value); this.currentPage.set(1); }
  onDateFromChange(value: string): void { this.filterDateFrom.set(value); this.currentPage.set(1); }
  onDateToChange(value: string): void { this.filterDateTo.set(value); this.currentPage.set(1); }
  clearDateFilter(): void { this.filterDateFrom.set(''); this.filterDateTo.set(''); this.currentPage.set(1); }
  setPage(page: number): void { this.currentPage.set(Math.min(Math.max(1, page), this.totalPages)); }

  getStatusMeta(mission: MissionDTO): { key: string; label: string } {
    if (this.refundReviewMissions.some((m) => m.id === mission.id)) return { key: 'refund-review', label: 'Awaiting Refund' };
    if (this.readyForRefundMissions.some((m) => m.id === mission.id)) return { key: 'to-reimburse', label: 'Ready for Refund' };
    if (this.activeMissions.some((m) => m.id === mission.id)) return { key: 'active', label: 'Active' };
    switch (mission.status) {
      case 'PENDING': return { key: 'pending', label: this.pendingLabel };
      case 'ACCEPTED': return { key: 'approved', label: 'Approved' };
      case 'COMPLETED': return { key: 'completed', label: 'Reimbursed' };
      case 'REJECTED': return { key: 'rejected', label: 'Rejected' };
      default: return { key: 'pending', label: mission.status };
    }
  }

  getMissionDuration(mission: MissionDTO): string {
    const s = new Date(mission.startsAt);
    const e = new Date(mission.endsAt);
    const startDay = new Date(s.getFullYear(), s.getMonth(), s.getDate());
    const endDay = new Date(e.getFullYear(), e.getMonth(), e.getDate());
    const days = Math.max(1, Math.round((endDay.getTime() - startDay.getTime()) / 86_400_000) + 1);
    return days === 1 ? '1 day' : `${days} days`;
  }

  getLifecycleStep(mission: MissionDTO): number {
    if (mission.status === 'REJECTED') return -1;
    if (mission.status === 'COMPLETED') return 6;
    if (mission.status === 'PENDING') return 1;
    if (this.associatedRefund()?.status === RefundStatus.SUBMITTED || this.refundReviewMissions.some((m) => m.id === mission.id)) return 5;
    if (this.isMissionEnded(mission)) return 4;
    if (this.isMissionStarted(mission)) return 3;
    return 2;
  }

  constructor(
    private missionService: MissionService,
    private cdr: ChangeDetectorRef
  ) { }

  ngOnInit() {
    this.route.queryParams.subscribe(params => {
      this.viewMode = params['view'] === 'requester' ? 'requester' : 'manager';
      this.pageTitle = this.viewMode === 'manager'
        ? 'Approve Missions'
        : 'My Mission Requests';
      this.activeSection = 'all';
      this.searchQuery.set('');
      this.filterDateFrom.set('');
      this.filterDateTo.set('');

      this.returnToFundId = params['fundId'] ?? null;
      this.loadAllMissions();
      const stateMission = history.state?.mission as MissionDTO | undefined;
      if (stateMission) {
        this.isDetailView = true;
        this.openDetail(stateMission);
      } else if (params['missionId']) {
        this.isDetailView = true;
        this.openMissionById(params['missionId']);
      } else {
        this.isDetailView = false;
      }
    });
  }

  // Usato dai link esterni (es. My Funds): carica la missione e ne apre subito il dettaglio.
  private openMissionById(missionId: string) {
    this.missionService.getMission(missionId).subscribe({
      next: (mission) => {
        this.openDetail(mission);
        this.cdr.detectChanges();
      },
      error: () => {
        this.isDetailView = false;
        this.toastService.showError('Unable to load the mission.', 'Mission');
      },
    });
  }

  loadAllMissions() {
    const myId = this.authService.getUser()?.id;
    this.isLoadingMissions.set(true);
    this.pendingMissions = [];
    this.approvedMissions = [];
    this.activeMissions = [];
    this.readyForRefundMissions = [];
    this.refundReviewMissions = [];
    this.completedMissions = [];
    this.rejectedMissions = [];
    const empty = of({ content: [] as MissionDTO[] });

    if (this.viewMode === 'manager') {
      forkJoin({
        pending: this.missionService.getPendingMissions(myId).pipe(catchError(() => empty)),
        approved: this.missionService.getAcceptedMissions(myId).pipe(catchError(() => empty)),
        completed: this.missionService.getCompletedMissions(myId).pipe(catchError(() => empty)),
        rejected: this.missionService.getRejectedMissions(myId).pipe(catchError(() => empty)),
      }).subscribe(({ pending, approved, completed, rejected }) => {
        this.pendingMissions = pending.content || [];
        this.approvedMissions = approved.content || [];
        this.completedMissions = completed.content || [];
        this.rejectedMissions = rejected.content || [];
        this.isLoadingMissions.set(false);
        this.cdr.detectChanges();
      });
    } else {
      forkJoin({
        pending: this.missionService.getMyPendingMissions().pipe(catchError(() => empty)),
        approved: this.missionService.getMyAcceptedMissions().pipe(catchError(() => empty)),
        completed: this.missionService.getMyCompletedMissions().pipe(catchError(() => empty)),
        rejected: this.missionService.getMyRejectedMissions().pipe(catchError(() => empty)),
      }).subscribe(({ pending, approved, completed, rejected }) => {
        this.pendingMissions = pending.content || [];
        this.completedMissions = completed.content || [];
        this.rejectedMissions = rejected.content || [];
        this.splitByRefundStatus(approved.content || []);
      });
    }
  }

  // Le missioni terminate con un rimborso già inviato passano in "Refund Review" finché non viene approvato.
  private splitByRefundStatus(missions: MissionDTO[]) {
    const ended = missions.filter((mission) => this.isMissionEnded(mission));
    const notEnded = missions.filter((mission) => !this.isMissionEnded(mission));
    this.approvedMissions = notEnded.filter((m) => !this.isMissionStarted(m));
    this.activeMissions = notEnded.filter((m) => this.isMissionStarted(m));
    if (ended.length === 0) {
      this.readyForRefundMissions = [];
      this.refundReviewMissions = [];
      this.isLoadingMissions.set(false);
      this.cdr.detectChanges();
      return;
    }

    forkJoin(
      ended.map((mission) =>
        this.refundService.getByMissionId(mission.id).pipe(catchError(() => of(null)))
      )
    ).subscribe((refunds) => {
      const inReview = new Set(
        refunds
          .filter((refund) => refund?.status === RefundStatus.SUBMITTED)
          .map((refund) => refund!.missionId)
      );
      this.readyForRefundMissions = ended.filter((m) => !inReview.has(m.id));
      this.refundReviewMissions = ended.filter((m) => inReview.has(m.id));
      this.isLoadingMissions.set(false);
      this.cdr.detectChanges();
    });
  }

  isMissionStarted(mission: MissionDTO | null): boolean {
    if (!mission) return false;
    return new Date(mission.startsAt) <= new Date();
  }

  isMissionEnded(mission: MissionDTO | null): boolean {
    if (!mission) return false;
    return new Date(mission.endsAt) <= new Date();
  }

  openDetail(mission: MissionDTO) {
    this.selectedMission = mission;
    this.isDetailView = true;
    this.selectedFundId.set('');
    this.fundQuery.set('');
    this.showFundSuggestions.set(false);
    this.associatedFundName.set(null);
    this.associatedRefund.set(null);
    this.loadMissionDocuments(mission.id);

    if (mission.status === 'ACCEPTED' || mission.status === 'COMPLETED') {
      this.fundService.getByMissionId(mission.id).subscribe({
        next: (fund) => {
          if (fund) {
            this.associatedFundName.set(fund.name);
          }
        },
        error: () => {
          this.associatedFundName.set(null);
        }
      });

      this.refundService.getByMissionId(mission.id).subscribe({
        next: (refund) => {
          this.associatedRefund.set(refund);
          this.cdr.detectChanges();
        },
        error: () => {
          this.associatedRefund.set(null);
          this.cdr.detectChanges();
        }
      });
    }

    if (this.canDecide(mission)) {
      this.loadMyFunds();
    }
  }

  private loadMissionDocuments(missionId: string) {
    this.isLoadingDocuments.set(true);
    this.missionService.getDocuments(missionId).subscribe({
      next: (docs) => {
        this.documents.set(docs || []);
        this.isLoadingDocuments.set(false);
      },
      error: () => {
        this.isLoadingDocuments.set(false);
        this.documents.set([]);
        this.toastService.showError('Unable to load attached documents.', 'Documents');
      }
    });
  }

  viewDocument(doc: any) {
    if (!this.selectedMission?.id) {
      this.toastService.showError('No mission selected.', 'View Error');
      return;
    }
    this.missionService.downloadDocument(this.selectedMission.id, doc.id).subscribe({
      next: (blob: Blob) => {
        const pdfBlob = new Blob([blob], { type: 'application/pdf' });
        const fileURL = URL.createObjectURL(pdfBlob);
        window.open(fileURL, '_blank');
      },
      error: () => {
        this.toastService.showError('Could not open the PDF document.', 'View Error');
      }
    });
  }

  canDecide(mission: MissionDTO): boolean {
    return this.canManageDecisions && mission.status === 'PENDING' && mission.fundManagerId === this.authService.getUser()?.id;
  }

  // Un fondo è selezionabile se il suo residuo copre il costo della missione da approvare.
  canCover(fund: FundDTO): boolean {
    const remaining = Number(fund.remainingAmount);
    return remaining > 0 && remaining >= Number(this.selectedMission?.estimatedCost ?? 0);
  }

  hasUsableFunds(): boolean {
    return this.myFunds().some((fund) => this.canCover(fund));
  }

  onFundQueryInput(value: string) {
    this.fundQuery.set(value);
    this.selectedFundId.set('');
    this.activeSuggestion.set(-1);
    this.showFundSuggestions.set(true);
  }

  selectFund(fund: FundDTO) {
    if (!this.canCover(fund)) {
      return;
    }
    this.selectedFundId.set(fund.id);
    this.fundQuery.set(fund.name);
    this.showFundSuggestions.set(false);
  }

  onFundKeydown(event: KeyboardEvent) {
    const funds = this.filteredFunds();
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      this.showFundSuggestions.set(true);
      const step = event.key === 'ArrowDown' ? 1 : -1;
      let index = this.activeSuggestion();
      for (let i = 0; i < funds.length; i++) {
        index = (index + step + funds.length) % funds.length;
        if (this.canCover(funds[index])) {
          this.activeSuggestion.set(index);
          return;
        }
      }
    } else if (event.key === 'Enter' && this.showFundSuggestions()) {
      event.preventDefault();
      const fund = funds[this.activeSuggestion()] ?? funds.find((f) => this.canCover(f));
      if (fund) {
        this.selectFund(fund);
      }
    } else if (event.key === 'Escape') {
      this.showFundSuggestions.set(false);
    }
  }

  private loadMyFunds() {
    const myFiscalCode = this.authService.getUser()?.fiscalCode;
    this.fundService.getMyFunds().subscribe({
      next: (page) => this.myFunds.set(
        page.content.filter((fund) => fund.responsibleFc === myFiscalCode)
      ),
      error: () => this.toastService.showError('Unable to load your funds.', 'Funds'),
    });
  }

  goBack() {
    if (this.returnToFundId) {
      this.router.navigate(['/fund'], { queryParams: { fundId: this.returnToFundId } });
      return;
    }
    this.closeDetail();
  }

  closeDetail() {
    this.isDetailView = false;
    this.selectedMission = null;
    this.associatedFundName.set(null);
    this.associatedRefund.set(null);
    this.documents.set([]);
    if (history.state?.mission) {
      history.replaceState({ ...history.state, mission: undefined }, '');
    }
    if (this.route.snapshot.queryParams['missionId']) {
      this.router.navigate([], {
        relativeTo: this.route,
        queryParams: { view: this.viewMode },
      });
    }
  }

  createAndGoToRefund(missionId: string): void {
    if (!this.isMissionStarted(this.selectedMission)) {
      return;
    }
    this.isCreatingRefund.set(true);
    this.refundService.createRefundRequest(missionId).subscribe({
      next: (refund) => {
        this.isCreatingRefund.set(false);
        this.toastService.showSuccess('Refund request created successfully.', 'Refund Created');
        this.router.navigate(['/refund', refund.id]);
      },
      error: (err) => {
        this.isCreatingRefund.set(false);
        this.toastService.showError(err?.error?.message ?? 'Unable to create refund request.', 'Error');
      }
    });
  }

  accept(id: string, note: string) {
    const fundId = this.selectedFundId();
    if (!fundId) {
      this.toastService.showError('Choose the fund to charge before approving.', 'Missing Fund');
      return;
    }
    this.missionService.acceptMission(id, fundId, note).subscribe({
      next: () => {
        this.toastService.showSuccess('Mission approved and fund assigned.', 'Mission Approved');
        this.loadAllMissions();
        this.closeDetail();
      },
      error: (err) => {
        console.error('Errore durante approvazione:', err);
        this.toastService.showError(err?.error?.message ?? 'Unable to approve the mission.', 'Approval Error');
        this.selectedFundId.set('');
        this.fundQuery.set('');
        this.loadMyFunds();
      }
    });
  }

  reject(id: string, note: string) {
    this.missionService.rejectMission(id, note).subscribe({
      next: () => {
        this.loadAllMissions();
        this.closeDetail();
      },
      error: (err) => console.error('Errore durante rifiuto:', err)
    });
  }
}
