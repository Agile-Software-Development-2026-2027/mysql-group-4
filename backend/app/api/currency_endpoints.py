from decimal import Decimal
from typing import Annotated
from fastapi import APIRouter, Depends, HTTPException, Query, status
from app.api.deps import get_currency_service
from app.db.models import User
from app.schemas.currency import CurrencyConversionDTO
from app.security import current_active_user
from app.services.currency_service import CurrencyConversionService

CurrencyServiceDependency = Annotated[CurrencyConversionService, Depends(get_currency_service)]
CurrentUser = Annotated[User, Depends(current_active_user)]

currency_router = APIRouter()

@currency_router.get("/convert-currency-to-favourite", response_model=CurrencyConversionDTO,status_code=status.HTTP_200_OK, summary="Convert currency to users' favourite currency")
async def convert_currency_to_favourite(
    user: CurrentUser,
    currency_service: CurrencyServiceDependency,
    amount: float = Query(..., gt=0),
    currency: str = Query(..., min_length=3, max_length=3, pattern=r"^[A-Za-z]{3}$"),
) -> CurrencyConversionDTO:
    conversion = await currency_service.convert_to_currency(
        amount=Decimal(str(amount)),
        from_currency=currency,
        to_currency=user.favourite_currency,
    )
    if conversion is None:
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail=f"Unable to retrieve exchange rate for currency '{currency.upper()}'.",
        )
    return conversion