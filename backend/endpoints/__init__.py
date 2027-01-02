from fastapi import APIRouter
from .general import router as general_router
from .auth import router as auth_router
from .bootstrap import router as bootstrap_router
from .labeling import router as labeling_router
from .attendance import router as attendance_router
from .members import router as members_router
from .meeting_hours import router as meeting_hours_router
from .notifications import router as notifications_router
from .push import router as push_router
from .kiosk import router as kiosk_router
from .tags import router as tags_router
from .events import router as events_router
from .tasks import router as tasks_router
from .board import router as board_router
from .parts import router as parts_router
from .part_files import router as part_files_router
from .inventory import router as inventory_router, spares_router
from .cad import router as cad_router
from .dev_auth import router as dev_auth_router, dev_mode_enabled

router = APIRouter()
router.include_router(general_router)
router.include_router(bootstrap_router, prefix="/bootstrap")
router.include_router(auth_router, prefix="/auth")
router.include_router(labeling_router, prefix="/labeling")
router.include_router(attendance_router, prefix="/attendance")
router.include_router(members_router, prefix="/members")
router.include_router(meeting_hours_router, prefix="/meeting-hours")
router.include_router(notifications_router, prefix="/notifications")
router.include_router(push_router, prefix="/push")
router.include_router(kiosk_router, prefix="/kiosk")
router.include_router(tags_router, prefix="/tags")
router.include_router(events_router, prefix="/events")
router.include_router(tasks_router, prefix="/tasks")
router.include_router(board_router, prefix="/board")
# Before the parts router, so GET /parts/config isn't read as a part id.
router.include_router(part_files_router, prefix="/parts")
router.include_router(parts_router, prefix="/parts")
router.include_router(spares_router, prefix="/parts")
router.include_router(inventory_router, prefix="/inventory")
router.include_router(cad_router, prefix="/cad")

# Sign in without Google, for testing on a phone. Development only: a deployed
# server (ENV=production) has no such routes. See endpoints/dev_auth.py.
if dev_mode_enabled():
    router.include_router(dev_auth_router, prefix="/auth/dev")
