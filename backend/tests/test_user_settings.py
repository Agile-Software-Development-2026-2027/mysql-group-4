from decimal import Decimal
import uuid
from unittest.mock import AsyncMock, patch

import pytest
from httpx import AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.enums import EmploymentLevel
from app.db.models import User
from app.schemas.currency import CurrencyConversionDTO
from app.security import current_active_user
from app.services.currency_service import CurrencyConversionService
from tests.conftest import TestSessionLocal
from main import app


@pytest.fixture
async def sample_user(db_session: AsyncSession) -> User:
    user = User(
        id=uuid.uuid4(),
        email="test@example.com",
        hashed_password="hashed_pwd",
        name="Mario",
        surname="Rossi",
        fiscal_code="RSSMRA80A01H501U",
        department="DIMES",
        employment_level=EmploymentLevel.RICERCATORE,
        favourite_currency="EUR",
        is_active=True,
    )
    db_session.add(user)
    await db_session.commit()
    await db_session.refresh(user)
    app.dependency_overrides[current_active_user] = lambda: user
    yield user
    app.dependency_overrides.clear()


@pytest.mark.asyncio
async def test_update_profile_success(client: AsyncClient, sample_user: User):
    response = await client.patch("/api/v1/me", json={"name": "Luigi", "department": "DICES"})
    assert response.status_code == 200
    data = response.json()
    assert data["name"] == "Luigi"
    assert data["department"] == "DICES"

#verifica che la modifica del currency preferito persista tra le sessioni
@pytest.mark.asyncio
async def test_update_favourite_currency_persists_across_sessions(
    client: AsyncClient, sample_user: User
):
    response = await client.patch(
        "/api/v1/me",
        json={"favourite_currency": "USD"},
    )

    assert response.status_code == 200
    assert response.json()["favouriteCurrency"] == "USD"

    async with TestSessionLocal() as persisted_session:
        persisted_user = await persisted_session.get(User, sample_user.id)
        assert persisted_user is not None
        assert persisted_user.favourite_currency == "USD"

    profile_response = await client.get("/api/v1/me")
    assert profile_response.status_code == 200
    assert profile_response.json()["favouriteCurrency"] == "USD"

#verifica che il sistema rifiuti un codice di valuta non valido
@pytest.mark.asyncio
async def test_update_favourite_currency_rejects_invalid_code(
    client: AsyncClient, sample_user: User
):
    response = await client.patch(
        "/api/v1/me",
        json={"favourite_currency": "US"},
    )

    assert response.status_code == 422
    assert sample_user.favourite_currency == "EUR"

#verifica che vengano rifiutate le richieste di modifica del profilo senza autenticazione
@pytest.mark.asyncio
async def test_update_profile_unauthorized(client: AsyncClient):
    app.dependency_overrides.clear()
    response = await client.patch("/api/v1/me", json={"name": "Luigi"})
    assert response.status_code == 401

#verifica che la conversione di valuta utilizzi la valuta preferita salvata
@pytest.mark.asyncio
async def test_convert_currency_uses_saved_favourite_currency(
    client: AsyncClient, sample_user: User
):
    update_response = await client.patch(
        "/api/v1/me",
        json={"favourite_currency": "USD"},
    )
    assert update_response.status_code == 200

    conversion_result = CurrencyConversionDTO(
        original_currency="EUR",
        original_amount="10",
        converted_amount="10.8",
        rate="1.08",
    )

    with patch.object(
        CurrencyConversionService,
        "convert_to_currency",
        new=AsyncMock(return_value=conversion_result),
    ) as convert_to_currency:
        response = await client.get(
            "/api/v1/convert-currency-to-favourite",
            params={"amount": 10, "currency": "EUR"},
        )

    assert response.status_code == 200
    assert response.json()["convertedAmount"] == "10.8"
    convert_to_currency.assert_awaited_once()
    assert convert_to_currency.await_args.kwargs["amount"] == Decimal("10")
    assert convert_to_currency.await_args.kwargs["from_currency"] == "EUR"
    assert convert_to_currency.await_args.kwargs["to_currency"] == "USD"

#verifica che l'endpoint di conversione valuta rifiuti i parametri non validi
@pytest.mark.asyncio
@pytest.mark.parametrize(
    "params",
    [
        {"amount": 0, "currency": "EUR"},
        {"amount": 10, "currency": "EU"},
    ],
)
async def test_convert_currency_validates_query_fields(
    client: AsyncClient, sample_user: User, params: dict[str, int | str]
):
    response = await client.get(
        "/api/v1/convert-currency-to-favourite",
        params=params,
    )

    assert response.status_code == 422

#verifica che l'endpoint di conversione valuta rifiuti le richieste non autenticate
@pytest.mark.asyncio
async def test_convert_currency_unauthorized(client: AsyncClient):
    app.dependency_overrides.clear()
    response = await client.get(
        "/api/v1/convert-currency-to-favourite",
        params={"amount": 10, "currency": "EUR"},
    )
    assert response.status_code == 401

#verifica che l'endpoint di conversione valuta gestisca correttamente l'indisponibilità dei tassi di cambio
@pytest.mark.asyncio
async def test_convert_currency_reports_unavailable_exchange_rate(
    client: AsyncClient, sample_user: User
):
    with patch.object(
        CurrencyConversionService,
        "convert_to_currency",
        new=AsyncMock(return_value=None),
    ):
        response = await client.get(
            "/api/v1/convert-currency-to-favourite",
            params={"amount": 10, "currency": "USD"},
        )

    assert response.status_code == 502
