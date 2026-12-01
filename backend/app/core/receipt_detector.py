from __future__ import annotations

import importlib.util
import io
import logging
import os
import threading
from abc import ABC, abstractmethod

import anyio
import cv2
import httpx
import numpy as np
from PIL import Image, ImageOps

from app.core.config import settings
from app.schemas.receipt_ai import BoundingBoxDTO, ReceiptDetectionResponseDTO

logger = logging.getLogger(__name__)


class BaseReceiptDetector(ABC):
    """Abstract interface for receipt bounding-box detection providers."""

    @abstractmethod
    async def detect(self, image_bytes: bytes) -> ReceiptDetectionResponseDTO:
        raise NotImplementedError


class OpenCVReceiptDetector(BaseReceiptDetector):
    """Local OpenCV fallback detector."""

    def _sync_detect(self, image_bytes: bytes) -> ReceiptDetectionResponseDTO:
        np_arr = np.frombuffer(image_bytes, np.uint8)
        img = cv2.imdecode(np_arr, cv2.IMREAD_COLOR)
        if img is None:
            raise ValueError("Unable to decode image for receipt detection.")

        img_h, img_w = img.shape[:2]
        img_area = img_h * img_w

        lab = cv2.cvtColor(img, cv2.COLOR_BGR2LAB)
        hsv = cv2.cvtColor(img, cv2.COLOR_BGR2HSV)
        l_channel = lab[:, :, 0].astype(np.float32)
        s_channel = hsv[:, :, 1].astype(np.float32)

        whiteness = np.clip(l_channel - 1.2 * s_channel, 0, 255).astype(np.uint8)
        whiteness = cv2.GaussianBlur(whiteness, (5, 5), 0)

        _, mask = cv2.threshold(whiteness, 0, 255, cv2.THRESH_BINARY + cv2.THRESH_OTSU)

        k_open = max(3, int(min(img_w, img_h) * 0.012) | 1)
        k_close = max(5, int(min(img_w, img_h) * 0.025) | 1)

        mask = cv2.morphologyEx(mask, cv2.MORPH_OPEN, np.ones((k_open, k_open), np.uint8))
        mask = cv2.morphologyEx(mask, cv2.MORPH_CLOSE, np.ones((k_close, k_close), np.uint8))

        def extract_candidates(binary_mask: np.ndarray) -> list[tuple[int, int, int, int]]:
            contours, _ = cv2.findContours(binary_mask, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
            found: list[tuple[int, int, int, int]] = []
            min_area = img_area * 0.015
            max_area = img_area * 0.95

            for cnt in contours:
                x, y, w, h = cv2.boundingRect(cnt)
                area = w * h
                if area < min_area or area > max_area:
                    continue
                if w < 30 or h < 30:
                    continue
                aspect = w / float(h)
                if aspect < 0.15 or aspect > 6.5:
                    continue
                found.append((x, y, w, h))
            return found

        candidates = extract_candidates(mask)

        if len(candidates) <= 1:
            gray = cv2.cvtColor(img, cv2.COLOR_BGR2GRAY)
            clahe = cv2.createCLAHE(clipLimit=2.0, tileGridSize=(8, 8))
            enhanced = clahe.apply(gray)
            blurred = cv2.GaussianBlur(enhanced, (5, 5), 0)
            edges = cv2.Canny(blurred, 40, 120)
            edges = cv2.morphologyEx(edges, cv2.MORPH_CLOSE, np.ones((k_close, k_close), np.uint8))
            edge_candidates = extract_candidates(edges)
            if len(edge_candidates) > len(candidates):
                candidates = edge_candidates

        def contains(outer: tuple[int, int, int, int], inner: tuple[int, int, int, int]) -> bool:
            ox, oy, ow, oh = outer
            ix, iy, iw, ih = inner
            margin = 10
            return (
                ix >= ox - margin
                and iy >= oy - margin
                and ix + iw <= ox + ow + margin
                and iy + ih <= oy + oh + margin
                and (ow * oh) > (iw * ih) * 1.4
            )

        filtered: list[tuple[int, int, int, int]] = []
        for box in candidates:
            inner_count = sum(1 for other in candidates if other != box and contains(box, other))
            if inner_count >= 2:
                continue
            filtered.append(box)

        filtered.sort(key=lambda b: b[2] * b[3], reverse=True)
        deduped: list[tuple[int, int, int, int]] = []
        for box in filtered:
            x1, y1, w1, h1 = box
            keep = True
            for kept in deduped:
                x2, y2, w2, h2 = kept
                ix1, iy1 = max(x1, x2), max(y1, y2)
                ix2, iy2 = min(x1 + w1, x2 + w2), min(y1 + h1, y2 + h2)
                inter = max(0, ix2 - ix1) * max(0, iy2 - iy1)
                union = w1 * h1 + w2 * h2 - inter
                if union > 0 and (inter / union) > 0.65:
                    keep = False
                    break
            if keep:
                deduped.append(box)

        if not deduped:
            deduped = [(0, 0, img_w, img_h)]

        row_tolerance = max(20, int(img_h * 0.08))
        deduped.sort(key=lambda b: (b[1] // row_tolerance, b[0]))

        boxes = [
            BoundingBoxDTO(x=int(x), y=int(y), width=int(w), height=int(h), page=0)
            for (x, y, w, h) in deduped
        ]
        return ReceiptDetectionResponseDTO(
            image_width=img_w,
            image_height=img_h,
            boxes=boxes,
        )

    async def detect(self, image_bytes: bytes) -> ReceiptDetectionResponseDTO:
        return await anyio.to_thread.run_sync(self._sync_detect, image_bytes)


class RemoteReceiptDetector(BaseReceiptDetector):
    """Model-agnostic HTTP client for a remote object detection microservice (e.g. GroundingDINO on Colab)."""

    def __init__(self, api_url: str, timeout: float = 60.0) -> None:
        self.api_url = api_url.rstrip("/")
        self.timeout = timeout

    async def detect(self, image_bytes: bytes) -> ReceiptDetectionResponseDTO:
        if not self.api_url:
            raise ValueError("DETECTOR_API_URL is not configured.")

        files = {"file": ("receipt.jpg", image_bytes, "image/jpeg")}
        async with httpx.AsyncClient(timeout=self.timeout) as client:
            resp = await client.post(f"{self.api_url}/detect", files=files)
            resp.raise_for_status()
            data = resp.json()

        boxes = [
            BoundingBoxDTO(
                x=int(b["x"]),
                y=int(b["y"]),
                width=int(b["width"]),
                height=int(b["height"]),
                page=int(b.get("page", 0)),
            )
            for b in data.get("boxes", [])
        ]
        return ReceiptDetectionResponseDTO(
            image_width=int(data["image_width"]),
            image_height=int(data["image_height"]),
            boxes=boxes,
        )


class FallbackReceiptDetector(BaseReceiptDetector):
    """Wraps a primary detector with an automatic fallback detector."""

    def __init__(self, primary: BaseReceiptDetector, fallback: BaseReceiptDetector) -> None:
        self.primary = primary
        self.fallback = fallback

    async def detect(self, image_bytes: bytes) -> ReceiptDetectionResponseDTO:
        try:
            result = await self.primary.detect(image_bytes)
            if result.boxes:
                return result
            logger.warning("Primary receipt detector returned 0 boxes; falling back to OpenCV.")
        except httpx.TimeoutException:
            logger.warning("Primary receipt detector timed out; falling back to OpenCV.")
        except Exception as exc:
            logger.warning("Primary receipt detector failed (%s); falling back to OpenCV.", exc)

        return await self.fallback.detect(image_bytes)


class LocalGroundingDINOReceiptDetector(BaseReceiptDetector):
    """In-process MM-Grounding-DINO Large (Hybrid v2) detector with lazy model loading.

    Requires optional packages `torch` and `transformers`. When absent, falls back cleanly
    to OpenCV via FallbackReceiptDetector without breaking lightweight installs or CI.
    """

    _lock = threading.Lock()
    _processor = None
    _model = None
    _device: str = "cpu"

    def __init__(self, model_id: str | None = None) -> None:
        self.model_id = model_id or os.getenv(
            "GDINO_MODEL_ID", "openmmlab-community/mm_grounding_dino_large_all"
        )

    @staticmethod
    def is_available() -> bool:
        return (
            importlib.util.find_spec("torch") is not None
            and importlib.util.find_spec("transformers") is not None
        )

    def _ensure_loaded(self):
        if self._model is not None and self._processor is not None:
            return self._processor, self._model, self._device
        with self._lock:
            if self._model is None or self._processor is None:
                import torch
                from transformers import AutoModelForZeroShotObjectDetection, AutoProcessor

                device = "cuda" if torch.cuda.is_available() else "cpu"
                logger.info("Loading %s on %s...", self.model_id, device)
                processor = AutoProcessor.from_pretrained(self.model_id)
                model = AutoModelForZeroShotObjectDetection.from_pretrained(self.model_id).to(device)
                model.eval()
                type(self)._processor = processor
                type(self)._model = model
                type(self)._device = device
                logger.info("Loaded %s on %s.", self.model_id, device)
        return self._processor, self._model, self._device

    @staticmethod
    def _compute_ink_mask(img_rgb: np.ndarray) -> np.ndarray:
        gray = cv2.cvtColor(img_rgb, cv2.COLOR_RGB2GRAY)
        ink = cv2.adaptiveThreshold(
            gray, 255, cv2.ADAPTIVE_THRESH_GAUSSIAN_C, cv2.THRESH_BINARY_INV, 25, 18
        )
        return cv2.morphologyEx(ink, cv2.MORPH_OPEN, np.ones((2, 2), np.uint8))

    @staticmethod
    def _has_printed_text(
        ink_mask: np.ndarray,
        box: tuple[int, int, int, int],
        min_ratio: float = 0.006,
        min_pixels: int = 400,
    ) -> bool:
        x, y, bw, bh = box
        mx, my = int(bw * 0.08), int(bh * 0.08)
        roi = ink_mask[y + my : y + bh - my, x + mx : x + bw - mx]
        if roi.size == 0:
            return False
        px = int(np.count_nonzero(roi))
        return px >= min_pixels and (px / float(roi.size)) >= min_ratio

    @staticmethod
    def _find_strong_horizontal_paper_seam(
        img_rgb: np.ndarray, box: tuple[int, int, int, int]
    ) -> int | None:
        x, y, bw, bh = box
        if bh / float(max(1, bw)) < 3.8:
            return None
        gray = cv2.cvtColor(img_rgb[y : y + bh, x : x + bw], cv2.COLOR_RGB2GRAY)
        y_start, y_end = int(bh * 0.30), int(bh * 0.70)
        sobel_y = np.abs(cv2.Sobel(gray, cv2.CV_32F, 0, 1, ksize=3))
        band = sobel_y[y_start:y_end, int(bw * 0.08) : int(bw * 0.92)]
        row_p25 = np.percentile(band, 25, axis=1)
        best_rel = int(np.argmax(row_p25))
        return (y + y_start + best_rel) if row_p25[best_rel] >= 35.0 else None

    @staticmethod
    def _recover_uncovered_text_blocks(
        ink_mask: np.ndarray,
        existing_boxes: list[tuple[int, int, int, int, float]],
        w: int,
        h: int,
    ) -> list[tuple[int, int, int, int, float]]:
        uncovered = ink_mask.copy()
        margin_y = int(h * 0.025)
        uncovered[:margin_y, :] = 0
        uncovered[h - margin_y :, :] = 0
        for x, y, bw, bh, _ in existing_boxes:
            pad = 12
            uncovered[
                max(0, y - pad) : min(h, y + bh + pad),
                max(0, x - pad) : min(w, x + bw + pad),
            ] = 0
        horiz = cv2.morphologyEx(uncovered, cv2.MORPH_OPEN, np.ones((1, 80), np.uint8))
        vert = cv2.morphologyEx(uncovered, cv2.MORPH_OPEN, np.ones((80, 1), np.uint8))
        uncovered = cv2.subtract(
            uncovered, cv2.dilate(cv2.bitwise_or(horiz, vert), np.ones((5, 5), np.uint8))
        )
        kx, ky = max(11, int(w * 0.022) | 1), max(15, int(h * 0.022) | 1)
        dilated = cv2.dilate(uncovered, np.ones((ky, kx), np.uint8), iterations=1)
        contours, _ = cv2.findContours(dilated, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
        img_area = w * h
        recovered: list[tuple[int, int, int, int, float]] = []
        for cnt in contours:
            x, y, bw, bh = cv2.boundingRect(cnt)
            if (bw * bh) / img_area < 0.025 or bw < int(w * 0.14) or bh < int(h * 0.12):
                continue
            ink_pixels = int(np.count_nonzero(uncovered[y : y + bh, x : x + bw]))
            if ink_pixels < 1500 or (ink_pixels / float(bw * bh)) < 0.015:
                continue
            pad = 12
            nx, ny = max(0, x - pad), max(0, y - pad)
            nr, nb = min(w, x + bw + pad), min(h, y + bh + pad)
            recovered.append((nx, ny, nr - nx, nb - ny, 0.20))
        return recovered

    def _sync_detect(self, image_bytes: bytes) -> ReceiptDetectionResponseDTO:
        import torch

        processor, model, device = self._ensure_loaded()
        img = ImageOps.exif_transpose(Image.open(io.BytesIO(image_bytes))).convert("RGB")
        w, h = img.size
        img_area = w * h
        img_np = np.asarray(img)
        ink_mask = self._compute_ink_mask(img_np)

        inputs = processor(
            images=img, text=[["receipt", "ticket", "invoice", "bill"]], return_tensors="pt"
        ).to(device)
        with torch.no_grad():
            outputs = model(**inputs)

        results = processor.post_process_grounded_object_detection(
            outputs, threshold=0.22, text_threshold=0.22, target_sizes=[(h, w)]
        )[0]

        labels = results.get("text_labels") or results.get("labels") or [""] * len(results["boxes"])
        raw_boxes: list[tuple[int, int, int, int, float]] = []
        for box, score, lbl in zip(results["boxes"].tolist(), results["scores"].tolist(), labels):
            if not lbl or not str(lbl).strip():
                continue
            x1, y1, x2, y2 = box
            left = max(0, min(int(round(x1)), w - 1))
            top = max(0, min(int(round(y1)), h - 1))
            right = max(left + 1, min(int(round(x2)), w))
            bottom = max(top + 1, min(int(round(y2)), h))
            bw, bh = right - left, bottom - top
            if (
                bw >= max(20, int(w * 0.05))
                and bh >= max(20, int(h * 0.05))
                and self._has_printed_text(ink_mask, (left, top, bw, bh))
            ):
                raw_boxes.append((left, top, bw, bh, float(score)))

        raw_boxes.sort(key=lambda b: b[4], reverse=True)
        deduped: list[tuple[int, int, int, int, float]] = []
        for x1, y1, w1, h1, score in raw_boxes:
            keep = True
            for x2, y2, w2, h2, _ in deduped:
                ix1, iy1 = max(x1, x2), max(y1, y2)
                ix2, iy2 = min(x1 + w1, x2 + w2), min(y1 + h1, y2 + h2)
                inter = max(0, ix2 - ix1) * max(0, iy2 - iy1)
                union = w1 * h1 + w2 * h2 - inter
                if union > 0 and (inter / union) > 0.45:
                    keep = False
                    break
            if keep:
                deduped.append((x1, y1, w1, h1, score))

        def contains(o: tuple[int, int, int, int, float], i: tuple[int, int, int, int, float]) -> bool:
            ox, oy, ow, oh = o[:4]
            ix, iy, iw, ih = i[:4]
            ix1, iy1 = max(ox, ix), max(oy, iy)
            ix2, iy2 = min(ox + ow, ix + iw), min(oy + oh, iy + ih)
            inter = max(0, ix2 - ix1) * max(0, iy2 - iy1)
            i_area = iw * ih
            return i_area > 0 and (inter / i_area) >= 0.85 and (ow * oh) > i_area * 1.35

        step2 = []
        for b in deduped:
            inners = [o for o in deduped if o != b and contains(b, o)]
            b_area_ratio = (b[2] * b[3]) / img_area
            if b_area_ratio > 0.65 and any((o[2] * o[3]) / img_area >= 0.08 for o in inners):
                continue
            if len(inners) >= 2 and b_area_ratio > 0.45:
                continue
            step2.append(b)

        step3 = [b for b in step2 if not any(contains(o, b) for o in step2 if o != b)]
        step3.sort(key=lambda b: b[4], reverse=True)
        remaining_ink = ink_mask.copy()
        gdino_clean = []
        for b in step3:
            if not self._has_printed_text(remaining_ink, b[:4], min_ratio=0.004, min_pixels=350):
                continue
            gdino_clean.append(b)
            x, y, bw, bh = b[:4]
            remaining_ink[y : y + bh, x : x + bw] = 0

        gdino_final = []
        for b in gdino_clean:
            seam_y = self._find_strong_horizontal_paper_seam(img_np, b[:4])
            if seam_y is not None:
                x, y, bw, bh, score = b
                corroborated = any(
                    o != b and contains(b, o) and abs(o[1] - seam_y) <= 40 and o[2] >= bw * 0.7
                    for o in deduped
                )
                if corroborated:
                    top_box = (x, y, bw, seam_y - y, score)
                    bot_box = (x, seam_y, bw, (y + bh) - seam_y, score)
                    if self._has_printed_text(ink_mask, top_box[:4]) and self._has_printed_text(
                        ink_mask, bot_box[:4]
                    ):
                        gdino_final.extend([top_box, bot_box])
                        continue
            gdino_final.append(b)

        final_boxes = gdino_final + self._recover_uncovered_text_blocks(ink_mask, gdino_final, w, h)
        row_tol = max(20, int(h * 0.08))
        final_boxes.sort(key=lambda b: (b[1] // row_tol, b[0]))

        boxes = [
            BoundingBoxDTO(x=int(x), y=int(y), width=int(bw), height=int(bh), page=0)
            for (x, y, bw, bh, _) in final_boxes
        ]
        return ReceiptDetectionResponseDTO(image_width=w, image_height=h, boxes=boxes)

    async def detect(self, image_bytes: bytes) -> ReceiptDetectionResponseDTO:
        return await anyio.to_thread.run_sync(self._sync_detect, image_bytes)


def get_receipt_detector() -> BaseReceiptDetector:
    """Factory that returns the configured receipt detector provider."""
    provider = settings.RECEIPT_DETECTOR_PROVIDER.strip().lower()
    fallback = OpenCVReceiptDetector()

    if provider == "opencv":
        return fallback

    if provider in ("remote", "auto") and settings.DETECTOR_API_URL.strip():
        primary = RemoteReceiptDetector(
            api_url=settings.DETECTOR_API_URL,
            timeout=settings.RECEIPT_AI_TIMEOUT_SECONDS,
        )
        return FallbackReceiptDetector(primary=primary, fallback=fallback)

    if provider == "local_gdino" or (
        provider in ("remote", "auto") and LocalGroundingDINOReceiptDetector.is_available()
    ):
        return FallbackReceiptDetector(
            primary=LocalGroundingDINOReceiptDetector(),
            fallback=fallback,
        )

    return fallback