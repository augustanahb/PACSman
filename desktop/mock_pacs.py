"""Synthetic PACS with three small CT studies and no patient data. Supports C-FIND, C-GET, C-MOVE and C-ECHO.

Accession SYNTH001 belongs to one study. DUP001 belongs to two studies.

C-MOVE needs to know where each destination AE Title lives. RADIANT at 127.0.0.1:11112 is built in; add
others with --dest AE_TITLE=HOST:PORT (repeatable).
"""
import sys
from datetime import date
from struct import pack

from pydicom.dataset import Dataset, FileMetaDataset
from pydicom.uid import ExplicitVRLittleEndian, generate_uid
from pynetdicom import AE, evt
from pynetdicom.sop_class import (
    CTImageStorage, PatientRootQueryRetrieveInformationModelFind,
    PatientRootQueryRetrieveInformationModelGet, PatientRootQueryRetrieveInformationModelMove,
    StudyRootQueryRetrieveInformationModelFind, StudyRootQueryRetrieveInformationModelGet,
    StudyRootQueryRetrieveInformationModelMove, Verification,
)

ROOT = "1.2.826.0.1.3680043.10.543"
# Study Instance UID: accession number and description
STUDIES = {
    f"{ROOT}.4242": ("SYNTH001", "Synthetic CT phantom"),
    f"{ROOT}.4243": ("DUP001", "Synthetic duplicate A"),
    f"{ROOT}.4244": ("DUP001", "Synthetic duplicate B"),
}
SIZE = 128
DESTINATIONS = {"RADIANT": ("127.0.0.1", 11112)}


def make_images(study, accession, description):
    images = []
    for series in range(1, 3):
        for index in range(1, 9):
            ds = Dataset()
            ds.file_meta = FileMetaDataset()
            ds.file_meta.TransferSyntaxUID = ExplicitVRLittleEndian
            ds.SOPClassUID = CTImageStorage
            ds.SOPInstanceUID = f"{study}.{series}.{index}"
            ds.StudyInstanceUID = study
            ds.SeriesInstanceUID = f"{study}.{series}"
            ds.FrameOfReferenceUID = f"{study}.99"
            ds.PatientName = "SYNTHETIC^DEMO"
            ds.PatientID = "DEMO001"
            ds.PatientBirthDate = "19720615"
            ds.PatientSex = "F"
            ds.Modality = "CT"
            ds.StudyDate = date.today().strftime("%Y%m%d")
            ds.StudyTime = "120000"
            ds.StudyID = "DEMO"
            ds.AccessionNumber = accession
            ds.StudyDescription = description
            ds.SeriesNumber = series
            ds.SeriesDescription = f"Phantom series {series}"
            ds.InstanceNumber = index
            ds.Rows = ds.Columns = SIZE
            ds.SamplesPerPixel = 1
            ds.PhotometricInterpretation = "MONOCHROME2"
            ds.BitsAllocated = 16
            ds.BitsStored = 12
            ds.HighBit = 11
            ds.PixelRepresentation = 1
            ds.PixelSpacing = [1, 1]
            ds.SliceThickness = 2
            ds.ImageOrientationPatient = [1, 0, 0, 0, 1, 0]
            ds.ImagePositionPatient = [0, 0, index * 2]
            ds.RescaleIntercept = 0
            ds.RescaleSlope = 1
            ds.WindowCenter = 40
            ds.WindowWidth = 400
            values = []
            for y in range(SIZE):
                for x in range(SIZE):
                    circle = (x - 64) ** 2 + (y - 64) ** 2
                    insert = (x - 45 - index * 3) ** 2 + (y - (45 + 12 * series)) ** 2
                    values.append(260 if insert < 90 else (40 + x if circle < 2200 else -850))
            ds.PixelData = pack(f"<{len(values)}h", *values)
            images.append(ds)
    return images


IMAGES = {study: make_images(study, *labels) for study, labels in STUDIES.items()}


def matching_study(request, images):
    """Return the C-FIND answer for one study, or None if it does not match."""
    from re import escape, fullmatch

    result = Dataset()
    for element in request:
        key = element.keyword
        if key == "NumberOfStudyRelatedInstances":
            value = len(images)
        else:
            value = "CT" if key == "ModalitiesInStudy" else images[0].get(key)
        if value is not None:
            pattern = str(element.value or "")
            if key == "StudyDate" and "-" in pattern:
                start, end = pattern.split("-", 1)
                matches = (not start or start <= str(value)) and (not end or str(value) <= end)
            else:
                wildcard = escape(pattern).replace(r"\*", ".*").replace(r"\?", ".")
                matches = not pattern or fullmatch(wildcard, str(value)) is not None
            if not matches:
                return None
            setattr(result, key, value)
    result.QueryRetrieveLevel = "STUDY"
    return result


def find(event):
    request = event.identifier
    if request.QueryRetrieveLevel != "STUDY":
        yield 0xA900, None
        return
    print("C-FIND accession:", request.get("AccessionNumber") or "any", flush=True)
    for images in IMAGES.values():
        result = matching_study(request, images)
        if result:
            yield 0xFF00, result


def requested_images(request):
    if request.QueryRetrieveLevel != "STUDY" or request.get("PatientID", "DEMO001") != "DEMO001":
        return []
    images = IMAGES.get(request.StudyInstanceUID, [])
    print("Sending", len(images), "images", flush=True)
    return images


def get(event):
    request = event.identifier
    selected = requested_images(request)
    yield len(selected)
    for ds in selected:
        if event.is_cancelled:
            yield 0xFE00, None
            return
        yield 0xFF00, ds


def move(event):
    destination = DESTINATIONS.get(event.move_destination)
    if destination is None:
        yield None, None  # unknown destination: pynetdicom answers 0xA801
        return
    yield destination
    request = event.identifier
    selected = requested_images(request)
    yield len(selected)
    for ds in selected:
        if event.is_cancelled:
            yield 0xFE00, None
            return
        yield 0xFF00, ds


if __name__ == "__main__":
    for argument in sys.argv[1:]:
        if argument.startswith("--dest="):
            title, _, address = argument[7:].partition("=")
            host, _, port = address.rpartition(":")
            DESTINATIONS[title] = (host, int(port))
    ae = AE(ae_title="DEMO_PACS")
    ae.require_called_aet = True
    for context in (StudyRootQueryRetrieveInformationModelFind, StudyRootQueryRetrieveInformationModelGet,
                    StudyRootQueryRetrieveInformationModelMove, PatientRootQueryRetrieveInformationModelFind,
                    PatientRootQueryRetrieveInformationModelGet, PatientRootQueryRetrieveInformationModelMove,
                    Verification):
        ae.add_supported_context(context)
    ae.add_supported_context(CTImageStorage, ExplicitVRLittleEndian, scu_role=False, scp_role=True)
    ae.add_requested_context(CTImageStorage, ExplicitVRLittleEndian)  # for C-MOVE sub-operations
    print("Synthetic PACS listening on 127.0.0.1:11113 (DEMO_PACS)", flush=True)
    print("C-MOVE destinations:", ", ".join(f"{k}={h}:{p}" for k, (h, p) in DESTINATIONS.items()), flush=True)
    ae.start_server(("127.0.0.1", 11113), evt_handlers=[
        (evt.EVT_C_FIND, find), (evt.EVT_C_GET, get), (evt.EVT_C_MOVE, move)])
