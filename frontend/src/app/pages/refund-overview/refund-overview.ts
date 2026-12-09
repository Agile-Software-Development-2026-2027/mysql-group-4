import { Component, computed, inject, OnInit, signal } from '@angular/core';
import { AsyncPipe, DatePipe, DecimalPipe } from '@angular/common';
import { RouterLink } from '@angular/router';
import { forkJoin } from 'rxjs';
import { Topbar } from '../../components/topbar/topbar';
import { RefundService } from '../../services/refund.service';
import { RefundOverviewDTO, RefundStatus } from '../../core/models';
import { FavouriteMoneyPipe } from '../../pipes/favourite-money.pipe';

type Tab = 'all' | 'pending' | 'approved';

interface RefundRow {
  refund: RefundOverviewDTO;
  status: 'pending' | 'approved';
  date: string;
}

@Component({
  selector: 'app-refund-overview',
  standalone: true,
  imports: [AsyncPipe, Topbar, DatePipe, DecimalPipe, FavouriteMoneyPipe, RouterLink],
  templateUrl: './refund-overview.html',
  styleUrl: './refund-overview.scss',
})
export class RefundOverview implements OnInit {
  private refundService = inject(RefundService);

  readonly pageSize = 6;
  readonly skeletonRows = [1, 2, 3, 4];
  readonly tabs: { key: Tab; label: string }[] = [
    { key: 'all', label: 'All' },
    { key: 'pending', label: 'To Review' },
    { key: 'approved', label: 'Approved' },
  ];

  pendingRefunds = signal<RefundOverviewDTO[]>([]);
  approvedRefunds = signal<RefundOverviewDTO[]>([]);
  isLoading = signal(true);
  loadError = signal(false);

  activeTab = signal<Tab>('all');
  searchQuery = signal('');
  dateFilterMode = signal<'day' | 'month' | 'year'>('day');
  filterDate = signal('');
  currentPage = signal(1);

  private allRows = computed<RefundRow[]>(() => [
    ...this.pendingRefunds().map((refund) => ({ refund, status: 'pending' as const, date: String(refund.submittedAt ?? '') })),
    ...this.approvedRefunds().map((refund) => ({ refund, status: 'approved' as const, date: String(refund.approvedAt ?? '') })),
  ]);

  visibleRows = computed(() => {
    const tab = this.activeTab();
    const query = this.searchQuery().trim().toLowerCase();
    const date = this.filterDate().trim();
    return this.allRows().filter(({ refund, status, date: rowDate }) => {
      if (tab !== 'all' && status !== tab) return false;
      if (query && !`${refund.subject} ${refund.requesterName} ${refund.requesterSurname}`.toLowerCase().includes(query)) return false;
      if (date && !rowDate.startsWith(date)) return false;
      return true;
    });
  });

  totalPages = computed(() => Math.max(1, Math.ceil(this.visibleRows().length / this.pageSize)));

  paginatedRows = computed(() => {
    const start = (Math.min(this.currentPage(), this.totalPages()) - 1) * this.pageSize;
    return this.visibleRows().slice(start, start + this.pageSize);
  });

  ngOnInit(): void {
    this.loadRefunds();
  }

  loadRefunds(): void {
    this.isLoading.set(true);
    this.loadError.set(false);
    forkJoin({
      pending: this.refundService.filterRefunds({ status: RefundStatus.SUBMITTED }),
      approved: this.refundService.filterRefunds({ status: RefundStatus.APPROVED }),
    }).subscribe({
      next: ({ pending, approved }) => {
        this.pendingRefunds.set(pending);
        this.approvedRefunds.set(approved);
        this.isLoading.set(false);
      },
      error: () => {
        this.loadError.set(true);
        this.isLoading.set(false);
      },
    });
  }

  count(tab: Tab): number {
    if (tab === 'pending') return this.pendingRefunds().length;
    if (tab === 'approved') return this.approvedRefunds().length;
    return this.pendingRefunds().length + this.approvedRefunds().length;
  }

  selectTab(tab: Tab): void { this.activeTab.set(tab); this.currentPage.set(1); }
  onSearchInput(value: string): void { this.searchQuery.set(value); this.currentPage.set(1); }
  onDateFilterModeChange(mode: 'day' | 'month' | 'year'): void { this.dateFilterMode.set(mode); this.filterDate.set(''); this.currentPage.set(1); }
  onDateFilterChange(value: string): void { this.filterDate.set(value); this.currentPage.set(1); }
  setPage(page: number): void { this.currentPage.set(Math.min(Math.max(1, page), this.totalPages())); }
}
