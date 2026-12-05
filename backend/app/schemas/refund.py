from datetime import datetime
from decimal import Decimal
from typing import Literal, Self
from uuid import UUID

from pydantic import ConfigDict, Field, NaiveDatetime, model_validator

from app.core.enums import ExpenseCategory, ExpenseSubtype, RefundStatus
from app.schemas.base import CamelModel


MAX_EXPENSE_AMOUNT = Decimal("10000.00")

ReceiptRotation = Literal[0, 90, 180, 270]

TRANSPORT_SUBTYPES = {
    ExpenseSubtype.TRAIN, ExpenseSubtype.PLANE, ExpenseSubtype.SHIP,
    ExpenseSubtype.PUBLIC_TRANSPORT, ExpenseSubtype.TAXI_RENTAL, ExpenseSubtype.OWN_VEHICLE
}
ACCOMMODATION_SUBTYPES = {
    ExpenseSubtype.ACCOMMODATION_EXPENSE, ExpenseSubtype.OTHER_ACCOMMODATION_EXPENSE
}
MEALS_SUBTYPES = {
    ExpenseSubtype.MEALS_EXPENSE, ExpenseSubtype.OTHER_MEALS_EXPENSE
}


class RefundItemBase(CamelModel):
    category: ExpenseCategory
    subtype: ExpenseSubtype | None = None
    itinerary_from: str | None = Field(default=None, min_length=1, max_length=255)
    itinerary_to: str | None = Field(default=None, min_length=1, max_length=255)
    starts_at: NaiveDatetime
    ends_at: NaiveDatetime | None = None
    requested_amount: Decimal = Field(gt=0, le=MAX_EXPENSE_AMOUNT, decimal_places=2)
    currency: str = Field(default="EUR", min_length=3, max_length=3)
    is_traceable: bool = True
    receipt_file_path: str = Field(min_length=1, max_length=512)
    receipt_original_filename: str = Field(min_length=1, max_length=255)
    description: str = Field(min_length=1, max_length=255)

    @model_validator(mode="after")
    def validate_category_rules(self) -> Self:
        if self.category == ExpenseCategory.OTHER:
            if self.subtype is not None:
                raise ValueError("Subtype is not allowed for OTHER expenses")
            if self.itinerary_from is not None or self.itinerary_to is not None:
                raise ValueError("Itinerary is not allowed for OTHER expenses")
            if self.ends_at is not None:
                raise ValueError("End time (ends_at) is not allowed for OTHER expenses")

        elif self.category == ExpenseCategory.TRANSPORT:
            if self.subtype not in TRANSPORT_SUBTYPES:
                raise ValueError("Valid transport subtype is required")
            if not self.itinerary_from or not self.itinerary_to:
                raise ValueError("Itinerary (itinerary_from and itinerary_to) is required for transport expenses")
            if self.ends_at is None:
                raise ValueError("Arrival time (ends_at) is required for transport expenses")
            if self.ends_at < self.starts_at:
                raise ValueError("Arrival time must be after departure time")

        elif self.category == ExpenseCategory.ACCOMMODATION:
            if self.subtype not in ACCOMMODATION_SUBTYPES:
                raise ValueError("Valid accommodation subtype is required")
            if self.itinerary_from is not None or self.itinerary_to is not None:
                raise ValueError("Itinerary is not allowed for accommodation expenses")
            if self.ends_at is None:
                raise ValueError("Check-out time (ends_at) is required for accommodation expenses")
            if self.ends_at < self.starts_at:
                raise ValueError("Check-out time must be after check-in time")

        elif self.category == ExpenseCategory.MEALS:
            if self.subtype not in MEALS_SUBTYPES:
                raise ValueError("Valid meals subtype is required")
            if self.itinerary_from is not None or self.itinerary_to is not None:
                raise ValueError("Itinerary is not allowed for MEALS expenses")
            if self.ends_at is not None:
                raise ValueError("End time (ends_at) is not allowed for MEALS expenses")

        return self


class RefundReceiptUploadDTO(CamelModel):
    model_config = ConfigDict(extra="forbid", frozen=True, str_strip_whitespace=True)

    receipt_file_path: str = Field(min_length=1, max_length=512)
    receipt_original_filename: str = Field(min_length=1, max_length=255)

# Valori letti dall'OCR nel modal "Single Receipt", inviati dal frontend insieme alla spesa.
class OcrOriginalDTO(CamelModel):
    category: ExpenseCategory | None = None
    subtype: ExpenseSubtype | None = None
    description: str | None = None
    starts_at: NaiveDatetime | None = None
    ends_at: NaiveDatetime | None = None
    requested_amount: Decimal | None = None
    itinerary_from: str | None = None
    itinerary_to: str | None = None

class RefundItemCreateDTO(RefundItemBase):
    model_config = ConfigDict(extra="forbid", frozen=True, str_strip_whitespace=True)
    ocr_original: OcrOriginalDTO | None = None

    receipt_rotation: ReceiptRotation = 0


class RefundItemDTO(RefundItemBase):
    id: UUID
    refund_request_id: UUID
    reimbursed_amount: Decimal | None = None
    admin_notes: str | None = None
    needs_review: bool = False
    created_at: datetime
    updated_at: datetime
    created_by: UUID | None = None
    updated_by: UUID | None = None


class RefundRequestCreateDTO(CamelModel):
    model_config = ConfigDict(extra="forbid", frozen=True, str_strip_whitespace=True)

    mission_id: UUID


class RefundRequestDTO(CamelModel):
    id: UUID
    mission_id: UUID
    status: RefundStatus
    total_requested_amount: Decimal
    total_reimbursed_amount: Decimal
    submitted_at: datetime | None = None
    approved_at: datetime | None = None
    seen_by_requester: bool = False
    created_at: datetime
    updated_at: datetime
    created_by: UUID | None = None
    updated_by: UUID | None = None
    items: list[RefundItemDTO] = Field(default_factory=list)


class RefundNotificationDTO(CamelModel):
    refund_id: UUID
    mission_id: UUID
    mission_subject: str
    mission_destination: str
    total_requested_amount: Decimal
    total_reimbursed_amount: Decimal
    approved_at: datetime
    admin_notes: list[str] = Field(default_factory=list)


class MarkNotificationsSeenDTO(CamelModel):
    model_config = ConfigDict(extra="forbid", frozen=True)

    refund_ids: list[UUID] = Field(min_length=1)


class RefundRequesterDTO(CamelModel):
    id: UUID
    name: str
    surname: str
    department: str


class RefundMissionDTO(CamelModel):
    id: UUID
    subject: str
    destination: str
    starts_at: datetime
    ends_at: datetime
    estimated_cost: Decimal
    requester: RefundRequesterDTO

class RefundReviewItemDTO(RefundItemDTO):
    # Solo per l'admin: campi corretti dall'utente rispetto all'OCR, con il valore originale letto dall'AI.
    edited_fields: dict[str, str | None] = Field(default_factory=dict)

class RefundReviewDTO(RefundRequestDTO):
    mission: RefundMissionDTO
    items: list[RefundReviewItemDTO] = Field(default_factory=list)


class RefundItemDecisionDTO(CamelModel):
    model_config = ConfigDict(extra="forbid", frozen=True, str_strip_whitespace=True)
    item_id: UUID
    reimbursed_amount: Decimal = Field(ge=0, decimal_places=2)
    admin_notes: str | None = Field(default=None, max_length=1000)

class RefundApproveDTO(CamelModel):
    model_config = ConfigDict(extra="forbid", frozen=True)
    items: list[RefundItemDecisionDTO] = Field(min_length=1)

class RefundItemFilterDTO(CamelModel):
    model_config = ConfigDict(extra="forbid", frozen=True)

    categories: list[ExpenseCategory] | None = None
    sort_by_amount: Literal["asc", "desc"] | None = None


class RefundItemUpdateDTO(CamelModel):
    model_config = ConfigDict(extra="forbid", frozen=True, str_strip_whitespace=True)

    category: ExpenseCategory | None = None
    subtype: ExpenseSubtype | None = None
    itinerary_from: str | None = Field(default=None, min_length=1, max_length=255)
    itinerary_to: str | None = Field(default=None, min_length=1, max_length=255)
    starts_at: NaiveDatetime | None = None
    ends_at: NaiveDatetime | None = None
    requested_amount: Decimal | None = Field(default=None, gt=0, le=MAX_EXPENSE_AMOUNT, decimal_places=2)
    currency: str | None = Field(default=None, min_length=3, max_length=3)
    is_traceable: bool | None = None
    receipt_file_path: str | None = Field(default=None, min_length=1, max_length=512)
    receipt_original_filename: str | None = Field(default=None, min_length=1, max_length=255)
    description: str | None = Field(default=None, min_length=1, max_length=255)
    receipt_rotation: ReceiptRotation = 0

class RefundFilterDTO(CamelModel):
    model_config = ConfigDict(extra="forbid", frozen=True, str_strip_whitespace=True)

    status: RefundStatus | None = None

class RefundOverviewDTO(CamelModel):
    id: UUID
    status: RefundStatus
    requester_name: str
    requester_surname: str
    subject: str
    total_requested: Decimal
    total_reimbursed: Decimal
    submitted_at: datetime | None = None
    approved_at: datetime | None = None
