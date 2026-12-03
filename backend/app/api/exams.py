"""The common entrance exam: centres, exam numbers and PINs, registers, marks, ranking, cut-off, results and offers.

How a school runs it:
1. Set up the exam: name, date, classes, subjects (each out of its own mark), number prefix, centres.
2. Open registration. Families applying online choose a centre and get an exam number and PIN at once
   (or the school registers applicants in bulk). Exam numbers look like JMC27/03/0145 (prefix / centre / serial).
3. Print each centre's register (photo, number, name, signature) for the supervisor.
4. After the exam, type or paste the marks (from Excel: exam number then one mark per subject). ABS for absent.
5. See the ranking, the spread and each centre's average. Choose the cut-off (and, if wanted, the number of places):
   the screen shows how many pass before anything is saved.
6. Publish: each candidate passes or not, families check the result with exam number and PIN, and the school
   offers places to everyone who passed in one go.
"""
import re
import secrets
import uuid
from collections import Counter, defaultdict
from datetime import date, datetime, timedelta, timezone

from fastapi import APIRouter, Depends, HTTPException, Query, status
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.api.academics import LEVELS
from app.api.access import not_found
from app.api.admissions import by_code, log, need_school, school_classes, settings_for
from app.api.deps import current_user
from app.api.staff_day import now_wat
from app.core import rights
from app.core.db import get_db
from app.models import Application, EntranceExam, ExamCandidate, ExamCentre, School, User

router = APIRouter(prefix="/api", tags=["entrance exam"])

STATES = {"setup": "Being set up", "open": "Registration open", "closed": "Registration closed", "published": "Results out"}


def now() -> datetime:
    return datetime.now(timezone.utc)


def note(e: EntranceExam, text: str, by: str | None) -> None:
    e.history = [*(e.history or []), {"at": now().isoformat(), "text": text, "by": by}]


def need_exam(db: Session, user: User, exam_id: uuid.UUID) -> tuple[EntranceExam, School]:
    e = db.get(EntranceExam, exam_id)
    if not e:
        raise not_found("Exam")
    return e, need_school(db, user, e.school_id)


def may_change(db: Session, user: User, school: School) -> bool:
    return rights.has(user, school, "students.change", db) and not rights.acting(user)


def must_change(db: Session, user: User, school: School) -> None:
    if not may_change(db, user, school):
        raise HTTPException(status.HTTP_403_FORBIDDEN, "You can look but not change admissions")


def centres_of(db: Session, e: EntranceExam) -> list[ExamCentre]:
    return list(db.scalars(select(ExamCentre).where(ExamCentre.exam_id == e.id).order_by(ExamCentre.position, ExamCentre.code)))


def open_exam_for(db: Session, school_id: uuid.UUID, level: str | None = None) -> EntranceExam | None:
    """The exam families can register for now (the newest open one that takes this class)."""
    for e in db.scalars(select(EntranceExam).where(EntranceExam.school_id == school_id, EntranceExam.status == "open").order_by(EntranceExam.created_at.desc())):
        if level is None or not e.levels or level in e.levels:
            return e
    return None


def make_pin(db: Session, e: EntranceExam) -> str:
    return f"{secrets.randbelow(900000) + 100000}"


def register(db: Session, e: EntranceExam, a: Application, centre: ExamCentre | None, by: str | None) -> ExamCandidate:
    """Give an applicant an exam number and PIN for this exam (once)."""
    have = db.scalar(select(ExamCandidate).where(ExamCandidate.exam_id == e.id, ExamCandidate.application_id == a.id))
    if have:
        if centre and have.centre_id != centre.id and e.status != "published":
            have.centre_id = centre.id
            have.number = f"{e.prefix}/{centre.code}/{have.seq:04d}"
            log(a, f"Exam centre changed to {centre.name}: {have.number}", by)
        return have
    seq = (db.scalar(select(func.max(ExamCandidate.seq)).where(ExamCandidate.exam_id == e.id)) or 0) + 1
    code = centre.code if centre else "00"
    c = ExamCandidate(id=uuid.uuid4(), exam_id=e.id, application_id=a.id, centre_id=centre.id if centre else None, seq=seq,
                      number=f"{e.prefix}/{code}/{seq:04d}", pin=make_pin(db, e), absent=False, scores={})
    db.add(c)
    if a.status in ("new", "reviewing"):
        a.status = "test_booked"
    log(a, f"Registered for {e.name}: exam number {c.number}" + (f", centre {centre.name}" if centre else ""), by)
    db.flush()
    return c


def pct_average(e: EntranceExam, scores: dict) -> float | None:
    subs = e.subjects or []
    if not subs or any(scores.get(s["name"]) is None for s in subs):
        return None
    return round(sum(100 * scores[s["name"]] / (s.get("max") or 100) for s in subs) / len(subs), 1)


def ranks(cands: list[ExamCandidate]) -> dict:
    """Position among everyone who sat, ties shared: 1st, =2nd, =2nd, 4th."""
    sat = sorted((c for c in cands if c.average is not None and not c.absent), key=lambda c: -c.average)
    out, i = {}, 0
    while i < len(sat):
        j = i
        while j < len(sat) and sat[j].average == sat[i].average:
            j += 1
        n = i + 1
        suf = "th" if 10 <= n % 100 <= 20 else {1: "st", 2: "nd", 3: "rd"}.get(n % 10, "th")
        for c in sat[i:j]:
            out[c.id] = ("=" if j - i > 1 else "") + f"{n}{suf}"
        i = j
    return out


def would_pass(cands: list[ExamCandidate], cut_off: float | None, places: int | None) -> set:
    sat = sorted((c for c in cands if c.average is not None and not c.absent), key=lambda c: -c.average)
    ok = [c for c in sat if cut_off is None or c.average >= cut_off]
    if places:
        if len(ok) > places:
            line = ok[places - 1].average           # everyone tied with the last place passes too
            ok = [c for c in ok if c.average >= line]
    return {c.id for c in ok}


# ---------- Out ----------

def exam_out(db: Session, e: EntranceExam, full: bool = False) -> dict:
    cents = centres_of(db, e)
    cands = list(db.scalars(select(ExamCandidate).where(ExamCandidate.exam_id == e.id)))
    per = Counter(c.centre_id for c in cands)
    marked = sum(1 for c in cands if c.average is not None or c.absent)
    out = {"id": str(e.id), "name": e.name, "levels": e.levels or [], "sit_on": e.sit_on.isoformat() if e.sit_on else None, "subjects": e.subjects or [],
           "prefix": e.prefix, "status": e.status, "state": STATES.get(e.status, e.status), "auto_register": e.auto_register, "instructions": e.instructions,
           "cut_off": e.cut_off, "places": e.places, "show_scores": e.show_scores, "published_at": e.published_at.isoformat() if e.published_at else None,
           "candidates": len(cands), "marked": marked, "passed": sum(1 for c in cands if c.result == "pass"),
           "centres": [{"id": str(c.id), "code": c.code, "name": c.name, "address": c.address, "capacity": c.capacity, "supervisor": c.supervisor,
                        "phone": c.phone, "candidates": per.get(c.id, 0)} for c in cents]}
    if not full:
        return out
    apps = {a.id: a for a in db.scalars(select(Application).where(Application.id.in_([c.application_id for c in cands] or [uuid.uuid4()])))}
    cmap = {c.id: c for c in cents}
    pos = ranks(cands)
    rows = []
    for c in sorted(cands, key=lambda c: (cmap[c.centre_id].position if c.centre_id in cmap else 999, c.seq)):
        a = apps[c.application_id]
        rows.append({"id": str(c.id), "application_id": str(a.id), "number": c.number, "pin": c.pin, "centre_id": str(c.centre_id) if c.centre_id else None,
                     "name": f"{a.last_name.upper()}, {a.first_name}" + (f" {a.middle_name}" if a.middle_name else ""), "first_name": a.first_name,
                     "gender": a.gender, "level": a.level, "photo": a.photo, "app_number": a.number, "app_status": a.status, "parent_phone": a.parent_phone,
                     "absent": c.absent, "scores": c.scores or {}, "average": c.average, "position": pos.get(c.id), "result": c.result})
    # The picture: spread of averages, each centre and each subject, and how many pass at each mark.
    sat = [c for c in cands if c.average is not None and not c.absent]
    bands = [{"from": lo, "to": lo + 9 if lo < 90 else 100, "n": sum(1 for c in sat if lo <= c.average < lo + 10 or (lo == 90 and c.average == 100))} for lo in range(0, 100, 10)]
    by_centre = []
    for ce in cents:
        xs = [c.average for c in sat if c.centre_id == ce.id]
        by_centre.append({"id": str(ce.id), "code": ce.code, "name": ce.name, "candidates": per.get(ce.id, 0), "sat": len(xs),
                          "absent": sum(1 for c in cands if c.centre_id == ce.id and c.absent), "average": round(sum(xs) / len(xs), 1) if xs else None,
                          "best": max(xs) if xs else None})
    by_subject = []
    for s in e.subjects or []:
        xs = [100 * c.scores[s["name"]] / (s.get("max") or 100) for c in sat if c.scores.get(s["name"]) is not None]
        by_subject.append({"name": s["name"], "max": s.get("max") or 100, "average": round(sum(xs) / len(xs), 1) if xs else None})
    curve = [{"cut_off": m, "pass": sum(1 for c in sat if c.average >= m)} for m in range(30, 91, 5)]
    out.update({"rows": rows, "sat": len(sat), "absent": sum(1 for c in cands if c.absent), "bands": bands, "by_centre": by_centre, "by_subject": by_subject,
                "curve": curve, "average": round(sum(c.average for c in sat) / len(sat), 1) if sat else None, "history": list(reversed(e.history or [])),
                "girls": sum(1 for r in rows if r["gender"] == "female"), "boys": sum(1 for r in rows if r["gender"] == "male")})
    return out


# ---------- Setting up ----------

class SubjectIn(BaseModel):
    name: str = Field(min_length=2, max_length=40)
    max: int = Field(default=100, ge=1, le=500)


class CentreIn(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True)
    id: uuid.UUID | None = None
    code: str | None = Field(default=None, max_length=4)
    name: str = Field(min_length=2, max_length=120)
    address: str | None = Field(default=None, max_length=250)
    capacity: int | None = Field(default=None, ge=1, le=20000)
    supervisor: str | None = Field(default=None, max_length=120)
    phone: str | None = Field(default=None, max_length=32)


class ExamIn(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True)
    name: str = Field(min_length=3, max_length=120)
    levels: list[str] = Field(default_factory=list, max_length=10)
    sit_on: datetime | None = None
    subjects: list[SubjectIn] = Field(min_length=1, max_length=8)
    prefix: str = Field(min_length=2, max_length=12, pattern=r"^[A-Za-z0-9]+$")
    auto_register: bool = True
    instructions: str | None = Field(default=None, max_length=2000)
    centres: list[CentreIn] = Field(min_length=1, max_length=60)


def save_centres(db: Session, e: EntranceExam, rows: list[CentreIn]) -> None:
    have = {c.id: c for c in centres_of(db, e)}
    used_codes = set()
    keep = set()
    for i, r in enumerate(rows):
        code = (r.code or f"{i + 1:02d}").zfill(2)[:4]
        if code in used_codes:
            raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, f"Two centres have the code {code}")
        used_codes.add(code)
        c = have.get(r.id) if r.id else None
        if not c:
            c = ExamCentre(id=uuid.uuid4(), exam_id=e.id)
            db.add(c)
        c.code, c.name, c.address, c.capacity, c.supervisor, c.phone, c.position = code, r.name, r.address, r.capacity, r.supervisor, r.phone, i
        keep.add(c.id)
    db.flush()
    for cid, c in have.items():
        if cid not in keep:
            if db.scalar(select(ExamCandidate.id).where(ExamCandidate.centre_id == cid).limit(1)):
                raise HTTPException(status.HTTP_409_CONFLICT, f"{c.name} has candidates. Move them first.")
            db.delete(c)
    # Codes may have changed: renumber the candidates of those centres (only before results).
    if e.status != "published":
        codes = {c.id: c.code for c in db.scalars(select(ExamCentre).where(ExamCentre.exam_id == e.id))}
        for cand in db.scalars(select(ExamCandidate).where(ExamCandidate.exam_id == e.id)):
            cand.number = f"{e.prefix}/{codes.get(cand.centre_id, '00')}/{cand.seq:04d}"


def check_in(data: ExamIn) -> None:
    names = [s.name.lower() for s in data.subjects]
    if len(set(names)) != len(names):
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, "Each subject needs a different name")
    if any(lv not in LEVELS for lv in data.levels):
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, "Choose the classes from the list")


@router.get("/schools/{school_id}/exams")
def list_exams(school_id: uuid.UUID, user: User = Depends(current_user), db: Session = Depends(get_db)):
    school = need_school(db, user, school_id)
    st = settings_for(db, school_id)
    exams = list(db.scalars(select(EntranceExam).where(EntranceExam.school_id == school_id).order_by(EntranceExam.created_at.desc())))
    short = "".join(w[0] for w in re.findall(r"[A-Za-z]+", school.name) if w.lower() not in ("of", "the", "and"))[:4].upper() or "EX"
    db.commit()
    return {"exams": [exam_out(db, e) for e in exams], "can_change": may_change(db, user, school), "levels": LEVELS, "entry_levels": st.levels or [],
            "suggest": {"prefix": f"{short}{(now_wat().year + (1 if now_wat().month >= 9 else 0)) % 100:02d}",
                        "name": f"Common entrance {st.session_label or ''}".strip(), "subjects": [{"name": s, "max": 100} for s in (st.test_subjects or ["English", "Mathematics"])]}}


@router.post("/schools/{school_id}/exams", status_code=201)
def create_exam(school_id: uuid.UUID, data: ExamIn, user: User = Depends(current_user), db: Session = Depends(get_db)):
    school = need_school(db, user, school_id)
    must_change(db, user, school)
    check_in(data)
    e = EntranceExam(id=uuid.uuid4(), school_id=school.id, name=data.name, levels=data.levels, sit_on=data.sit_on, subjects=[s.model_dump() for s in data.subjects],
                     prefix=data.prefix.upper(), status="setup", auto_register=data.auto_register, instructions=data.instructions, show_scores=True, history=[])
    db.add(e)
    db.flush()
    save_centres(db, e, data.centres)
    note(e, "Set up", user.full_name)
    db.commit()
    return get_exam(e.id, user, db)


@router.get("/exams/{exam_id}")
def get_exam(exam_id: uuid.UUID, user: User = Depends(current_user), db: Session = Depends(get_db)):
    e, school = need_exam(db, user, exam_id)
    st = settings_for(db, school.id)
    waiting = list(db.scalars(select(Application).where(Application.school_id == school.id, Application.status.in_(["new", "reviewing", "test_booked"]),
                                                       Application.level.in_(e.levels or LEVELS))))
    have = set(db.scalars(select(ExamCandidate.application_id).where(ExamCandidate.exam_id == e.id)))
    out = exam_out(db, e, full=True)
    out.update({"can_change": may_change(db, user, school), "not_registered": [{"id": str(a.id), "number": a.number, "name": f"{a.first_name} {a.last_name}",
                                                                                "level": a.level, "status": a.status} for a in waiting if a.id not in have],
                "school": {"id": str(school.id), "name": school.name, "logo": school.logo, "motto": school.motto, "address": school.address, "phone": school.phone},
                "offer_days": st.offer_days, "admissions_code": st.code, "classes": [{"id": str(c.id), "name": c.name, "level": c.level} for c in school_classes(db, school.id).values()]})
    db.commit()
    return out


@router.put("/exams/{exam_id}")
def edit_exam(exam_id: uuid.UUID, data: ExamIn, user: User = Depends(current_user), db: Session = Depends(get_db)):
    e, school = need_exam(db, user, exam_id)
    must_change(db, user, school)
    check_in(data)
    if e.status == "published" and [s.name for s in data.subjects] != [s["name"] for s in e.subjects]:
        raise HTTPException(status.HTTP_409_CONFLICT, "Results are out: the subjects cannot change")
    prefix = data.prefix.upper()
    e.name, e.levels, e.sit_on, e.subjects, e.auto_register, e.instructions = data.name, data.levels, data.sit_on, [s.model_dump() for s in data.subjects], data.auto_register, data.instructions
    if prefix != e.prefix and e.status != "published":
        e.prefix = prefix
    save_centres(db, e, data.centres)
    for c in db.scalars(select(ExamCandidate).where(ExamCandidate.exam_id == e.id)):
        c.average = None if c.absent else pct_average(e, c.scores or {})
    note(e, "Details changed", user.full_name)
    db.commit()
    return get_exam(exam_id, user, db)


class StateIn(BaseModel):
    status: str = Field(pattern="^(setup|open|closed)$")


@router.post("/exams/{exam_id}/state")
def set_state(exam_id: uuid.UUID, data: StateIn, user: User = Depends(current_user), db: Session = Depends(get_db)):
    e, school = need_exam(db, user, exam_id)
    must_change(db, user, school)
    if e.status == "published":
        raise HTTPException(status.HTTP_409_CONFLICT, "Results are out. Take them back first.")
    if data.status == "open":
        other = open_exam_for(db, school.id)
        if other and other.id != e.id and set(other.levels or LEVELS) & set(e.levels or LEVELS):
            raise HTTPException(status.HTTP_409_CONFLICT, f"{other.name} is already open for the same classes. Close it first.")
    e.status = data.status
    note(e, STATES[data.status], user.full_name)
    db.commit()
    return get_exam(exam_id, user, db)


@router.delete("/exams/{exam_id}", status_code=204)
def delete_exam(exam_id: uuid.UUID, user: User = Depends(current_user), db: Session = Depends(get_db)):
    e, school = need_exam(db, user, exam_id)
    must_change(db, user, school)
    if db.scalar(select(ExamCandidate.id).where(ExamCandidate.exam_id == e.id).limit(1)):
        raise HTTPException(status.HTTP_409_CONFLICT, "This exam has candidates. It cannot be deleted.")
    db.delete(e)
    db.commit()


# ---------- Candidates ----------

class RegisterIn(BaseModel):
    application_ids: list[uuid.UUID] = Field(min_length=1, max_length=3000)
    centre_id: uuid.UUID | None = None        # none: spread across centres with room, in order


@router.post("/exams/{exam_id}/register")
def register_many(exam_id: uuid.UUID, data: RegisterIn, user: User = Depends(current_user), db: Session = Depends(get_db)):
    e, school = need_exam(db, user, exam_id)
    must_change(db, user, school)
    if e.status == "published":
        raise HTTPException(status.HTTP_409_CONFLICT, "Results are out")
    cents = centres_of(db, e)
    if data.centre_id and data.centre_id not in {c.id for c in cents}:
        raise not_found("Centre")
    count = Counter(db.scalars(select(ExamCandidate.centre_id).where(ExamCandidate.exam_id == e.id)))
    n = 0
    for a in db.scalars(select(Application).where(Application.id.in_(data.application_ids), Application.school_id == school.id).order_by(Application.last_name, Application.first_name)):
        if a.status in ("enrolled", "withdrawn", "declined", "rejected"):
            continue
        if data.centre_id:
            ce = next(c for c in cents if c.id == data.centre_id)
        else:
            ce = next((c for c in cents if not c.capacity or count[c.id] < c.capacity), cents[0] if cents else None)
        cand = register(db, e, a, ce, user.full_name)
        count[cand.centre_id] += 1
        n += 1
    note(e, f"Registered {n} candidate(s)", user.full_name)
    db.commit()
    return {"registered": n}


class MoveIn(BaseModel):
    centre_id: uuid.UUID


@router.post("/exams/{exam_id}/candidates/{cid}/move")
def move(exam_id: uuid.UUID, cid: uuid.UUID, data: MoveIn, user: User = Depends(current_user), db: Session = Depends(get_db)):
    e, school = need_exam(db, user, exam_id)
    must_change(db, user, school)
    c = db.get(ExamCandidate, cid)
    ce = db.get(ExamCentre, data.centre_id)
    if not c or c.exam_id != e.id or not ce or ce.exam_id != e.id:
        raise not_found("Candidate")
    register(db, e, db.get(Application, c.application_id), ce, user.full_name)
    db.commit()
    return get_exam(exam_id, user, db)


@router.post("/exams/{exam_id}/candidates/{cid}/new-pin")
def new_pin(exam_id: uuid.UUID, cid: uuid.UUID, user: User = Depends(current_user), db: Session = Depends(get_db)):
    e, school = need_exam(db, user, exam_id)
    must_change(db, user, school)
    c = db.get(ExamCandidate, cid)
    if not c or c.exam_id != e.id:
        raise not_found("Candidate")
    c.pin = make_pin(db, e)
    log(db.get(Application, c.application_id), "A new exam PIN was made", user.full_name)
    db.commit()
    return {"pin": c.pin}


# ---------- Marks ----------

class MarkRow(BaseModel):
    id: uuid.UUID
    scores: dict[str, float | None] = Field(default_factory=dict)
    absent: bool = False


class MarksIn(BaseModel):
    rows: list[MarkRow] = Field(max_length=3000)


def apply_marks(db: Session, e: EntranceExam, c: ExamCandidate, scores: dict, absent: bool) -> None:
    subs = {s["name"]: s.get("max") or 100 for s in e.subjects or []}
    clean = {}
    for k, v in scores.items():
        if k not in subs or v is None:
            continue
        if v < 0 or v > subs[k]:
            raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, f"{c.number}: {k} must be between 0 and {subs[k]}")
        clean[k] = round(v, 1) if v != int(v) else int(v)
    c.absent = absent
    c.scores = {} if absent else clean
    c.average = None if absent else pct_average(e, clean)


@router.put("/exams/{exam_id}/marks")
def save_marks(exam_id: uuid.UUID, data: MarksIn, user: User = Depends(current_user), db: Session = Depends(get_db)):
    e, school = need_exam(db, user, exam_id)
    must_change(db, user, school)
    if e.status == "published":
        raise HTTPException(status.HTTP_409_CONFLICT, "Results are out. Take them back to change marks.")
    cands = {c.id: c for c in db.scalars(select(ExamCandidate).where(ExamCandidate.exam_id == e.id))}
    n = 0
    for r in data.rows:
        c = cands.get(r.id)
        if not c:
            continue
        apply_marks(db, e, c, r.scores, r.absent)
        n += 1
    if n and e.status in ("setup", "open"):
        e.status = "closed"
        note(e, "Registration closed (marks are coming in)", user.full_name)
    db.commit()
    return {"saved": n}


class PasteIn(BaseModel):
    text: str = Field(min_length=1, max_length=400_000)
    save: bool = False


@router.post("/exams/{exam_id}/paste")
def paste(exam_id: uuid.UUID, data: PasteIn, user: User = Depends(current_user), db: Session = Depends(get_db)):
    """Marks pasted from Excel: exam number, then one mark per subject in the exam's order. ABS for absent.
    Check first (save=false) to see what will happen, then save."""
    e, school = need_exam(db, user, exam_id)
    must_change(db, user, school)
    if e.status == "published":
        raise HTTPException(status.HTTP_409_CONFLICT, "Results are out")
    by_no = {c.number.upper(): c for c in db.scalars(select(ExamCandidate).where(ExamCandidate.exam_id == e.id))}
    subs = [s["name"] for s in e.subjects or []]
    ok, problems = [], []
    for i, line in enumerate(data.text.splitlines(), 1):
        if not line.strip():
            continue
        cells = [x.strip() for x in re.split(r"\t|,|;", line)]
        no = cells[0].upper()
        c = by_no.get(no)
        if not c:
            if i == 1 and not re.search(r"\d", no):
                continue                                    # a heading row
            problems.append({"line": i, "text": line[:80], "why": "No candidate with this exam number"})
            continue
        vals = [x for x in cells[1:] if x != ""]
        if vals and all(v.upper() in ("ABS", "A", "ABSENT") for v in vals):
            ok.append({"id": str(c.id), "number": c.number, "absent": True, "scores": {}})
            continue
        if len(vals) < len(subs):
            problems.append({"line": i, "text": line[:80], "why": f"Needs {len(subs)} marks ({', '.join(subs)})"})
            continue
        try:
            nums = {subs[k]: (None if vals[k].upper() in ("", "-") else float(vals[k])) for k in range(len(subs))}
        except ValueError:
            problems.append({"line": i, "text": line[:80], "why": "A mark is not a number"})
            continue
        bad = [s["name"] for s in e.subjects if nums.get(s["name"]) is not None and not (0 <= nums[s["name"]] <= (s.get("max") or 100))]
        if bad:
            problems.append({"line": i, "text": line[:80], "why": f"Out of range: {', '.join(bad)}"})
            continue
        ok.append({"id": str(c.id), "number": c.number, "absent": False, "scores": nums})
    if data.save and ok:
        cands = {str(c.id): c for c in by_no.values()}
        for r in ok:
            apply_marks(db, e, cands[r["id"]], r["scores"], r["absent"])
        if e.status in ("setup", "open"):
            e.status = "closed"
        note(e, f"Pasted marks for {len(ok)} candidate(s)", user.full_name)
        db.commit()
    return {"ok": len(ok), "problems": problems, "saved": bool(data.save and ok), "sample": ok[:5]}


# ---------- Results ----------

class PreviewIn(BaseModel):
    cut_off: float | None = Field(default=None, ge=0, le=100)
    places: int | None = Field(default=None, ge=1, le=10000)


@router.post("/exams/{exam_id}/preview")
def preview(exam_id: uuid.UUID, data: PreviewIn, user: User = Depends(current_user), db: Session = Depends(get_db)):
    e, school = need_exam(db, user, exam_id)
    cands = list(db.scalars(select(ExamCandidate).where(ExamCandidate.exam_id == e.id)))
    ok = would_pass(cands, data.cut_off, data.places)
    sat = [c for c in cands if c.average is not None and not c.absent]
    lowest = min((c.average for c in sat if c.id in ok), default=None)
    return {"pass": len(ok), "sat": len(sat), "absent": sum(1 for c in cands if c.absent), "unmarked": sum(1 for c in cands if c.average is None and not c.absent),
            "lowest_pass": lowest, "girls": sum(1 for c in sat if c.id in ok and db.get(Application, c.application_id).gender == "female")}


class PublishIn(PreviewIn):
    show_scores: bool = True


@router.post("/exams/{exam_id}/publish")
def publish(exam_id: uuid.UUID, data: PublishIn, user: User = Depends(current_user), db: Session = Depends(get_db)):
    e, school = need_exam(db, user, exam_id)
    must_change(db, user, school)
    if data.cut_off is None and not data.places:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, "Set a cut-off mark, a number of places, or both")
    cands = list(db.scalars(select(ExamCandidate).where(ExamCandidate.exam_id == e.id)))
    unmarked = [c for c in cands if c.average is None and not c.absent]
    if unmarked:
        raise HTTPException(status.HTTP_409_CONFLICT, f"{len(unmarked)} candidate(s) have no marks yet (type the marks or mark them ABS): "
                            + ", ".join(c.number for c in unmarked[:5]))
    ok = would_pass(cands, data.cut_off, data.places)
    pos = ranks(cands)
    for c in cands:
        a = db.get(Application, c.application_id)
        c.position = pos.get(c.id)
        c.result = "absent" if c.absent else ("pass" if c.id in ok else "fail")
        a.scores = {k: round(100 * v / next((s.get("max") or 100) for s in e.subjects if s["name"] == k)) for k, v in (c.scores or {}).items()}
        a.score_total = round(c.average) if c.average is not None else None
        if a.status in ("new", "reviewing", "test_booked"):
            a.status = "tested"
        log(a, f"{e.name}: " + ("absent" if c.result == "absent" else f"{'passed' if c.result == 'pass' else 'did not pass'} ({c.average:g}%, {c.position})"),
            user.full_name)
    e.cut_off, e.places, e.show_scores, e.status, e.published_at = data.cut_off, data.places, data.show_scores, "published", now()
    note(e, f"Results out: {len(ok)} passed of {sum(1 for c in cands if not c.absent)} who sat" + (f" (cut-off {data.cut_off:g}%)" if data.cut_off is not None else "")
         + (f", {data.places} places" if data.places else ""), user.full_name)
    rights.notify_heads(db, school, f"{e.name}: results are out. {len(ok)} passed.", kind="info", icon="award", link=f"#/school/{school.id}/admissions")
    db.commit()
    return get_exam(exam_id, user, db)


@router.post("/exams/{exam_id}/unpublish")
def unpublish(exam_id: uuid.UUID, user: User = Depends(current_user), db: Session = Depends(get_db)):
    e, school = need_exam(db, user, exam_id)
    must_change(db, user, school)
    if e.status != "published":
        raise HTTPException(status.HTTP_409_CONFLICT, "Results are not out")
    offered = db.scalar(select(func.count()).select_from(ExamCandidate).join(Application, Application.id == ExamCandidate.application_id)
                        .where(ExamCandidate.exam_id == e.id, Application.status.in_(["offered", "accepted", "enrolled"])))
    if offered:
        raise HTTPException(status.HTTP_409_CONFLICT, f"{offered} candidate(s) already have offers. Results can no longer be taken back.")
    for c in db.scalars(select(ExamCandidate).where(ExamCandidate.exam_id == e.id)):
        c.result, c.position = None, None
    e.status, e.published_at = "closed", None
    note(e, "Results taken back", user.full_name)
    db.commit()
    return get_exam(exam_id, user, db)


class OfferAllIn(BaseModel):
    expires: date | None = None
    note: str | None = Field(default=None, max_length=600)
    waitlist_rest: bool = False
    reject_rest: bool = False


@router.post("/exams/{exam_id}/offer-passed")
def offer_passed(exam_id: uuid.UUID, data: OfferAllIn, user: User = Depends(current_user), db: Session = Depends(get_db)):
    """Offer a place to everyone who passed (and, if asked, put the others on the waiting list or say no)."""
    e, school = need_exam(db, user, exam_id)
    must_change(db, user, school)
    if e.status != "published":
        raise HTTPException(status.HTTP_409_CONFLICT, "Publish the results first")
    st = settings_for(db, school.id)
    expires = data.expires or now_wat().date() + timedelta(days=st.offer_days or 14)
    offered = rest = 0
    for c in db.scalars(select(ExamCandidate).where(ExamCandidate.exam_id == e.id)):
        a = db.get(Application, c.application_id)
        if a.status not in ("tested", "test_booked", "reviewing", "new", "waitlist"):
            continue
        if c.result == "pass":
            a.status, a.offer_expires, a.offer_note = "offered", expires, data.note
            log(a, f"Offered a place after {e.name}, answer by {expires:%d %b %Y}", user.full_name)
            offered += 1
        elif data.reject_rest or data.waitlist_rest:
            a.status = "rejected" if data.reject_rest else "waitlist"
            log(a, ("Not offered" if data.reject_rest else "Waiting list") + f" after {e.name}", user.full_name)
            rest += 1
    note(e, f"Offered places to {offered}" + (f"; {rest} " + ("not offered" if data.reject_rest else "on the waiting list") if rest else ""), user.full_name)
    db.commit()
    return {"offered": offered, "rest": rest, "expires": expires.isoformat()}


# ---------- Printing ----------

@router.get("/exams/{exam_id}/centres/{centre_id}/register")
def centre_register(exam_id: uuid.UUID, centre_id: uuid.UUID, user: User = Depends(current_user), db: Session = Depends(get_db)):
    d = get_exam(exam_id, user, db)
    ce = next((c for c in d["centres"] if c["id"] == str(centre_id)), None)
    if not ce:
        raise not_found("Centre")
    return {"exam": {k: d[k] for k in ("name", "sit_on", "subjects", "instructions", "prefix")}, "school": d["school"], "centre": ce,
            "rows": [r for r in d["rows"] if r["centre_id"] == str(centre_id)]}


# ---------- Families (no login) ----------

def slip(db: Session, school: School, e: EntranceExam, c: ExamCandidate, a: Application, with_pin: bool) -> dict:
    ce = db.get(ExamCentre, c.centre_id) if c.centre_id else None
    out = {"exam": e.name, "number": c.number, "pin": c.pin if with_pin else None, "name": f"{a.first_name} {a.last_name}", "level": a.level,
           "sit_on": e.sit_on.isoformat() if e.sit_on else None, "centre": {"name": ce.name, "address": ce.address, "phone": ce.phone} if ce else None,
           "instructions": e.instructions, "subjects": [s["name"] for s in e.subjects or []], "photo": a.photo, "published": e.status == "published"}
    if e.status == "published":
        out["result"] = {"result": c.result, "average": c.average if e.show_scores else None, "position": c.position if e.show_scores else None,
                         "scores": ({s["name"]: f"{c.scores.get(s['name'])}/{s.get('max') or 100}" for s in e.subjects} if e.show_scores and not c.absent else None),
                         "text": {"pass": f"Congratulations! {a.first_name} passed the entrance exam. The school will send the offer of admission.",
                                  "fail": f"{a.first_name} did not reach the mark this time. Thank you for applying.",
                                  "absent": f"{a.first_name} did not sit the exam."}.get(c.result or "", "")}
    return out


def candidate_for(db: Session, a: Application) -> tuple[EntranceExam, ExamCandidate] | None:
    c = db.scalar(select(ExamCandidate).where(ExamCandidate.application_id == a.id).order_by(ExamCandidate.created_at.desc()).limit(1))
    return (db.get(EntranceExam, c.exam_id), c) if c else None


@router.get("/public/apply/{code}/exam-result")
def public_result(code: str, number: str = Query(max_length=30), pin: str = Query(max_length=8), db: Session = Depends(get_db)):
    """Check the exam with exam number and PIN (the way families are used to)."""
    school, st = by_code(db, code)
    c = db.scalar(select(ExamCandidate).join(EntranceExam, EntranceExam.id == ExamCandidate.exam_id)
                  .where(EntranceExam.school_id == school.id, func.upper(ExamCandidate.number) == number.strip().upper()))
    if not c or not secrets.compare_digest(c.pin, pin.strip()):
        raise HTTPException(status.HTTP_404_NOT_FOUND, "No candidate with that exam number and PIN. Check the exam slip.")
    e = db.get(EntranceExam, c.exam_id)
    return {**slip(db, school, e, c, db.get(Application, c.application_id), False), "school": {"name": school.name, "phone": school.phone}}
