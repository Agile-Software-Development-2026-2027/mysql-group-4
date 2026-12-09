import { environment } from '../../../environments/environment';

export const API_CONFIG = {
  baseUrl: environment.apiBaseUrl,
  endpoints: {
    auth: {
      login: `${environment.apiBaseUrl}/auth/jwt/login`,
      logout: `${environment.apiBaseUrl}/auth/jwt/logout`,
      register: `${environment.apiBaseUrl}/auth/register`,
      forgotPassword: `${environment.apiBaseUrl}/auth/forgot-password`,
      resetPassword: `${environment.apiBaseUrl}/auth/reset-password`,
    },
    users: {
      me: `${environment.apiBaseUrl}/api/v1/me`,
      fundManagers: `${environment.apiBaseUrl}/api/v1/users/fund-managers`,
    },
    missions: {
      create: `${environment.apiBaseUrl}/api/v1/missions`,
      toApprove: `${environment.apiBaseUrl}/api/v1/missions/to-approve/filter`,
    },
    funds: {
      base: `${environment.apiBaseUrl}/api/v1/funds`,
    },
    refunds: {
      base: `${environment.apiBaseUrl}/api/v1/refunds`,
      myNotifications: `${environment.apiBaseUrl}/api/v1/refunds/my/notifications`,
      markNotificationsSeen: `${environment.apiBaseUrl}/api/v1/refunds/my/notifications/seen`,
      filter: `${environment.apiBaseUrl}/api/v1/refunds/filter`,
      byMission: (missionId: string) => `${environment.apiBaseUrl}/api/v1/refunds/by-mission/${missionId}`,
      byId: (refundId: string) => `${environment.apiBaseUrl}/api/v1/refunds/${refundId}`,
      review: (refundId: string) => `${environment.apiBaseUrl}/api/v1/refunds/${refundId}/review`,
      approve: (refundId: string) => `${environment.apiBaseUrl}/api/v1/refunds/${refundId}/approve`,
      submit: (refundId: string) => `${environment.apiBaseUrl}/api/v1/refunds/${refundId}/submit`,
      receipt: (refundId: string, itemId: string) =>
        `${environment.apiBaseUrl}/api/v1/refunds/${refundId}/items/${itemId}/receipt`,
      receipts: (refundId: string) => `${environment.apiBaseUrl}/api/v1/refunds/${refundId}/receipts`,
      extractReceipt: (refundId: string) => `${environment.apiBaseUrl}/api/v1/refunds/${refundId}/receipts/extract`,
      detectReceipts: (refundId: string) => `${environment.apiBaseUrl}/api/v1/refunds/${refundId}/receipts/detect`,
      batchProcessReceipts: (refundId: string) =>
        `${environment.apiBaseUrl}/api/v1/refunds/${refundId}/receipts/batch-process`,
      quickUploadReceipt: (refundId: string) =>
        `${environment.apiBaseUrl}/api/v1/refunds/${refundId}/receipts/quick-upload`,
      items: (refundId: string) => `${environment.apiBaseUrl}/api/v1/refunds/${refundId}/items`,
      item: (refundId: string, itemId: string) =>
        `${environment.apiBaseUrl}/api/v1/refunds/${refundId}/items/${itemId}`,
      itemsFilter: (refundId: string) => `${environment.apiBaseUrl}/api/v1/refunds/${refundId}/items/filter`,
      convertCurrency: `${environment.apiBaseUrl}/api/v1/refunds/convert-currency`,
      currencyProfile: (refundId: string) => `${environment.apiBaseUrl}/api/v1/refunds/${refundId}/currency-profile`,
    },
    currency: {
      convertCurrencyToFavourite: `${environment.apiBaseUrl}/api/v1/convert-currency-to-favourite`,
    }
  },
} as const;
