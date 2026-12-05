from datetime import datetime
from decimal import Decimal
from unittest.mock import MagicMock
from uuid import uuid4

from app.core.enums import ExpenseCategory, ExpenseSubtype
from app.db.refund_item import RefundItem
from app.schemas.receipt_ai import ReceiptAutocompleteDTO
from app.schemas.refund import RefundReceiptUploadDTO
from app.services.refund_service import RefundService


# Crea una spesa come se fosse appena stata letta dall'OCR, con la foto dei valori originali già salvata.
def _make_item() -> RefundItem:
    item = RefundItem(
        category=ExpenseCategory.MEALS,
        subtype=ExpenseSubtype.MEALS_EXPENSE,
        starts_at=datetime(2026, 3, 1, 12, 0),
        ends_at=None,
        requested_amount=Decimal("12.50"),
        description="Lunch",
        itinerary_from=None,
        itinerary_to=None,
    )
    item.ocr_original = item.ocr_snapshot()
    return item


# Se l'utente non tocca niente, nessun campo risulta modificato.
def test_edited_fields_empty_when_nothing_changed():
    item = _make_item()
    assert item.edited_fields == {}


# I campi corretti dall'utente compaiono con il valore originale letto dall'AI.
def test_edited_fields_reports_changed_fields_with_original_value():
    item = _make_item()
    item.requested_amount = Decimal("15.00")
    item.description = "Business lunch"

    assert item.edited_fields == {"requested_amount": "12.50", "description": "Lunch"}


# Se l'utente modifica un campo e poi lo rimette come prima, non risulta più modificato.
def test_edited_fields_empty_when_value_restored():
    item = _make_item()
    item.requested_amount = Decimal("15.00")
    item.requested_amount = Decimal("12.50")

    assert item.edited_fields == {}


# 12.5 e 12.50 sono lo stesso importo: non deve essere segnalato come modifica.
def test_edited_fields_ignores_decimal_formatting():
    item = _make_item()
    item.requested_amount = Decimal("12.5")

    assert item.edited_fields == {}


# Le spese inserite a mano non hanno valori OCR, quindi non vengono mai evidenziate.
def test_edited_fields_empty_for_manual_items():
    item = _make_item()
    item.ocr_original = None
    item.requested_amount = Decimal("99.00")

    assert item.edited_fields == {}


# Quando il backend crea una spesa dall'OCR (quick-upload / batch), salva la foto dei valori letti.
def test_batch_item_saves_ocr_original():
    # Session e repository non servono: il metodo costruisce solo l'oggetto, senza toccare il db.
    service = RefundService(MagicMock(), MagicMock(), MagicMock(), fund_service=MagicMock())
    extracted = ReceiptAutocompleteDTO(
        category=ExpenseCategory.MEALS,
        amount=Decimal("12.50"),
        currency="EUR",
        converted_amount_eur=Decimal("12.50"),
        starts_at="2026-03-01T12:00",
        description="Lunch",
    )
    upload = RefundReceiptUploadDTO(receipt_file_path="refunds/x/receipt.jpg", receipt_original_filename="receipt.jpg")

    item = service._build_batch_refund_item(uuid4(), uuid4(), extracted, upload, datetime(2026, 3, 1, 8, 0))

    assert item.ocr_original["requested_amount"] == "12.50"
    assert item.ocr_original["description"] == "Lunch"
    assert item.ocr_original["category"] == "MEALS"
    # Appena creata, la spesa coincide con quanto letto dall'OCR.
    assert item.edited_fields == {}