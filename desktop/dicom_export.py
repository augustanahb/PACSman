"""Render cached DICOM images for desktop JPEG and MP4 export."""

from contextlib import closing

import numpy as np
from imageio_ffmpeg import write_frames
from PIL import Image
from pydicom import dcmread
from pydicom.pixels import apply_modality_lut, apply_voi_lut, iter_pixels


def image_order(path):
    header = dcmread(path, stop_before_pixels=True, specific_tags=[
        "ImagePositionPatient", "ImageOrientationPatient", "InstanceNumber",
    ])
    position = header.get("ImagePositionPatient")
    orientation = header.get("ImageOrientationPatient")
    instance = int(header.get("InstanceNumber") or 0)
    if position is not None and orientation is not None:
        normal = np.cross(np.asarray(orientation[:3], dtype=float), np.asarray(orientation[3:], dtype=float))
        return (0, float(normal @ np.asarray(position, dtype=float)), instance)
    return (1, instance, 0)


def render_frame(frame, dataset):
    interpretation = dataset.PhotometricInterpretation
    if dataset.SamplesPerPixel > 1:
        if frame.dtype != np.uint8:
            scale = 255 / ((1 << dataset.BitsStored) - 1)
            frame = np.clip(np.rint(frame * scale), 0, 255).astype(np.uint8)
        return Image.fromarray(frame)

    values = apply_modality_lut(frame, dataset)
    if dataset.get("VOILUTSequence"):
        values = apply_voi_lut(values, dataset)
        low, high = 0, (1 << int(dataset.VOILUTSequence[0].LUTDescriptor[2])) - 1
    elif "WindowCenter" in dataset and "WindowWidth" in dataset:
        low_bit = -(1 << (dataset.BitsStored - 1)) if dataset.PixelRepresentation else 0
        limits = np.array([low_bit, low_bit + (1 << dataset.BitsStored) - 1], dtype=float)
        # Use the same output range as the DICOM windowing implementation.
        if dataset.get("ModalityLUTSequence"):
            limits = np.array([0, (1 << int(dataset.ModalityLUTSequence[0].LUTDescriptor[2])) - 1])
        elif dataset.get("RescaleSlope") is not None and dataset.get("RescaleIntercept") is not None:
            limits = limits * float(dataset.RescaleSlope) + float(dataset.RescaleIntercept)
        low, high = sorted(limits)
        values = apply_voi_lut(values, dataset)
    else:
        low, high = float(values.min()), float(values.max())
    scaled = np.clip((values.astype(float) - low) * (255 / max(high - low, 1e-12)), 0, 255)
    pixels = np.rint(scaled).astype(np.uint8)
    if interpretation == "MONOCHROME1":
        pixels = 255 - pixels
    return Image.fromarray(pixels)


def series_frames(paths, progress):
    """Yield every frame in order. After each, progress gets how many files are done; a clip counts bit by bit."""
    def order(path):
        progress(0)
        return image_order(path)

    for number, path in enumerate(sorted(paths, key=order)):
        dataset = dcmread(path)
        if not any(tag in dataset for tag in ("PixelData", "FloatPixelData", "DoubleFloatPixelData")):
            progress(number + 1)
            continue
        frames = max(1, int(dataset.get("NumberOfFrames") or 1))
        for count, frame in enumerate(iter_pixels(dataset), 1):
            yield render_frame(frame, dataset)
            progress(number + min(1, count / frames))


def write_series_images(paths, directory, progress):
    count = 0
    for count, frame in enumerate(series_frames(paths, progress), 1):
        directory.mkdir(parents=True, exist_ok=True)
        frame.save(directory / f"Image-{count:06d}.jpg", quality=95, subsampling=0)
    return count


def write_series_video(paths, target, fps, progress):
    with closing(series_frames(paths, progress)) as frames:
        first = next(frames, None)
        if first is None:
            return 0
        target.parent.mkdir(parents=True, exist_ok=True)
        width, height = first.size
        # H.264 with broadly supported 4:2:0 chroma requires even dimensions.
        size = (width + width % 2, height + height % 2)
        with closing(write_frames(
            str(target), size, fps=fps, codec="libx264", macro_block_size=1,
            output_params=["-preset", "fast", "-movflags", "+faststart"],
        )) as encoder:
            encoder.send(None)

            def write_frame(frame):
                if frame.size != (width, height):
                    raise ValueError("The series has mixed image dimensions.")
                rgb = Image.new("RGB", size)
                rgb.paste(frame)
                encoder.send(rgb.tobytes())

            write_frame(first)
            for frame in frames:
                write_frame(frame)
    if not target.is_file() or target.stat().st_size == 0:
        raise RuntimeError("MP4 encoder did not produce a video.")
    return 1
