// The common entrance exam: centres, exam numbers and PINs, registers and slips, marks (typed or pasted from Excel),
// the ranking and cut-off, results families check with exam number and PIN, and offers to everyone who passed.
import { useEffect, useMemo, useState } from "react";
import { api, errorText } from "./api";
import { useBusy } from "./GrowthBits";
import Icon from "./Icon";
import { PrintSheet, Qr } from "./Scanner";
import { Avatar, Empty, Field, Glyph, hue, Modal, Stat } from "./ui";

interface Subject { name: string; max: number }
interface Centre { id: string; code: string; name: string; address: string | null; capacity: number | null; supervisor: string | null; phone: string | null; candidates: number }
interface ExamShort { id: string; name: string; levels: string[]; sit_on: string | null; subjects: Subject[]; prefix: string; status: string; state: string; auto_register: boolean;
  instructions: string | null; cut_off: number | null; places: number | null; show_scores: boolean; published_at: string | null; candidates: number; marked: number; passed: number; centres: Centre[] }
interface Row { id: string; application_id: string; number: string; pin: string; centre_id: string | null; name: string; first_name: string; gender: string; level: string;
  photo: string | null; app_number: string; app_status: string; parent_phone: string; absent: boolean; scores: Record<string, number>; average: number | null; position: string | null; result: string | null }
interface Exam extends ExamShort {
  rows: Row[]; sat: number; absent: number; average: number | null; girls: number; boys: number;
  bands: { from: number; to: number; n: number }[]; by_centre: { id: string; code: string; name: string; candidates: number; sat: number; absent: number; average: number | null; best: number | null }[];
  by_subject: { name: string; max: number; average: number | null }[]; curve: { cut_off: number; pass: number }[]; history: { at: string; text: string; by: string | null }[];
  can_change: boolean; not_registered: { id: string; number: string; name: string; level: string; status: string }[];
  school: { id: string; name: string; logo: string | null; motto: string | null; address: string | null; phone: string | null }; offer_days: number; admissions_code: string;
}
interface ListOut { exams: ExamShort[]; can_change: boolean; levels: string[]; entry_levels: string[]; suggest: { prefix: string; name: string; subjects: Subject[] } }
type Preview = { pass: number; sat: number; absent: number; unmarked: number; lowest_pass: number | null; girls: number };

const xapi = {
  list: (sid: string) => api.raw<ListOut>("GET", `/api/schools/${sid}/exams`),
  one: (id: string) => api.raw<Exam>("GET", `/api/exams/${id}`),
  create: (sid: string, b: unknown) => api.raw<Exam>("POST", `/api/schools/${sid}/exams`, b),
  save: (id: string, b: unknown) => api.raw<Exam>("PUT", `/api/exams/${id}`, b),
  state: (id: string, status: string) => api.raw<Exam>("POST", `/api/exams/${id}/state`, { status }),
  register: (id: string, application_ids: string[], centre_id: string | null) => api.raw<{ registered: number }>("POST", `/api/exams/${id}/register`, { application_ids, centre_id }),
  move: (id: string, cid: string, centre_id: string) => api.raw<Exam>("POST", `/api/exams/${id}/candidates/${cid}/move`, { centre_id }),
  pin: (id: string, cid: string) => api.raw<{ pin: string }>("POST", `/api/exams/${id}/candidates/${cid}/new-pin`),
  marks: (id: string, rows: unknown[]) => api.raw<{ saved: number }>("PUT", `/api/exams/${id}/marks`, { rows }),
  paste: (id: string, text: string, save: boolean) => api.raw<{ ok: number; problems: { line: number; text: string; why: string }[]; saved: boolean }>("POST", `/api/exams/${id}/paste`, { text, save }),
  preview: (id: string, cut_off: number | null, places: number | null) => api.raw<Preview>("POST", `/api/exams/${id}/preview`, { cut_off, places }),
  publish: (id: string, b: unknown) => api.raw<Exam>("POST", `/api/exams/${id}/publish`, b),
  unpublish: (id: string) => api.raw<Exam>("POST", `/api/exams/${id}/unpublish`),
  offer: (id: string, b: unknown) => api.raw<{ offered: number; rest: number; expires: string }>("POST", `/api/exams/${id}/offer-passed`, b),
};

const STATE_HUE: Record<string, string> = { setup: "slate", open: "green", closed: "amber", published: "violet" };
const RESULT_HUE: Record<string, string> = { pass: "green", fail: "red", absent: "slate" };
const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString("en-GB", { weekday: "short", day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" }) : "Date not set");
const scoreHue = (v: number | null) => (v == null ? "slate" : v >= 70 ? "green" : v >= 50 ? "amber" : "red");

export default function ExamView({ schoolId, onBack }: { schoolId: string; onBack: () => void }) {
  const [list, setList] = useState<ListOut | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [form, setForm] = useState<ExamShort | "new" | null>(null);
  const [error, setError] = useState("");
  const load = () => xapi.list(schoolId).then((l) => { setList(l); if (!open && l.exams[0]) setOpen(l.exams[0].id); }).catch((e) => setError(errorText(e)));
  useEffect(() => { void load(); }, [schoolId]); // eslint-disable-line react-hooks/exhaustive-deps
  if (error) return <p className="error">{error}</p>;
  if (!list) return <div className="skeleton"><span /><span /></div>;
  return (
    <div className="stack">
      <div className="row wrap">
        <button className="ghost with-icon" onClick={onBack}><Icon name="arrow-left" size={15} />Applications</button>
        <h2 className="grow with-glyph ex-title"><Glyph icon="clipboard-list" hue="violet" size={34} />Entrance exam</h2>
        {list.exams.length > 1 && <select aria-label="Exam" value={open ?? ""} onChange={(e) => setOpen(e.target.value)}>{list.exams.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}</select>}
        {list.can_change && <button className="primary with-icon" onClick={() => setForm("new")}><Icon name="plus" size={15} />New exam</button>}
      </div>
      {list.exams.length === 0 && <Empty icon="clipboard-list">No entrance exam yet. Set one up: its date, subjects, centres and how exam numbers look (e.g. {list.suggest.prefix}/03/0145).</Empty>}
      {open && <ExamDetail key={open} id={open} onEdit={(x) => setForm(x)} onChanged={() => void load()} />}
      {form && <ExamForm schoolId={schoolId} exam={form === "new" ? null : form} list={list} onClose={() => setForm(null)} onDone={(x) => { setForm(null); setOpen(x.id); void load(); }} />}
    </div>
  );
}

// ---------- One exam ----------

type Tab = "overview" | "candidates" | "marks" | "results";

function ExamDetail({ id, onEdit, onChanged }: { id: string; onEdit: (x: ExamShort) => void; onChanged: () => void }) {
  const [d, setD] = useState<Exam | null>(null);
  const [tab, setTab] = useState<Tab>("overview");
  const [error, setError] = useState("");
  const [print, setPrint] = useState<null | { kind: "register" | "slips"; centre: string } | { kind: "results" }>(null);
  const [busy, err, run] = useBusy();
  const load = () => xapi.one(id).then(setD).catch((e) => setError(errorText(e)));
  useEffect(() => { void load(); }, [id]); // eslint-disable-line react-hooks/exhaustive-deps
  if (error) return <p className="error">{error}</p>;
  if (!d) return <div className="skeleton"><span /><span /><span /></div>;
  const set = (x: Exam) => { setD(x); onChanged(); };
  const pub = d.status === "published";
  return (
    <>
      <header className="class-hero ex-hero" style={hue(STATE_HUE[d.status] ?? "violet")}>
        <span className="hero-pattern" aria-hidden="true" />
        <Glyph icon="clipboard-list" hue="violet" size={56} />
        <div className="grow"><h1>{d.name} <small>{d.levels.join(", ")}</small></h1>
          <p>{when(d.sit_on)} · {d.subjects.map((s) => `${s.name} /${s.max}`).join(" · ")} · numbers like {d.prefix}/{d.centres[0]?.code ?? "01"}/0001</p></div>
        <div className="class-hero-actions">
          <span className="ex-state">{d.state}</span>
          {d.can_change && <button className="on-band with-icon" onClick={() => onEdit(d)}><Icon name="edit" size={15} />Edit</button>}
        </div>
      </header>
      {err && <p className="error">{err}</p>}
      <div className="stat-strip">
        <Stat icon="users" hue="violet" value={d.candidates} label="candidates" note={`${d.girls} girls · ${d.boys} boys`} />
        <Stat icon="map-pin" hue="teal" value={d.centres.length} label="centres" />
        <Stat icon="clipboard-list" hue="amber" value={`${d.sat + d.absent}/${d.candidates}`} label="marked" note={`${d.absent} absent`} />
        <Stat icon="award" hue={pub ? "green" : "slate"} value={pub ? d.passed : d.average != null ? `${d.average}%` : "–"} label={pub ? "passed" : "average so far"}
          note={pub ? `cut-off ${d.cut_off ?? "–"}%${d.places ? `, ${d.places} places` : ""}` : undefined} />
      </div>
      <nav className="segmented wrap-seg ex-tabs">
        {([["overview", "Overview", "home"], ["candidates", "Candidates", "users"], ["marks", "Marks", "edit"], ["results", "Results and cut-off", "award"]] as [Tab, string, string][])
          .map(([k, l, i]) => <button key={k} className={tab === k ? "on" : ""} onClick={() => setTab(k)}><Icon name={i} size={15} />{l}</button>)}
      </nav>
      {tab === "overview" && (
        <div className="stack">
          {d.can_change && !pub && (
            <section className="card editor ex-steps">
              <h3>What to do next</h3>
              <ol>
                <li className={d.status !== "setup" ? "done" : "now"}>Open registration: online applicants for {d.levels.join(", ") || "any class"} {d.auto_register ? "choose a centre and get an exam number and PIN at once" : "are registered by the school"}.
                  {d.status === "setup" && <button className="primary small" disabled={busy} onClick={() => run(async () => set(await xapi.state(d.id, "open")))}>Open registration</button>}
                  {d.status === "open" && <button className="small" disabled={busy} onClick={() => run(async () => set(await xapi.state(d.id, "closed")))}>Close registration</button>}</li>
                <li className={d.candidates ? "done" : ""}>Register applicants who applied before (Candidates tab), and print each centre's register and the exam slips.</li>
                <li className={d.sat + d.absent === d.candidates && d.candidates ? "done" : ""}>After the exam: type or paste the marks (Marks tab).</li>
                <li>Choose the cut-off, publish, and offer places to all who passed (Results tab).</li>
              </ol>
            </section>
          )}
          <section className="card editor">
            <h3>Centres</h3>
            <div className="ex-centres">{d.centres.map((c) => {
              const bc = d.by_centre.find((x) => x.id === c.id);
              return (
                <div key={c.id} className="ex-centre">
                  <div className="row"><b className="ex-code">{c.code}</b><b className="grow">{c.name}</b><small className="muted">{c.candidates}{c.capacity ? `/${c.capacity}` : ""}</small></div>
                  {c.capacity ? <div className="adm-bar"><span className="have" style={{ width: `${Math.min(100, 100 * c.candidates / c.capacity)}%` }} /></div> : null}
                  <small className="muted block">{[c.address, c.supervisor && `Supervisor: ${c.supervisor}`, c.phone].filter(Boolean).join(" · ")}</small>
                  {bc && bc.sat > 0 && <small className="block">Average {bc.average}% · best {bc.best}% · {bc.absent} absent</small>}
                  <div className="row wrap"><button className="small-btn with-icon" onClick={() => setPrint({ kind: "register", centre: c.id })}><Icon name="printer" size={13} />Register</button>
                    <button className="small-btn with-icon" onClick={() => setPrint({ kind: "slips", centre: c.id })}><Icon name="file-text" size={13} />Exam slips</button></div>
                </div>);
            })}</div>
          </section>
          {d.instructions && <section className="card editor"><h3>Instructions on the slip</h3><p className="dc-text">{d.instructions}</p></section>}
          <section className="card editor"><h3>History</h3><ol className="as-history">{d.history.map((h, i) => <li key={i}>{h.text}<small className="muted block">{h.by ?? "System"} · {new Date(h.at).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" })}</small></li>)}</ol></section>
        </div>
      )}
      {tab === "candidates" && <Candidates d={d} onDone={(x) => set(x)} reload={load} />}
      {tab === "marks" && <Marks d={d} reload={() => { void load(); onChanged(); }} />}
      {tab === "results" && <Results d={d} onDone={set} onPrint={() => setPrint({ kind: "results" })} />}
      {print && print.kind !== "results" && (() => {
        const c = d.centres.find((x) => x.id === print.centre)!;
        const rows = d.rows.filter((r) => r.centre_id === c.id);
        return <PrintSheet title={print.kind === "register" ? `Register: ${c.name}` : `Exam slips: ${c.name}`} note={`${rows.length} candidates`} onClose={() => setPrint(null)}>
          {print.kind === "register" ? <CentreRegister d={d} c={c} rows={rows} /> : <Slips d={d} c={c} rows={rows} />}
        </PrintSheet>;
      })()}
      {print && print.kind === "results" && <PrintSheet title="Results list" note="Passed, best first" onClose={() => setPrint(null)}><ResultsList d={d} /></PrintSheet>}
    </>
  );
}

// ---------- Candidates ----------

function Candidates({ d, onDone, reload }: { d: Exam; onDone: (x: Exam) => void; reload: () => void }) {
  const [q, setQ] = useState("");
  const [centre, setCentre] = useState("");
  const [pick, setPick] = useState<Set<string>>(new Set());
  const [to, setTo] = useState("");
  const [shown, setShown] = useState<string | null>(null);
  const [busy, err, run] = useBusy();
  const rows = useMemo(() => {
    const t = q.trim().toLowerCase();
    return d.rows.filter((r) => (!centre || r.centre_id === centre) && (!t || `${r.name} ${r.number} ${r.app_number} ${r.parent_phone}`.toLowerCase().includes(t)));
  }, [d, q, centre]);
  return (
    <div className="stack">
      {d.can_change && d.not_registered.length > 0 && d.status !== "published" && (
        <section className="card editor ex-waiting">
          <h3>{d.not_registered.length} applicant{d.not_registered.length > 1 ? "s" : ""} for {d.levels.join(", ")} without an exam number</h3>
          <div className="row wrap">
            <select aria-label="Centre" value={to} onChange={(e) => setTo(e.target.value)}><option value="">Spread across centres with room</option>{d.centres.map((c) => <option key={c.id} value={c.id}>{c.code} · {c.name}</option>)}</select>
            <button className="primary" disabled={busy} onClick={() => run(async () => { await xapi.register(d.id, d.not_registered.map((a) => a.id), to || null); reload(); })}>Give them all exam numbers</button>
          </div>
          <small className="muted">{d.not_registered.slice(0, 8).map((a) => a.name).join(", ")}{d.not_registered.length > 8 ? "…" : ""}</small>
        </section>
      )}
      {err && <p className="error">{err}</p>}
      <div className="toolbar">
        <label className="search grow"><Icon name="search" size={17} /><input placeholder="Search name, exam number or phone" value={q} onChange={(e) => setQ(e.target.value)} /></label>
        <select aria-label="Centre" value={centre} onChange={(e) => setCentre(e.target.value)}><option value="">All centres</option>{d.centres.map((c) => <option key={c.id} value={c.id}>{c.code} · {c.name} ({c.candidates})</option>)}</select>
      </div>
      {pick.size > 0 && d.can_change && d.status !== "published" && (
        <div className="adm-bulk"><b>{pick.size} chosen</b> move to
          {d.centres.map((c) => <button key={c.id} className="small-btn" disabled={busy} onClick={() => run(async () => { let x: Exam | null = null; for (const cid of pick) x = await xapi.move(d.id, cid, c.id); if (x) onDone(x); setPick(new Set()); })}>{c.code}</button>)}
          <span className="grow" /><button className="text-link" onClick={() => setPick(new Set())}>Clear</button></div>
      )}
      <div className="table-wrap"><table className="data ex-table">
        <thead><tr>{d.can_change && <th />}<th>Exam number</th><th>Name</th><th>Centre</th><th>PIN</th><th>Average</th><th>Result</th></tr></thead>
        <tbody>{rows.slice(0, 400).map((r) => (
          <tr key={r.id}>
            {d.can_change && <td><input type="checkbox" aria-label="Choose" checked={pick.has(r.id)} onChange={(e) => { const n = new Set(pick); if (e.target.checked) n.add(r.id); else n.delete(r.id); setPick(n); }} /></td>}
            <td className="mono">{r.number}</td>
            <td><span className="row ex-who">{r.photo ? <img src={r.photo} alt="" className="mini-face" /> : <Avatar name={r.name} size={28} />}<span><b>{r.name}</b><small className="muted block">{r.app_number} · {r.gender === "female" ? "Girl" : "Boy"}</small></span></span></td>
            <td>{d.centres.find((c) => c.id === r.centre_id)?.code ?? "–"}</td>
            <td className="mono">{shown === r.id ? r.pin : <button className="text-link" onClick={() => setShown(r.id)}>Show</button>}
              {shown === r.id && d.can_change && <button className="text-link small" disabled={busy} onClick={() => run(async () => { await xapi.pin(d.id, r.id); reload(); })}> New</button>}</td>
            <td>{r.absent ? <span className="muted">ABS</span> : r.average != null ? <b style={{ color: `var(--${scoreHue(r.average)}-text, inherit)` }}>{r.average}%</b> : "–"}</td>
            <td>{r.result ? <span className="hue-chip" style={hue(RESULT_HUE[r.result])}>{r.result === "pass" ? `Passed · ${r.position}` : r.result === "fail" ? "Not passed" : "Absent"}</span> : <small className="muted">{r.app_status.replace("_", " ")}</small>}</td>
          </tr>))}</tbody>
      </table></div>
      {rows.length > 400 && <p className="muted small">Showing 400 of {rows.length}. Search or choose a centre to see the rest.</p>}
    </div>
  );
}

// ---------- Marks ----------

function Marks({ d, reload }: { d: Exam; reload: () => void }) {
  const [centre, setCentre] = useState(d.centres[0]?.id ?? "");
  const [edits, setEdits] = useState<Record<string, { scores: Record<string, string>; absent: boolean }>>({});
  const [paste, setPaste] = useState(false);
  const [msg, setMsg] = useState("");
  const [busy, err, run] = useBusy();
  const locked = d.status === "published" || !d.can_change;
  const rows = d.rows.filter((r) => r.centre_id === centre);
  const val = (r: Row) => edits[r.id] ?? { scores: Object.fromEntries(d.subjects.map((s) => [s.name, r.scores[s.name] != null ? String(r.scores[s.name]) : ""])), absent: r.absent };
  const set = (r: Row, p: Partial<{ scores: Record<string, string>; absent: boolean }>) => setEdits({ ...edits, [r.id]: { ...val(r), ...p } });
  const bad = (s: Subject, v: string) => v !== "" && (Number.isNaN(Number(v)) || Number(v) < 0 || Number(v) > s.max);
  const dirty = Object.keys(edits).length;
  const save = () => run(async () => {
    const out = Object.entries(edits).map(([id, x]) => ({ id, absent: x.absent, scores: Object.fromEntries(Object.entries(x.scores).map(([k, v]) => [k, v === "" ? null : Number(v)])) }));
    const r = await xapi.marks(d.id, out); setEdits({}); setMsg(`Saved marks for ${r.saved}.`); reload();
  });
  const done = rows.filter((r) => r.absent || r.average != null).length;
  return (
    <div className="stack">
      {locked && d.status === "published" && <p className="pb-msg">Results are out, so marks are locked. Take the results back (Results tab) to change a mark.</p>}
      <div className="toolbar">
        <select aria-label="Centre" value={centre} onChange={(e) => { setCentre(e.target.value); }}>{d.centres.map((c) => <option key={c.id} value={c.id}>{c.code} · {c.name} ({c.candidates})</option>)}</select>
        <span className="muted small grow">{done}/{rows.length} marked at this centre. Tick ABS for a child who did not come.</span>
        {!locked && <button className="with-icon" onClick={() => setPaste(true)}><Icon name="clipboard" size={15} />Paste from Excel</button>}
        {!locked && <button className="primary" disabled={busy || !dirty || Object.values(edits).some((x) => d.subjects.some((s) => bad(s, x.scores[s.name] ?? "")))} onClick={save}>Save {dirty || ""}</button>}
      </div>
      {(msg || err) && <p className={err ? "error" : "pb-msg"}>{err || msg}</p>}
      <div className="table-wrap"><table className="data ex-marks">
        <thead><tr><th>Exam number</th><th>Name</th>{d.subjects.map((s) => <th key={s.name}>{s.name}<small className="block muted">/{s.max}</small></th>)}<th>ABS</th><th>Average</th></tr></thead>
        <tbody>{rows.map((r) => {
          const v = val(r);
          return (
            <tr key={r.id} className={v.absent ? "abs" : ""}>
              <td className="mono">{r.number}</td><td>{r.name}</td>
              {d.subjects.map((s) => <td key={s.name} className={bad(s, v.scores[s.name] ?? "") ? "bad" : ""}>
                <input inputMode="decimal" aria-label={`${r.name} ${s.name}`} disabled={locked || v.absent} value={v.absent ? "" : v.scores[s.name] ?? ""}
                  onChange={(e) => set(r, { scores: { ...v.scores, [s.name]: e.target.value.trim() } })} /></td>)}
              <td><input type="checkbox" aria-label={`${r.name} absent`} disabled={locked} checked={v.absent} onChange={(e) => set(r, { absent: e.target.checked })} /></td>
              <td className="tot">{r.absent ? "–" : r.average != null ? `${r.average}%` : ""}</td>
            </tr>);
        })}</tbody>
      </table></div>
      {paste && <PasteBox d={d} onClose={() => setPaste(false)} onDone={() => { setPaste(false); setMsg("Pasted marks saved."); reload(); }} />}
    </div>
  );
}

function PasteBox({ d, onClose, onDone }: { d: Exam; onClose: () => void; onDone: () => void }) {
  const [text, setText] = useState("");
  const [chk, setChk] = useState<Awaited<ReturnType<typeof xapi.paste>> | null>(null);
  const [busy, err, run] = useBusy();
  return (
    <Modal title="Paste marks from Excel" onClose={onClose} wide>
      <div className="stack">
        <p className="small">One candidate per line: <b>exam number</b>, then {d.subjects.map((s) => `${s.name} (/${s.max})`).join(", ")}. Write <b>ABS</b> for absent. Copy the columns from Excel and paste here.</p>
        <textarea rows={10} className="mono" value={text} onChange={(e) => { setText(e.target.value); setChk(null); }} placeholder={`${d.prefix}/02/0001\t64\t58\t31\n${d.prefix}/02/0002\tABS`} />
        {chk && <div className="ex-check"><p><b>{chk.ok}</b> line{chk.ok === 1 ? "" : "s"} ready{chk.problems.length ? `, ${chk.problems.length} with a problem (left out):` : "."}</p>
          {chk.problems.length > 0 && <ul className="small">{chk.problems.slice(0, 12).map((p) => <li key={p.line}>Line {p.line}: <span className="mono">{p.text}</span> — {p.why}</li>)}</ul>}</div>}
        {err && <p className="error">{err}</p>}
        <div className="row"><span className="grow" /><button onClick={onClose}>Cancel</button>
          {!chk ? <button className="primary" disabled={busy || !text.trim()} onClick={() => run(async () => setChk(await xapi.paste(d.id, text, false)))}>Check</button>
            : <button className="primary" disabled={busy || !chk.ok} onClick={() => run(async () => { await xapi.paste(d.id, text, true); onDone(); })}>Save {chk.ok}</button>}</div>
      </div>
    </Modal>
  );
}

// ---------- Results ----------

function Results({ d, onDone, onPrint }: { d: Exam; onDone: (x: Exam) => void; onPrint: () => void }) {
  const [cut, setCut] = useState(String(d.cut_off ?? 50));
  const [places, setPlaces] = useState(d.places ? String(d.places) : "");
  const [show, setShow] = useState(d.show_scores);
  const [pv, setPv] = useState<Preview | null>(null);
  const [offerBox, setOfferBox] = useState(false);
  const [all, setAll] = useState(false);
  const [msg, setMsg] = useState("");
  const [busy, err, run] = useBusy();
  const pub = d.status === "published";
  useEffect(() => {
    if (pub) return;
    const t = setTimeout(() => { xapi.preview(d.id, cut === "" ? null : Number(cut), places ? Number(places) : null).then(setPv).catch(() => {}); }, 250);
    return () => clearTimeout(t);
  }, [cut, places, d.id, pub]);
  const top = Math.max(1, ...d.bands.map((b) => b.n));
  const cutN = Number(cut);
  return (
    <div className="stack">
      <div className="ex-grid">
        <section className="card editor">
          <h3>How they did</h3>
          <div className="ex-bars" role="img" aria-label="Number of candidates in each 10% band">
            {d.bands.map((b) => <div key={b.from} className={`ex-bar${!pub && cut !== "" && b.from >= cutN - 9 && b.to >= cutN ? (b.from >= cutN ? " pass" : " edge") : b.from >= (d.cut_off ?? 101) ? " pass" : ""}`}>
              <span className="n">{b.n || ""}</span><span className="col" style={{ height: `${(100 * b.n) / top}%` }} /><small>{b.from}</small></div>)}
          </div>
          <p className="small muted">Average {d.average ?? "–"}% · {d.sat} sat · {d.absent} absent</p>
        </section>
        <section className="card editor">
          <h3>By subject</h3>
          <ul className="pb-weak">{d.by_subject.map((s) => <li key={s.name} style={hue(scoreHue(s.average))}><span>{s.name}</span><i><em style={{ width: `${s.average ?? 0}%` }} /></i><b>{s.average ?? "–"}%</b></li>)}</ul>
          <h3>By centre</h3>
          <ul className="pb-weak">{d.by_centre.filter((c) => c.candidates).map((c) => <li key={c.id} style={hue(scoreHue(c.average))}><span>{c.code} · {c.name}</span><i><em style={{ width: `${c.average ?? 0}%` }} /></i><b>{c.average ?? "–"}%</b></li>)}</ul>
        </section>
      </div>
      <section className={`card editor ex-cut${pub ? " done" : ""}`}>
        <h3 className="with-glyph"><Glyph icon="award" hue="violet" size={30} />{pub ? "Results are out" : "Cut-off"}</h3>
        {pub ? (
          <>
            <p><b>{d.passed}</b> passed of {d.sat} who sat (cut-off {d.cut_off ?? "–"}%{d.places ? `, ${d.places} places` : ""}). Families check with exam number and PIN on the admissions page{d.show_scores ? " and see their marks" : " (pass or not only)"}.</p>
            {(msg || err) && <p className={err ? "error" : "pb-msg"}>{err || msg}</p>}
            {d.can_change && <div className="row wrap">
              <button className="primary with-icon" onClick={() => setOfferBox(true)}><Icon name="send" size={15} />Offer places to all who passed</button>
              <button className="with-icon" onClick={onPrint}><Icon name="printer" size={15} />Print the list</button>
              <button className="ghost" disabled={busy} onClick={() => { if (window.confirm("Take the results back? Families will no longer see them.")) run(async () => onDone(await xapi.unpublish(d.id))); }}>Take results back</button>
            </div>}
          </>
        ) : (
          <>
            <div className="row wrap ex-cut-row">
              <label className="pct-input">Pass mark <input aria-label="Cut-off" inputMode="decimal" value={cut} onChange={(e) => setCut(e.target.value)} />%</label>
              <input type="range" min={20} max={90} step={1} value={cut === "" ? 50 : cutN} aria-label="Cut-off slider" onChange={(e) => setCut(e.target.value)} className="grow" />
              <label className="pct-input">and at most <input aria-label="Places" inputMode="numeric" value={places} placeholder="any" onChange={(e) => setPlaces(e.target.value)} /> places</label>
            </div>
            {pv && <p className="ex-pv"><b>{pv.pass}</b> would pass of {pv.sat} who sat{pv.lowest_pass != null ? ` (lowest pass ${pv.lowest_pass}%)` : ""} · {pv.girls} girls, {pv.pass - pv.girls} boys
              {pv.unmarked ? <span className="danger-text"> · {pv.unmarked} still have no marks</span> : null}</p>}
            <div className="ex-curve">{d.curve.map((c) => <button key={c.cut_off} className={Number(cut) === c.cut_off ? "on" : ""} onClick={() => setCut(String(c.cut_off))}><b>{c.pass}</b><small>at {c.cut_off}%</small></button>)}</div>
            <label className="check-row"><input type="checkbox" checked={show} onChange={(e) => setShow(e.target.checked)} /> Families see the marks and position (not only pass or not)</label>
            {err && <p className="error">{err}</p>}
            {d.can_change && <button className="primary with-icon" disabled={busy || !pv || !!pv.unmarked} onClick={() => {
              if (window.confirm(`Publish: ${pv?.pass} pass. Families can then check with exam number and PIN.`)) run(async () => onDone(await xapi.publish(d.id, { cut_off: cut === "" ? null : Number(cut), places: places ? Number(places) : null, show_scores: show })));
            }}><Icon name="award" size={15} />Publish results</button>}
          </>
        )}
      </section>
      <section className="card editor">
        <h3>Ranking</h3>
        <div className="table-wrap"><table className="data">
          <thead><tr><th>Pos</th><th>Exam number</th><th>Name</th>{d.subjects.map((s) => <th key={s.name}>{s.name.split(" ")[0]}</th>)}<th>Average</th><th /></tr></thead>
          <tbody>{[...d.rows].filter((r) => r.average != null).sort((a, b) => (b.average ?? 0) - (a.average ?? 0)).slice(0, all ? 5000 : 60).map((r, i) => {
            const passNow = pub ? r.result === "pass" : pv ? (cut === "" || (r.average ?? 0) >= cutN) && (!places || i < Number(places)) : false;
            return <tr key={r.id} className={passNow ? "ex-pass" : ""}><td>{r.position ?? i + 1}</td><td className="mono">{r.number}</td><td>{r.name}</td>
              {d.subjects.map((s) => <td key={s.name}>{r.scores[s.name] ?? "–"}</td>)}<td className="tot">{r.average}%</td><td>{passNow && <Icon name="check" size={14} />}</td></tr>;
          })}</tbody>
        </table></div>
        {!all && d.sat > 60 && <button className="text-link" onClick={() => setAll(true)}>Show all {d.sat}</button>}
      </section>
      {offerBox && <OfferBox d={d} onClose={() => setOfferBox(false)} onDone={(t) => { setOfferBox(false); setMsg(t); }} />}
    </div>
  );
}

function OfferBox({ d, onClose, onDone }: { d: Exam; onClose: () => void; onDone: (msg: string) => void }) {
  const [rest, setRest] = useState<"keep" | "waitlist" | "reject">("keep");
  const [noteText, setNote] = useState("");
  const [busy, err, run] = useBusy();
  return (
    <Modal title={`Offer places to ${d.passed}`} onClose={onClose}>
      <div className="stack">
        <p className="small">Everyone who passed gets an offer to answer on the admissions page within {d.offer_days} days. You choose the class when you enrol them.</p>
        <Field label="A note on the offer (optional)"><textarea rows={3} value={noteText} maxLength={600} onChange={(e) => setNote(e.target.value)} placeholder="e.g. Pay the acceptance fee at the bursary by the date above." /></Field>
        <div className="pb-choices">{([["keep", "Leave the others as they are"], ["waitlist", "Put the others on the waiting list"], ["reject", "Tell the others: not offered"]] as const).map(([k, t]) =>
          <button key={k} className={`pb-choice${rest === k ? " on" : ""}`} onClick={() => setRest(k)}><b>{t}</b></button>)}</div>
        {err && <p className="error">{err}</p>}
        <div className="row"><span className="grow" /><button onClick={onClose}>Cancel</button>
          <button className="primary" disabled={busy} onClick={() => run(async () => {
            const r = await xapi.offer(d.id, { note: noteText || null, waitlist_rest: rest === "waitlist", reject_rest: rest === "reject" });
            onDone(`Offers sent to ${r.offered}, to answer by ${new Date(r.expires + "T12:00:00").toLocaleDateString("en-GB", { day: "numeric", month: "long" })}.${r.rest ? ` ${r.rest} others updated.` : ""}`);
          })}>Send offers</button></div>
      </div>
    </Modal>
  );
}

// ---------- Printing ----------

function Head({ d, title }: { d: Exam; title: string }) {
  return <header className="lt-head">{d.school.logo && <img src={d.school.logo} alt="" />}<div><h1>{d.school.name}</h1><em>{title}</em><small>{d.name} · {when(d.sit_on)}</small></div></header>;
}

function CentreRegister({ d, c, rows }: { d: Exam; c: Centre; rows: Row[] }) {
  return (
    <article className="letter ex-print">
      <Head d={d} title={`Centre ${c.code}: ${c.name}`} />
      <p className="small">{[c.address, c.supervisor && `Supervisor: ${c.supervisor}`, c.phone].filter(Boolean).join(" · ")}</p>
      <table className="ex-reg"><thead><tr><th>#</th><th>Photo</th><th>Exam number</th><th>Name</th><th>Signature (in)</th><th>Signature (out)</th></tr></thead>
        <tbody>{rows.map((r, i) => <tr key={r.id}><td>{i + 1}</td><td>{r.photo ? <img src={r.photo} alt="" /> : null}</td><td className="mono">{r.number}</td><td>{r.name}</td><td /><td /></tr>)}</tbody></table>
      <p className="small">Present: ______ Absent: ______ Supervisor's signature: ____________________ Date: __________</p>
    </article>
  );
}

function Slips({ d, c, rows }: { d: Exam; c: Centre; rows: Row[] }) {
  const link = `${window.location.origin}/#/apply/${d.admissions_code}`;
  return (
    <div className="ex-slips">{rows.map((r) => (
      <article key={r.id} className="ex-slip">
        <header>{d.school.logo && <img src={d.school.logo} alt="" />}<div><b>{d.school.name}</b><small>{d.name}: exam slip</small></div></header>
        <div className="ex-slip-body">
          {r.photo ? <img className="ex-slip-photo" src={r.photo} alt="" /> : <span className="ex-slip-photo empty">Photo</span>}
          <div className="grow"><p className="ex-slip-no">{r.number}</p><p><b>{r.name}</b> · {r.level}</p><p>Centre {c.code}: {c.name}{c.address ? `, ${c.address}` : ""}</p>
            <p>{when(d.sit_on)}</p><p>PIN for results: <b className="mono">{r.pin}</b></p></div>
          <Qr text={link} size={64} />
        </div>
        {d.instructions && <p className="ex-slip-ins">{d.instructions}</p>}
      </article>))}</div>
  );
}

function ResultsList({ d }: { d: Exam }) {
  const rows = d.rows.filter((r) => r.result === "pass").sort((a, b) => (b.average ?? 0) - (a.average ?? 0));
  return (
    <article className="letter ex-print">
      <Head d={d} title={`Successful candidates (${rows.length})`} />
      <table className="ex-reg"><thead><tr><th>Pos</th><th>Exam number</th><th>Name</th><th>Centre</th>{d.show_scores && <th>Average</th>}</tr></thead>
        <tbody>{rows.map((r) => <tr key={r.id}><td>{r.position}</td><td className="mono">{r.number}</td><td>{r.name}</td><td>{d.centres.find((c) => c.id === r.centre_id)?.code}</td>{d.show_scores && <td>{r.average}%</td>}</tr>)}</tbody></table>
    </article>
  );
}

// ---------- Set up ----------

function ExamForm({ schoolId, exam, list, onClose, onDone }: { schoolId: string; exam: ExamShort | null; list: ListOut; onClose: () => void; onDone: (x: Exam) => void }) {
  const [f, setF] = useState({
    name: exam?.name ?? list.suggest.name, prefix: exam?.prefix ?? list.suggest.prefix, sit_on: exam?.sit_on ? exam.sit_on.slice(0, 16) : "",
    levels: exam?.levels ?? list.entry_levels.slice(0, 1), auto_register: exam?.auto_register ?? true,
    instructions: exam?.instructions ?? "Arrive by 7:30 am with two HB pencils, a pen, an eraser and this exam slip. No phones or calculators.",
  });
  const [subs, setSubs] = useState<{ name: string; max: string }[]>((exam?.subjects ?? list.suggest.subjects).map((s) => ({ name: s.name, max: String(s.max) })));
  const [cents, setCents] = useState<{ id?: string; code: string; name: string; address: string; capacity: string; supervisor: string; phone: string }[]>(
    exam?.centres.map((c) => ({ id: c.id, code: c.code, name: c.name, address: c.address ?? "", capacity: c.capacity ? String(c.capacity) : "", supervisor: c.supervisor ?? "", phone: c.phone ?? "" }))
    ?? [{ code: "01", name: "School campus", address: "", capacity: "", supervisor: "", phone: "" }]);
  const [busy, err, run] = useBusy();
  const setC = (i: number, p: Partial<(typeof cents)[number]>) => setCents(cents.map((c, j) => (j === i ? { ...c, ...p } : c)));
  return (
    <Modal title={exam ? `Edit ${exam.name}` : "New entrance exam"} onClose={onClose} wide>
      <div className="stack">
        <div className="form-grid">
          <Field label="Name"><input value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} /></Field>
          <Field label="Date and time"><input type="datetime-local" value={f.sit_on} onChange={(e) => setF({ ...f, sit_on: e.target.value })} /></Field>
          <Field label="Exam number starts with"><input value={f.prefix} maxLength={12} onChange={(e) => setF({ ...f, prefix: e.target.value.replace(/[^A-Za-z0-9]/g, "").toUpperCase() })} /></Field>
          <Field label="For classes"><div className="chips">{(list.entry_levels.length ? list.entry_levels : ["JSS 1", "SS 1"]).concat(f.levels.filter((l) => !list.entry_levels.includes(l))).map((l) =>
            <button type="button" key={l} className={`chip${f.levels.includes(l) ? " on" : ""}`} onClick={() => setF({ ...f, levels: f.levels.includes(l) ? f.levels.filter((x) => x !== l) : [...f.levels, l] })}>{l}</button>)}</div></Field>
        </div>
        <p className="small muted">Exam numbers will look like <b className="mono">{f.prefix || "XX"}/{cents[1]?.code || "02"}/0145</b>: the start, the centre code, then a serial number.</p>
        <h4>Subjects</h4>
        {subs.map((s, i) => <div key={i} className="row"><input aria-label="Subject" className="grow" value={s.name} onChange={(e) => setSubs(subs.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)))} />
          <label className="pct-input">out of <input aria-label="Out of" inputMode="numeric" value={s.max} onChange={(e) => setSubs(subs.map((x, j) => (j === i ? { ...x, max: e.target.value } : x)))} /></label>
          <button className="ghost" aria-label="Remove" onClick={() => setSubs(subs.filter((_, j) => j !== i))}>✕</button></div>)}
        <button className="small-btn" onClick={() => setSubs([...subs, { name: "", max: "100" }])}>+ Subject</button>
        <p className="small muted">The average is worked out from percentages, so a paper out of 50 counts the same as one out of 100.</p>
        <h4>Centres</h4>
        <div className="table-wrap plain"><table className="edit-table ex-cent-edit"><thead><tr><th>Code</th><th>Centre</th><th>Address</th><th>Seats</th><th>Supervisor</th><th /></tr></thead>
          <tbody>{cents.map((c, i) => <tr key={i}>
            <td><input aria-label="Code" value={c.code} maxLength={4} onChange={(e) => setC(i, { code: e.target.value.replace(/\D/g, "") })} /></td>
            <td><input aria-label="Centre name" value={c.name} onChange={(e) => setC(i, { name: e.target.value })} placeholder="e.g. Lagos (Ikeja)" /></td>
            <td><input aria-label="Address" value={c.address} onChange={(e) => setC(i, { address: e.target.value })} /></td>
            <td><input aria-label="Seats" inputMode="numeric" value={c.capacity} onChange={(e) => setC(i, { capacity: e.target.value })} /></td>
            <td><input aria-label="Supervisor" value={c.supervisor} onChange={(e) => setC(i, { supervisor: e.target.value })} /></td>
            <td><button className="ghost" aria-label="Remove centre" onClick={() => setCents(cents.filter((_, j) => j !== i))}>✕</button></td></tr>)}</tbody></table></div>
        <button className="small-btn" onClick={() => setCents([...cents, { code: String(cents.length + 1).padStart(2, "0"), name: "", address: "", capacity: "", supervisor: "", phone: "" }])}>+ Centre</button>
        <label className="check-row"><input type="checkbox" checked={f.auto_register} onChange={(e) => setF({ ...f, auto_register: e.target.checked })} /> Families applying online choose a centre and get their exam number and PIN at once</label>
        <Field label="Instructions printed on the exam slip"><textarea rows={3} value={f.instructions} maxLength={2000} onChange={(e) => setF({ ...f, instructions: e.target.value })} /></Field>
        {err && <p className="error">{err}</p>}
        <div className="row"><span className="grow" /><button onClick={onClose}>Cancel</button>
          <button className="primary" disabled={busy || f.name.trim().length < 3 || f.prefix.length < 2 || !subs.length || !cents.length || cents.some((c) => c.name.trim().length < 2)} onClick={() => run(async () => {
            const b = { ...f, sit_on: f.sit_on ? new Date(f.sit_on).toISOString() : null, instructions: f.instructions || null, subjects: subs.map((s) => ({ name: s.name.trim(), max: Number(s.max) || 100 })),
              centres: cents.map((c) => ({ id: c.id, code: c.code || null, name: c.name, address: c.address || null, capacity: c.capacity ? Number(c.capacity) : null, supervisor: c.supervisor || null, phone: c.phone || null })) };
            onDone(exam ? await xapi.save(exam.id, b) : await xapi.create(schoolId, b));
          })}>{exam ? "Save" : "Create exam"}</button></div>
      </div>
    </Modal>
  );
}
