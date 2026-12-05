import io

from PIL import Image, ImageOps

VALID_ROTATIONS = (0, 90, 180, 270)

_CLOCKWISE_TRANSPOSE = {
    90: Image.Transpose.ROTATE_270,
    180: Image.Transpose.ROTATE_180,
    270: Image.Transpose.ROTATE_90,
}

_JPEG_COMPATIBLE_MODES = {"RGB", "L", "CMYK"}


def normalize_rotation(degrees: int) -> int:
    rotation = degrees % 360
    if rotation not in VALID_ROTATIONS:
        raise ValueError("Rotation must be a multiple of 90 degrees.")
    return rotation


def rotate_image_bytes(raw_bytes: bytes, degrees: int) -> bytes:
    rotation = normalize_rotation(degrees)
    if rotation == 0:
        return raw_bytes

    with Image.open(io.BytesIO(raw_bytes)) as original:
        image_format = original.format or "PNG"
        icc_profile = original.info.get("icc_profile")
        img = ImageOps.exif_transpose(original).transpose(_CLOCKWISE_TRANSPOSE[rotation])

    save_kwargs: dict = {}
    if icc_profile:
        save_kwargs["icc_profile"] = icc_profile
    if image_format == "JPEG":
        if img.mode not in _JPEG_COMPATIBLE_MODES:
            img = img.convert("RGB")
        save_kwargs["quality"] = 95
    elif image_format == "WEBP":
        save_kwargs["quality"] = 95

    out = io.BytesIO()
    img.save(out, format=image_format, **save_kwargs)
    return out.getvalue()


def rotate_pdf_bytes(raw_bytes: bytes, degrees: int) -> bytes:
    import pypdf

    rotation = normalize_rotation(degrees)
    if rotation == 0:
        return raw_bytes

    reader = pypdf.PdfReader(io.BytesIO(raw_bytes))
    writer = pypdf.PdfWriter(clone_from=reader)
    for page in writer.pages:
        page.rotation = ((page.rotation or 0) + rotation) % 360

    out = io.BytesIO()
    writer.write(out)
    return out.getvalue()


def rotate_receipt_bytes(raw_bytes: bytes, degrees: int, *, is_pdf: bool) -> bytes:
    if is_pdf:
        return rotate_pdf_bytes(raw_bytes, degrees)
    return rotate_image_bytes(raw_bytes, degrees)
